import { Chess } from 'chess.js';
import type { Color, GameRecord, MomentRecord } from '../types';
import { moveToUci } from './physics';

export interface OpeningMoveStat {
  uci: string;
  san: string;
  count: number;
  scorePct: number;
  mistakeCount: number;
  avgWinDropPct: number;
}

export interface OpeningLeakNode {
  id: string;
  userColor: Color;
  fen: string;
  normalizedFen: string;
  ply: number;
  moveNumber: number;
  movesUci: string[];
  lineSan: string;
  visits: number;
  wins: number;
  draws: number;
  losses: number;
  scorePct: number;
  topPlayedMove: OpeningMoveStat;
  userMoves: OpeningMoveStat[];
  mistakeCount: number;
  avgWinDropPct: number;
  suggestedPvUci?: string[];
  leakScore: number;
}

export interface ClockDisciplineSummary {
  taggedTotal: number;
  impulseCount: number;
  timeTroubleCount: number;
  impulsePct: number;
  recommendThinkLock: boolean;
}

function hashString(input: string): string {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

/**
 * Strips halfmove/fullmove/ep counters so transpositions into the same opening node merge cleanly.
 */
export function normalizePositionFen(fen: string): string {
  return fen.split(' ').slice(0, 3).join(' ');
}

function formatLineSan(sans: string[]): string {
  const parts: string[] = [];
  for (let i = 0; i < sans.length; i += 2) {
    const moveNo = Math.floor(i / 2) + 1;
    const w = sans[i];
    const b = sans[i + 1];
    parts.push(b ? `${moveNo}. ${w} ${b}` : `${moveNo}. ${w}`);
  }
  return parts.join(' ');
}

function userScoreFromResult(result: string, userColor: Color): number | null {
  if (result === '1-0') return userColor === 'w' ? 1 : 0;
  if (result === '0-1') return userColor === 'b' ? 1 : 0;
  if (result === '1/2-1/2') return 0.5;
  return null;
}

interface MutableMoveAcc {
  uci: string;
  san: string;
  count: number;
  decidedCount: number;
  scoreSum: number;
  mistakeCount: number;
  winDropSum: number;
}

interface MutableNodeAcc {
  key: string;
  userColor: Color;
  fen: string;
  normalizedFen: string;
  ply: number;
  moveNumber: number;
  movesUci: string[];
  lineSan: string;
  visits: number;
  wins: number;
  draws: number;
  losses: number;
  decidedGames: number;
  scoreSum: number;
  mistakeCount: number;
  winDropSum: number;
  suggestedPvUci?: string[];
  movesMap: Map<string, MutableMoveAcc>;
}

/**
 * Builds a move-1-to-11 prefix trie across synced games and cross-references opening mistakes.
 */
export function detectOpeningLeaks(
  games: GameRecord[],
  moments: MomentRecord[],
  opts?: {
    color?: Color;
    maxPlies?: number;
    minVisits?: number;
    limit?: number;
  }
): OpeningLeakNode[] {
  const maxPlies = opts?.maxPlies ?? 22;
  const limit = opts?.limit ?? 6;
  const filteredGames = opts?.color
    ? games.filter((g) => g.userColor === opts.color)
    : games;

  if (filteredGames.length === 0) return [];

  // Index opening tactical mistakes by game + normalized FEN (for INIT/MP) and by game + moveNumber + playedUci (for ROLE_REVERSAL)
  const momentByFenKey = new Map<string, MomentRecord>();
  const momentByMoveKey = new Map<string, MomentRecord>();

  for (const m of moments) {
    if (m.moveNumber > Math.ceil(maxPlies / 2) + 1 || m.lens === 'QUIET_IMPROVEMENT') {
      continue;
    }
    if (m.lens === 'ROLE_REVERSAL') {
      momentByMoveKey.set(`${m.gameId}|${m.moveNumber}|${m.userPlayedUci}`, m);
    } else {
      momentByFenKey.set(`${m.gameId}|${normalizePositionFen(m.fen)}`, m);
      if (m.userPlayedUci) {
        momentByMoveKey.set(`${m.gameId}|${m.moveNumber}|${m.userPlayedUci}`, m);
      }
    }
  }

  const colorCounts: Record<Color, number> = { w: 0, b: 0 };
  for (const g of filteredGames) {
    colorCounts[g.userColor]++;
  }

  const nodes = new Map<string, MutableNodeAcc>();

  for (const game of filteredGames) {
    const chess = new Chess();
    try {
      chess.loadPgn(game.pgn);
    } catch {
      continue;
    }
    const history = chess.history({ verbose: true });
    if (history.length === 0) continue;

    const sim = new Chess();
    const scoreVal = userScoreFromResult(game.result, game.userColor);
    const seenNodeKeysInGame = new Set<string>();
    const uciPrefix: string[] = [];
    const sanPrefix: string[] = [];

    const cap = Math.min(maxPlies, history.length);
    for (let ply = 0; ply < cap; ply++) {
      const mv = history[ply];
      const uci = moveToUci(mv);
      const stm = sim.turn() as Color;

      if (stm === game.userColor) {
        const fen = sim.fen();
        const normFen = normalizePositionFen(fen);
        const nodeKey = `${game.userColor}|${normFen}`;

        if (!seenNodeKeysInGame.has(nodeKey)) {
          seenNodeKeysInGame.add(nodeKey);
          const moveNumber = Math.floor(ply / 2) + 1;

          let acc = nodes.get(nodeKey);
          if (!acc) {
            acc = {
              key: nodeKey,
              userColor: game.userColor,
              fen,
              normalizedFen: normFen,
              ply,
              moveNumber,
              movesUci: [...uciPrefix],
              lineSan: formatLineSan(sanPrefix),
              visits: 0,
              wins: 0,
              draws: 0,
              losses: 0,
              decidedGames: 0,
              scoreSum: 0,
              mistakeCount: 0,
              winDropSum: 0,
              movesMap: new Map(),
            };
            nodes.set(nodeKey, acc);
          }

          acc.visits++;
          if (scoreVal !== null) {
            acc.decidedGames++;
            acc.scoreSum += scoreVal;
            if (scoreVal === 1) acc.wins++;
            else if (scoreVal === 0.5) acc.draws++;
            else acc.losses++;
          }

          const linkedMoment =
            momentByMoveKey.get(`${game.id}|${moveNumber}|${uci}`) ??
            momentByFenKey.get(`${game.id}|${normFen}`);

          let mvAcc = acc.movesMap.get(uci);
          if (!mvAcc) {
            mvAcc = {
              uci,
              san: mv.san,
              count: 0,
              decidedCount: 0,
              scoreSum: 0,
              mistakeCount: 0,
              winDropSum: 0,
            };
            acc.movesMap.set(uci, mvAcc);
          }
          mvAcc.count++;
          if (scoreVal !== null) {
            mvAcc.decidedCount++;
            mvAcc.scoreSum += scoreVal;
          }

          if (linkedMoment) {
            const drop = Math.max(0, linkedMoment.winDropPct);
            acc.mistakeCount++;
            acc.winDropSum += drop;
            mvAcc.mistakeCount++;
            mvAcc.winDropSum += drop;
            if (!acc.suggestedPvUci && linkedMoment.lens !== 'ROLE_REVERSAL' && linkedMoment.bestPvUci.length > 0) {
              acc.suggestedPvUci = linkedMoment.bestPvUci;
            }
          }
        }
      }

      sim.move(mv);
      uciPrefix.push(uci);
      sanPrefix.push(mv.san);
    }
  }

  const candidates: OpeningLeakNode[] = [];

  for (const acc of nodes.values()) {
    const minVisits = opts?.minVisits ?? (colorCounts[acc.userColor] >= 4 ? 2 : 1);
    if (acc.visits < minVisits) continue;
    // Skip move-1 root (ply < 2) unless an explicit tactical mistake occurred there
    if (acc.ply < 2 && acc.mistakeCount === 0) continue;

    const scorePct =
      acc.decidedGames > 0 ? Math.round((acc.scoreSum / acc.decidedGames) * 100) : 50;

    if (acc.mistakeCount === 0 && scorePct > 45) continue;

    const userMoves: OpeningMoveStat[] = Array.from(acc.movesMap.values())
      .map((m) => ({
        uci: m.uci,
        san: m.san,
        count: m.count,
        scorePct: m.decidedCount > 0 ? Math.round((m.scoreSum / m.decidedCount) * 100) : 50,
        mistakeCount: m.mistakeCount,
        avgWinDropPct: m.mistakeCount > 0 ? Math.round(m.winDropSum / m.mistakeCount) : 0,
      }))
      .sort((a, b) => b.count - a.count || b.mistakeCount - a.mistakeCount);

    const topPlayedMove = userMoves[0];
    if (!topPlayedMove) continue;

    const avgWinDropPct =
      acc.mistakeCount > 0 ? Math.round(acc.winDropSum / acc.mistakeCount) : 0;

    const severity =
      acc.mistakeCount > 0 ? 40 + avgWinDropPct : Math.max(10, 55 - scorePct);
    const leakScore = Math.round(acc.visits * severity);

    candidates.push({
      id: `leak-${hashString(acc.key)}`,
      userColor: acc.userColor,
      fen: acc.fen,
      normalizedFen: acc.normalizedFen,
      ply: acc.ply,
      moveNumber: acc.moveNumber,
      movesUci: acc.movesUci,
      lineSan: acc.lineSan,
      visits: acc.visits,
      wins: acc.wins,
      draws: acc.draws,
      losses: acc.losses,
      scorePct,
      topPlayedMove,
      userMoves,
      mistakeCount: acc.mistakeCount,
      avgWinDropPct,
      suggestedPvUci: acc.suggestedPvUci,
      leakScore,
    });
  }

  candidates.sort((a, b) => b.leakScore - a.leakScore || a.ply - b.ply);

  // Deduplicate extensions along the same line so we surface distinct earliest leak points
  const picked: OpeningLeakNode[] = [];
  for (const cand of candidates) {
    const isPrefixOverlap = picked.some((kept) => {
      if (kept.userColor !== cand.userColor) return false;
      const shorter = kept.movesUci.length <= cand.movesUci.length ? kept.movesUci : cand.movesUci;
      const longer = kept.movesUci.length <= cand.movesUci.length ? cand.movesUci : kept.movesUci;
      if (shorter.length === 0) return false;
      return shorter.every((u, idx) => longer[idx] === u);
    });
    if (!isPrefixOverlap) {
      picked.push(cand);
      if (picked.length >= limit) break;
    }
  }

  return picked;
}

/**
 * Summarizes impulse vs time-trouble blunders across clock-tagged moments.
 */
export function summarizeClockDiscipline(moments: MomentRecord[]): ClockDisciplineSummary {
  let taggedTotal = 0;
  let impulseCount = 0;
  let timeTroubleCount = 0;

  for (const m of moments) {
    if (!m.timePressureTag || m.lens === 'QUIET_IMPROVEMENT') continue;
    taggedTotal++;
    if (m.timePressureTag === 'IMPULSE') impulseCount++;
    else if (m.timePressureTag === 'TIME_TROUBLE') timeTroubleCount++;
  }

  const impulsePct = taggedTotal > 0 ? Math.round((impulseCount / taggedTotal) * 100) : 0;
  const recommendThinkLock = impulseCount >= 2 && impulsePct >= 35;

  return {
    taggedTotal,
    impulseCount,
    timeTroubleCount,
    impulsePct,
    recommendThinkLock,
  };
}
