import { Chess, type Move } from 'chess.js';
import type { BaitDrillItem, Color, CorpusItem, GameRecord, MomentRecord } from '../types';
import { normalizeEloForMaia } from './maiaAdapter';
import { formatMotifLabel } from './notation';
import { normalizePositionFen } from './openingLeaks';
import {
  analyzeCausalDiff,
  applyUciMove,
  createChessFromPgnStart,
  moveToUci,
  PIECE_VALUES,
  uciToSan,
} from './physics';
import type { EngineAnalyzer } from './puzzleJudge';
import { stockfish, winProbForColor } from './stockfish';
import type { GymPoolSource } from './userGymPool';

export interface DynamicBaitChallenge extends BaitDrillItem {
  sourceMeta?: CorpusItem['gameMeta'];
  neutralPrompt: string;
}

function shuffleCopy<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Generates a neutral header strictly from the candidate move itself so it never
 * hints whether a move is sound or a trap during the verdict phase.
 */
export function buildNeutralBaitPrompt(fen: string, temptingUci: string): string {
  try {
    const chess = new Chess(fen);
    const mv = applyUciMove(chess, temptingUci);
    if (!mv) return 'Real threat or fake trap?';
    if (mv.captured) {
      if (PIECE_VALUES[mv.piece] > PIECE_VALUES[mv.captured] + 0.5) {
        return 'Sacrifice or blunder?';
      }
      return 'Free grab or trap?';
    }
    if (chess.inCheck() || mv.san.includes('+') || mv.san.includes('#')) {
      return 'Sharp check or empty threat?';
    }
  } catch {
    // Fall back to default neutral header
  }
  return 'Real threat or fake trap?';
}

function buildDynamicExplanation(params: {
  fen: string;
  temptingUci: string;
  isSound: boolean;
  refutationPvUci: string[];
  hasUserGameMeta?: boolean;
}): string {
  const { fen, temptingUci, isSound, refutationPvUci, hasUserGameMeta } = params;
  const prefix = hasUserGameMeta ? 'From your game: ' : '';
  const temptSan = uciToSan(fen, temptingUci);

  if (isSound) {
    const causal = analyzeCausalDiff(fen, null, refutationPvUci);
    const reasonText = causal.causalBreakdown.slice(0, 2).join('; ');
    return `${prefix}${temptSan} is real! ${reasonText}.`;
  }

  const afterChess = new Chess(fen);
  applyUciMove(afterChess, temptingUci);
  const afterFen = afterChess.fen();
  const refuteUci = refutationPvUci[0] ?? '';
  const refuteSan = refuteUci ? uciToSan(afterFen, refuteUci) : 'a sharp reply';
  const causal = analyzeCausalDiff(afterFen, null, refutationPvUci);
  const reasonText = causal.causalBreakdown.slice(0, 2).join('; ');
  return `${prefix}Trap! After ${temptSan}, opponent punishes with ${refuteSan}${
    reasonText ? ` — ${reasonText}` : ''
  }.`;
}

function wrapCuratedBait(item: BaitDrillItem): DynamicBaitChallenge {
  return {
    ...item,
    neutralPrompt: buildNeutralBaitPrompt(item.fen, item.temptingUci),
  };
}

/**
 * Extracts spoiler-free Trap & Real drills from SOLVED Review moments.
 * Unsolved pending Review moments are strictly excluded.
 */
export function extractUserGameBaits(
  games: GameRecord[],
  moments: MomentRecord[]
): DynamicBaitChallenge[] {
  const gamesById = new Map(games.map((g) => [g.id, g]));
  const seenKeys = new Set<string>();
  const out: DynamicBaitChallenge[] = [];

  for (const m of moments) {
    if (!m.solved) continue;
    const g = gamesById.get(m.gameId);
    const opponent = g ? (g.userColor === 'w' ? g.black : g.white) : 'Opponent';

    // Solved ROLE_REVERSAL -> real blunder from user's game -> TRAP (isSound: false)
    if (
      m.lens === 'ROLE_REVERSAL' &&
      g &&
      m.userPlayedUci.length >= 4 &&
      m.bestPvUci.length >= 1
    ) {
      try {
        const full = new Chess();
        full.loadPgn(g.pgn);
        const history = full.history({ verbose: true });
        const sim = createChessFromPgnStart(g.pgn);
        const targetAfterNorm = normalizePositionFen(m.fen);
        let fenBefore: string | null = null;

        for (const mv of history) {
          const prevFen = sim.fen();
          const uci = moveToUci(mv);
          sim.move(mv);
          if (uci === m.userPlayedUci && normalizePositionFen(sim.fen()) === targetAfterNorm) {
            fenBefore = prevFen;
            break;
          }
        }

        if (fenBefore) {
          const key = `${normalizePositionFen(fenBefore)}|${m.userPlayedUci}`;
          if (!seenKeys.has(key)) {
            const afterCheck = new Chess(fenBefore);
            if (applyUciMove(afterCheck, m.userPlayedUci)) {
              const refCheck = new Chess(afterCheck.fen());
              if (applyUciMove(refCheck, m.bestPvUci[0])) {
                seenKeys.add(key);
                const sourceMeta = {
                  gameId: g.id,
                  opponent,
                  moveNumber: m.moveNumber,
                  userColor: g.userColor,
                };
                out.push({
                  id: `user-bait-trap-${m.id}`,
                  fen: fenBefore,
                  title: 'Blunder from your game',
                  neutralPrompt: buildNeutralBaitPrompt(fenBefore, m.userPlayedUci),
                  temptingUci: m.userPlayedUci,
                  isSound: false,
                  refutationPvUci: m.bestPvUci.slice(0, 5),
                  explanation: buildDynamicExplanation({
                    fen: fenBefore,
                    temptingUci: m.userPlayedUci,
                    isSound: false,
                    refutationPvUci: m.bestPvUci,
                    hasUserGameMeta: true,
                  }),
                  rating: 1300 + m.depthLayer * 150,
                  sourceMeta,
                });
              }
            }
          }
        }
      } catch {
        // Ignore unparseable PGNs
      }
      continue;
    }

    // Solved MISSED_PUNISHMENT / INITIATIVE_DROP with strong tactical swing -> REAL (isSound: true)
    if (
      (m.lens === 'MISSED_PUNISHMENT' || m.lens === 'INITIATIVE_DROP') &&
      m.winDropPct >= 14 &&
      m.bestPvUci.length >= 2
    ) {
      const temptingUci = m.bestPvUci[0];
      const key = `${normalizePositionFen(m.fen)}|${temptingUci}`;
      if (seenKeys.has(key)) continue;

      try {
        const sim = new Chess(m.fen);
        if (!applyUciMove(sim, temptingUci)) continue;
        seenKeys.add(key);
        const sourceMeta = {
          gameId: m.gameId,
          opponent,
          moveNumber: m.moveNumber,
          userColor: m.sideToPlay,
        };
        out.push({
          id: `user-bait-real-${m.id}`,
          fen: m.fen,
          title: 'Winning tactic from your game',
          neutralPrompt: buildNeutralBaitPrompt(m.fen, temptingUci),
          temptingUci,
          isSound: true,
          refutationPvUci: m.bestPvUci.slice(0, 5),
          explanation: buildDynamicExplanation({
            fen: m.fen,
            temptingUci,
            isSound: true,
            refutationPvUci: m.bestPvUci,
            hasUserGameMeta: true,
          }),
          rating: 1300 + m.depthLayer * 150,
          sourceMeta,
        });
      } catch {
        // Ignore invalid FENs
      }
    }
  }

  return out;
}

export type MaiaMovePredictor = (
  fen: string,
  eloSelf: number,
  eloOppo?: number
) => Promise<{ moves: Array<{ uci: string; prob: number }> } | null>;

async function getTrapCandidates(
  fen: string,
  bestUci: string,
  opts?: { userElo?: number | null; eloSource?: GameRecord['source'] | null; maiaPredictor?: MaiaMovePredictor }
): Promise<Move[]> {
  try {
    const chess = new Chess(fen);
    const moves = chess.moves({ verbose: true });
    const byUci = new Map<string, Move>();
    for (const mv of moves) {
      byUci.set(moveToUci(mv), mv);
    }

    const forcing = moves.filter(
      (mv) => moveToUci(mv) !== bestUci && (Boolean(mv.captured) || mv.san.includes('+'))
    );
    forcing.sort((a, b) => {
      const aCapVal = a.captured ? PIECE_VALUES[a.captured] : 0;
      const bCapVal = b.captured ? PIECE_VALUES[b.captured] : 0;
      return bCapVal - aCapVal || Number(b.san.includes('+')) - Number(a.san.includes('+'));
    });

    if (opts?.maiaPredictor) {
      const normElo = normalizeEloForMaia(opts.userElo, opts.eloSource);
      const pred = await opts.maiaPredictor(fen, normElo, normElo).catch(() => null);
      if (pred && Array.isArray(pred.moves)) {
        const humanTraps: Move[] = [];
        const seen = new Set<string>();
        for (const cand of pred.moves) {
          if (cand.prob < 0.18 || cand.uci === bestUci || seen.has(cand.uci)) continue;
          const legal = byUci.get(cand.uci);
          if (legal) {
            seen.add(cand.uci);
            humanTraps.push(legal);
          }
        }
        if (humanTraps.length > 0) {
          for (const f of forcing) {
            const u = moveToUci(f);
            if (!seen.has(u)) humanTraps.push(f);
          }
          return humanTraps;
        }
      }
    }

    return forcing;
  } catch {
    return [];
  }
}

async function forgeTrapFromItem(
  item: CorpusItem,
  analyzer: EngineAnalyzer,
  maiaOpts?: { userElo?: number | null; eloSource?: GameRecord['source'] | null; maiaPredictor?: MaiaMovePredictor },
  signal?: AbortSignal
): Promise<DynamicBaitChallenge | null> {
  if (signal?.aborted) return null;
  const candidates = await getTrapCandidates(item.fen, item.pvUci[0] ?? '', maiaOpts);
  if (candidates.length === 0 || signal?.aborted) return null;

  let beforeWinMover: number | null = null;
  let moverColor: Color = 'w';
  try {
    const baseChess = new Chess(item.fen);
    moverColor = baseChess.turn() as Color;
    const beforeRes = await analyzer.analyze(item.fen, { depth: 13, multiPv: 1, movetime: 800, signal });
    const beforeLine = beforeRes.lines[0];
    if (!beforeLine) return null;
    beforeWinMover = winProbForColor(beforeLine, moverColor, moverColor);
    if (beforeWinMover < 32) return null;
  } catch {
    return null;
  }

  for (const cand of candidates.slice(0, 2)) {
    if (signal?.aborted) return null;
    const sim = new Chess(item.fen);
    const mv = sim.move({ from: cand.from, to: cand.to, promotion: cand.promotion });
    if (!mv) continue;
    const uci = moveToUci(mv);
    const afterFen = sim.fen();
    const afterTurn = sim.turn() as Color;

    try {
      const afterRes = await analyzer.analyze(afterFen, { depth: 13, multiPv: 1, movetime: 800, signal });
      const line = afterRes.lines[0];
      if (!line || line.pv.length === 0) continue;

      const oppWinAfter = winProbForColor(line, afterTurn, afterTurn);
      const oppMate = line.mate !== null && line.mate > 0;
      const drop = beforeWinMover - (100 - oppWinAfter);

      if ((oppMate || oppWinAfter >= 68) && drop >= 18) {
        const refutationPvUci = line.pv.slice(0, 5);
        const trapTitle = mv.captured
          ? 'Greedy Capture Refuted'
          : mv.san.includes('+')
            ? 'Spite Check Refuted'
            : 'Tempting Trap Refuted';
        return {
          id: `dyn-trap-${item.id}-${uci}`,
          fen: item.fen,
          title: trapTitle,
          neutralPrompt: buildNeutralBaitPrompt(item.fen, uci),
          temptingUci: uci,
          isSound: false,
          refutationPvUci,
          explanation: buildDynamicExplanation({
            fen: item.fen,
            temptingUci: uci,
            isSound: false,
            refutationPvUci,
            hasUserGameMeta: Boolean(item.gameMeta),
          }),
          rating: item.rating,
          sourceMeta: item.gameMeta,
        };
      }
    } catch {
      // Try next candidate
    }
  }

  return null;
}

function forgeRealFromLibraryItem(item: CorpusItem): DynamicBaitChallenge | null {
  if (item.pvUci.length < 2) return null;
  const temptingUci = item.pvUci[0];
  try {
    const chess = new Chess(item.fen);
    const mv = applyUciMove(chess, temptingUci);
    if (!mv) return null;
    const isForcing = Boolean(mv.captured) || chess.inCheck() || mv.san.includes('+');
    if (!isForcing && item.motifs.length === 0) return null;
    const motifLabel = item.motifs[0] ? formatMotifLabel(item.motifs[0]) : 'Winning Tactic';
    const refPv = item.pvUci.slice(0, 5);
    return {
      id: `dyn-real-${item.id}`,
      fen: item.fen,
      title: `${motifLabel} (${mv.san})`,
      neutralPrompt: buildNeutralBaitPrompt(item.fen, temptingUci),
      temptingUci,
      isSound: true,
      refutationPvUci: refPv,
      explanation: buildDynamicExplanation({
        fen: item.fen,
        temptingUci,
        isSound: true,
        refutationPvUci: refPv,
        hasUserGameMeta: Boolean(item.gameMeta),
      }),
      rating: item.rating,
      sourceMeta: item.gameMeta,
    };
  } catch {
    return null;
  }
}

async function forgeRealFromUserPosition(
  item: CorpusItem,
  analyzer: EngineAnalyzer,
  signal?: AbortSignal
): Promise<DynamicBaitChallenge | null> {
  if (signal?.aborted) return null;
  try {
    const res = await analyzer.analyze(item.fen, { depth: 13, multiPv: 1, movetime: 800, signal });
    const line = res.lines[0];
    if (!line || !res.bestMove || line.pv.length < 2) return null;

    const chess = new Chess(item.fen);
    const turn = chess.turn() as Color;
    const winProb = winProbForColor(line, turn, turn);
    const isWinning = (line.mate !== null && line.mate > 0) || winProb >= 66;
    if (!isWinning) return null;

    const mv = applyUciMove(chess, res.bestMove);
    if (!mv) return null;
    const isForcing = Boolean(mv.captured) || chess.inCheck() || mv.san.includes('+');
    if (!isForcing) return null;

    const refPv = line.pv.slice(0, 5);
    return {
      id: `dyn-user-real-${item.id}`,
      fen: item.fen,
      title: `Sharp Tactic (${mv.san})`,
      neutralPrompt: buildNeutralBaitPrompt(item.fen, res.bestMove),
      temptingUci: res.bestMove,
      isSound: true,
      refutationPvUci: refPv,
      explanation: buildDynamicExplanation({
        fen: item.fen,
        temptingUci: res.bestMove,
        isSound: true,
        refutationPvUci: refPv,
        hasUserGameMeta: true,
      }),
      rating: item.rating,
      sourceMeta: item.gameMeta,
    };
  } catch {
    return null;
  }
}

export async function forgeAntiEinstellungFromItem(
  item: CorpusItem,
  analyzer: EngineAnalyzer = stockfish,
  signal?: AbortSignal
): Promise<DynamicBaitChallenge | null> {
  if (item.pvUci.length < 2 || signal?.aborted) return null;
  try {
    const res = await analyzer.analyze(item.fen, { depth: 14, multiPv: 3, movetime: 1000, signal });
    if (res.lines.length < 2) return null;
    const [line1, line2] = res.lines;
    const bestUci = line1.pv[0];
    const goodUci = line2.pv[0];
    if (!bestUci || !goodUci || bestUci === goodUci) return null;

    const chess = new Chess(item.fen);
    const turn = chess.turn() as Color;
    const win1 = winProbForColor(line1, turn, turn);
    const win2 = winProbForColor(line2, turn, turn);
    const mate1 = line1.mate !== null ? line1.mate : null;
    const mate2 = line2.mate !== null ? line2.mate : null;

    // Move 2 must be genuinely good/playable (avoiding losing traps)
    const move2IsGood = win2 >= 58 || (mate2 !== null && mate2 >= 3);
    if (!move2IsGood) return null;

    // Move 1 must be decisively stronger (big win% gap or much shorter forced mate)
    const shortMateGap =
      mate1 !== null && mate1 > 0 && mate1 <= 2 && (mate2 === null || mate2 >= 4);
    const winGap = win1 - win2 >= 14;
    if (!shortMateGap && !winGap) return null;

    const goodSan = uciToSan(item.fen, goodUci);
    const bestSan = uciToSan(item.fen, bestUci);
    const bestPv = line1.pv.slice(0, 5);
    return {
      id: `anti-einst-${item.id}-${goodUci}`,
      fen: item.fen,
      kind: 'beat_good_move',
      title: `Beat ${goodSan} with ${bestSan}`,
      neutralPrompt: 'Good move shown — find the CRUSHING move!',
      temptingUci: goodUci,
      isSound: true,
      refutationPvUci: bestPv,
      betterPvUci: bestPv,
      explanation: `${goodSan} is playable, but ${bestSan} is far stronger${
        shortMateGap ? ` (mate in ${mate1}!)` : ` (+${Math.round(win1 - win2)}% better)`
      }.`,
      rating: item.rating,
      sourceMeta: item.gameMeta,
    };
  } catch {
    return null;
  }
}

export async function generateBaitChallenge(params: {
  libraryPool: CorpusItem[];
  userPool: CorpusItem[];
  userBaits: DynamicBaitChallenge[];
  curatedBaits: BaitDrillItem[];
  source: GymPoolSource;
  roundIdx: number;
  seenIds: Set<string>;
  wantSound?: boolean;
  modeFilter?: 'all' | 'trap_or_real' | 'beat_good_move';
  userElo?: number | null;
  eloSource?: GameRecord['source'] | null;
  maiaPredictor?: MaiaMovePredictor;
  analyzer?: EngineAnalyzer;
  signal?: AbortSignal;
}): Promise<DynamicBaitChallenge> {
  const {
    libraryPool,
    userPool,
    userBaits,
    curatedBaits,
    source,
    roundIdx: _roundIdx,
    seenIds,
    wantSound = Math.random() < 0.5,
    modeFilter = 'all',
    userElo,
    eloSource,
    maiaPredictor,
    analyzer = stockfish,
    signal,
  } = params;
  const maiaOpts = maiaPredictor ? { userElo, eloSource, maiaPredictor } : undefined;

  // Explicit "beat_good_move" mode requires MultiPV Stockfish forging
  if (modeFilter === 'beat_good_move' && libraryPool.length > 0 && !signal?.aborted) {
    const shuffled = shuffleCopy(libraryPool.filter((c) => c.pvUci.length >= 2));
    for (const item of shuffled.slice(0, 8)) {
      if (signal?.aborted) break;
      const forged = await forgeAntiEinstellungFromItem(item, analyzer, signal);
      if (forged && !seenIds.has(forged.id)) {
        seenIds.add(forged.id);
        return forged;
      }
    }
  }

  // 1. Precomputed user game baits FIRST (0 ms, zero Stockfish)
  if (source === 'my_games' || source === 'mix') {
    const unseenBaits = shuffleCopy(userBaits.filter((b) => !seenIds.has(b.id)));
    const matchingBait =
      unseenBaits.find((b) => b.isSound === wantSound) ?? unseenBaits[0];
    if (matchingBait) {
      seenIds.add(matchingBait.id);
      return matchingBait;
    }
  }

  // 2. Instant library "real" moves (0 ms, zero Stockfish) when sound desired
  if (source !== 'my_games' && wantSound && libraryPool.length > 0) {
    const shuffledLib = shuffleCopy(libraryPool);
    for (const libItem of shuffledLib.slice(0, 40)) {
      if (libItem.pvUci.length < 2 || seenIds.has(`dyn-real-${libItem.id}`)) continue;
      const picked = forgeRealFromLibraryItem(libItem);
      if (picked) {
        seenIds.add(picked.id);
        return picked;
      }
    }
  }

  // 3. Precomputed curated baits (0 ms, zero Stockfish)
  if (source !== 'my_games') {
    const unseenCurated = shuffleCopy(curatedBaits.filter((b) => !seenIds.has(b.id)));
    const chosenCurated = unseenCurated.find((b) => b.isSound === wantSound) ?? unseenCurated[0];
    if (chosenCurated) {
      seenIds.add(chosenCurated.id);
      return wrapCuratedBait(chosenCurated);
    }
  }

  // 4. Stockfish forging ONLY when precomputed user/curated baits are exhausted
  if (!signal?.aborted && (source === 'my_games' || source === 'mix') && userPool.length > 0) {
    const unseenUserPositions = shuffleCopy(
      userPool.filter((u) => !seenIds.has(`dyn-trap-${u.id}`) && !seenIds.has(`dyn-user-real-${u.id}`))
    );
    for (const uItem of unseenUserPositions.slice(0, 4)) {
      if (signal?.aborted) break;
      const forged = wantSound
        ? await forgeRealFromUserPosition(uItem, analyzer, signal)
        : await forgeTrapFromItem(uItem, analyzer, maiaOpts, signal);
      if (forged && !seenIds.has(forged.id)) {
        seenIds.add(forged.id);
        return forged;
      }
    }
  }

  if (!signal?.aborted && libraryPool.length > 0) {
    const shuffledLib = shuffleCopy(libraryPool);
    for (const libItem of shuffledLib.slice(0, 4)) {
      if (signal?.aborted) break;
      const forgedTrap = await forgeTrapFromItem(libItem, analyzer, maiaOpts, signal);
      if (forgedTrap && !seenIds.has(forgedTrap.id)) {
        seenIds.add(forgedTrap.id);
        return forgedTrap;
      }
    }
  }

  // Final wrap-around over curated baits
  for (const b of curatedBaits) seenIds.delete(b.id);
  const pool = shuffleCopy(curatedBaits);
  const chosenCurated = pool.find((b) => b.isSound === wantSound) ?? pool[0] ?? curatedBaits[0];
  seenIds.add(chosenCurated.id);
  return wrapCuratedBait(chosenCurated);
}
