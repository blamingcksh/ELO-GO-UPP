import { Chess, type Move } from 'chess.js';
import type { BaitDrillItem, Color, CorpusItem, GameRecord, MomentRecord } from '../types';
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

function getForcingTrapCandidates(fen: string, bestUci: string): Move[] {
  try {
    const chess = new Chess(fen);
    const moves = chess.moves({ verbose: true });
    const candidates = moves.filter(
      (mv) => moveToUci(mv) !== bestUci && (Boolean(mv.captured) || mv.san.includes('+'))
    );
    candidates.sort((a, b) => {
      const aCapVal = a.captured ? PIECE_VALUES[a.captured] : 0;
      const bCapVal = b.captured ? PIECE_VALUES[b.captured] : 0;
      return bCapVal - aCapVal || Number(b.san.includes('+')) - Number(a.san.includes('+'));
    });
    return candidates;
  } catch {
    return [];
  }
}

async function forgeTrapFromItem(
  item: CorpusItem,
  analyzer: EngineAnalyzer
): Promise<DynamicBaitChallenge | null> {
  const candidates = getForcingTrapCandidates(item.fen, item.pvUci[0] ?? '');
  if (candidates.length === 0) return null;

  let beforeWinMover: number | null = null;
  let moverColor: Color = 'w';
  try {
    const baseChess = new Chess(item.fen);
    moverColor = baseChess.turn() as Color;
    const beforeRes = await analyzer.analyze(item.fen, { depth: 9, multiPv: 1, movetime: 80 });
    const beforeLine = beforeRes.lines[0];
    if (!beforeLine) return null;
    beforeWinMover = winProbForColor(beforeLine, moverColor, moverColor);
    if (beforeWinMover < 32) return null;
  } catch {
    return null;
  }

  for (const cand of candidates.slice(0, 2)) {
    const sim = new Chess(item.fen);
    const mv = sim.move({ from: cand.from, to: cand.to, promotion: cand.promotion });
    if (!mv) continue;
    const uci = moveToUci(mv);
    const afterFen = sim.fen();
    const afterTurn = sim.turn() as Color;

    try {
      const afterRes = await analyzer.analyze(afterFen, { depth: 9, multiPv: 1, movetime: 85 });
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
  analyzer: EngineAnalyzer
): Promise<DynamicBaitChallenge | null> {
  try {
    const res = await analyzer.analyze(item.fen, { depth: 9, multiPv: 1, movetime: 85 });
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

export async function generateBaitChallenge(params: {
  libraryPool: CorpusItem[];
  userPool: CorpusItem[];
  userBaits: DynamicBaitChallenge[];
  curatedBaits: BaitDrillItem[];
  source: GymPoolSource;
  roundIdx: number;
  seenIds: Set<string>;
  wantSound?: boolean;
  analyzer?: EngineAnalyzer;
}): Promise<DynamicBaitChallenge> {
  const {
    libraryPool,
    userPool,
    userBaits,
    curatedBaits,
    source,
    roundIdx,
    seenIds,
    wantSound = Math.random() < 0.5,
    analyzer = stockfish,
  } = params;

  const tryUserGames = source === 'my_games' || (source === 'mix' && roundIdx % 3 === 0);

  if (tryUserGames) {
    const unseenBaits = shuffleCopy(userBaits.filter((b) => !seenIds.has(b.id)));
    const matchingBait =
      unseenBaits.find((b) => b.isSound === wantSound) ??
      (source === 'my_games' ? unseenBaits[0] : undefined);
    if (matchingBait) {
      seenIds.add(matchingBait.id);
      return matchingBait;
    }

    const unseenUserPositions = shuffleCopy(
      userPool.filter((u) => !seenIds.has(`dyn-trap-${u.id}`) && !seenIds.has(`dyn-user-real-${u.id}`))
    );
    for (const uItem of unseenUserPositions.slice(0, 4)) {
      const forged = wantSound
        ? await forgeRealFromUserPosition(uItem, analyzer)
        : await forgeTrapFromItem(uItem, analyzer);
      if (forged && !seenIds.has(forged.id)) {
        seenIds.add(forged.id);
        return forged;
      }
    }
  }

  // Library / Curated route (~25% curated mix, ~75% dynamic from 1,552-puzzle library)
  const useCuratedFirst = Math.random() < 0.25;
  if (!useCuratedFirst && libraryPool.length > 0) {
    if (wantSound) {
      const shuffledLib = shuffleCopy(libraryPool);
      for (const libItem of shuffledLib.slice(0, 40)) {
        if (libItem.pvUci.length < 2 || seenIds.has(`dyn-real-${libItem.id}`)) continue;
        const picked = forgeRealFromLibraryItem(libItem);
        if (picked) {
          seenIds.add(picked.id);
          return picked;
        }
      }
    } else {
      const shuffledLib = shuffleCopy(libraryPool);
      for (const libItem of shuffledLib.slice(0, 5)) {
        const forgedTrap = await forgeTrapFromItem(libItem, analyzer);
        if (forgedTrap && !seenIds.has(forgedTrap.id)) {
          seenIds.add(forgedTrap.id);
          return forgedTrap;
        }
      }
    }
  }

  // Fallback to unseen curated baits matching wantSound (or any curated bait)
  let unseenCurated = shuffleCopy(curatedBaits.filter((b) => !seenIds.has(b.id)));
  if (unseenCurated.length === 0) {
    for (const b of curatedBaits) seenIds.delete(b.id);
    unseenCurated = shuffleCopy(curatedBaits);
  }
  const chosenCurated =
    unseenCurated.find((b) => b.isSound === wantSound) ?? unseenCurated[0] ?? curatedBaits[0];
  seenIds.add(chosenCurated.id);
  return wrapCuratedBait(chosenCurated);
}
