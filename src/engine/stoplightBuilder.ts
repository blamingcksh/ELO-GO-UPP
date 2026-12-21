import { Chess } from 'chess.js';
import type { Color, CorpusItem, MomentRecord } from '../types';
import { applyUciMove } from './physics';

export type StoplightZone = 'GREEN' | 'YELLOW' | 'RED';

export interface StoplightBoard {
  id: string;
  zone: StoplightZone;
  fen: string;
  orientation: Color;
  pvUci: string[];
  title: string;
  isQuiet: boolean;
  sourceMeta?: CorpusItem['gameMeta'];
}

export interface StoplightResult {
  boardId: string;
  zone: StoplightZone;
  solved: boolean;
  thinkSec: number;
  title: string;
}

export interface StoplightScorecard {
  accuracyPct: number;
  clockIq: number;
  avgGreenSec: number;
  avgYellowSec: number;
  avgRedSec: number;
  summary: string;
}

function shuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function isValidBoard(fen: string, pvUci: string[]): Color | null {
  if (!fen || pvUci.length === 0) return null;
  try {
    const c = new Chess(fen);
    if (c.isGameOver()) return null;
    const turn = c.turn() as Color;
    if (!applyUciMove(c, pvUci[0])) return null;
    return turn;
  } catch {
    return null;
  }
}

/**
 * Builds an 8-board Stoplight mixed gauntlet (3 GREEN / 2 YELLOW / 3 RED)
 * with zero live Stockfish calls. Shuffled so the player must triage pace blindly.
 */
export function buildStoplightGauntlet(params: {
  moments: MomentRecord[];
  userPool: CorpusItem[];
  libraryPool: CorpusItem[];
  targetRating: number;
  count?: number;
}): StoplightBoard[] {
  const { moments, userPool, libraryPool, targetRating } = params;
  const usedFens = new Set<string>();
  const greens: StoplightBoard[] = [];
  const yellows: StoplightBoard[] = [];
  const reds: StoplightBoard[] = [];

  const pushUnique = (target: StoplightBoard[], board: StoplightBoard): boolean => {
    const norm = board.fen.split(' ').slice(0, 3).join(' ');
    if (usedFens.has(norm)) return false;
    usedFens.add(norm);
    target.push(board);
    return true;
  };

  // 1. GREEN (3): fast routine / hanging capture positions
  const greenCandidates = shuffle([
    ...libraryPool.filter((c) => c.motifs.includes('hanging_capture') && c.pvUci.length <= 4),
    ...libraryPool.filter((c) => c.pvUci.length <= 2),
  ]);
  for (const c of greenCandidates) {
    if (greens.length >= 3) break;
    const turn = isValidBoard(c.fen, c.pvUci);
    if (!turn) continue;
    pushUnique(greens, {
      id: `sl-g-${c.id}`,
      zone: 'GREEN',
      fen: c.fen,
      orientation: turn,
      pvUci: c.pvUci.slice(0, 2),
      title: 'Routine capture / easy move',
      isQuiet: false,
      sourceMeta: c.gameMeta,
    });
  }

  // Fallback for small test pools: take any valid remaining library item
  if (greens.length < 3) {
    for (const c of shuffle(libraryPool)) {
      if (greens.length >= 3) break;
      const turn = isValidBoard(c.fen, c.pvUci);
      if (!turn) continue;
      pushUnique(greens, {
        id: `sl-g-fb-${c.id}`,
        zone: 'GREEN',
        fen: c.fen,
        orientation: turn,
        pvUci: c.pvUci.slice(0, 2),
        title: 'Routine move',
        isQuiet: false,
        sourceMeta: c.gameMeta,
      });
    }
  }

  // 2. YELLOW (2): quiet positional / consolidating positions (zero unsolved spoiler leak!)
  const solvedQuietMoments = shuffle(
    moments.filter((m) => m.solved && m.lens === 'QUIET_IMPROVEMENT' && m.bestPvUci.length >= 1)
  );
  for (const m of solvedQuietMoments) {
    if (yellows.length >= 2) break;
    const turn = isValidBoard(m.fen, m.bestPvUci);
    if (!turn) continue;
    pushUnique(yellows, {
      id: `sl-y-m-${m.id}`,
      zone: 'YELLOW',
      fen: m.fen,
      orientation: turn,
      pvUci: m.bestPvUci.slice(0, 2),
      title: 'Quiet positional move',
      isQuiet: true,
    });
  }

  if (yellows.length < 2) {
    const quietPool = shuffle([
      ...userPool.filter((u) => u.motifs.includes('quiet_attack_setup') && u.pvUci.length >= 1),
      ...libraryPool.filter((c) => c.motifs.includes('quiet_attack_setup') && c.pvUci.length >= 1),
      ...libraryPool.filter((c) => c.pvUci.length >= 1),
    ]);
    for (const c of quietPool) {
      if (yellows.length >= 2) break;
      const turn = isValidBoard(c.fen, c.pvUci);
      if (!turn) continue;
      pushUnique(yellows, {
        id: `sl-y-${c.id}`,
        zone: 'YELLOW',
        fen: c.fen,
        orientation: turn,
        pvUci: c.pvUci.slice(0, 2),
        title: 'Quiet improving move',
        isQuiet: true,
        sourceMeta: c.gameMeta,
      });
    }
  }

  // 3. RED (3): critical turning points (solved tactical user moments or rating-matched multi-ply tactics)
  const solvedRedMoments = shuffle(
    moments.filter(
      (m) =>
        m.solved &&
        (m.lens === 'MISSED_PUNISHMENT' ||
          m.lens === 'ROLE_REVERSAL' ||
          m.lens === 'INITIATIVE_DROP') &&
        m.bestPvUci.length >= 2
    )
  );
  for (const m of solvedRedMoments) {
    if (reds.length >= 3) break;
    const turn = isValidBoard(m.fen, m.bestPvUci);
    if (!turn) continue;
    pushUnique(reds, {
      id: `sl-r-m-${m.id}`,
      zone: 'RED',
      fen: m.fen,
      orientation: turn,
      pvUci: m.bestPvUci.slice(0, 4),
      title: `Critical moment (Move ${m.moveNumber})`,
      isQuiet: false,
    });
  }

  if (reds.length < 3) {
    const nearRating = [...libraryPool]
      .filter((c) => c.pvUci.length >= 3)
      .sort((a, b) => Math.abs(a.rating - targetRating) - Math.abs(b.rating - targetRating));
    const redPool = shuffle(nearRating.slice(0, Math.min(80, nearRating.length)));
    const fallbackPool = redPool.length > 0 ? redPool : shuffle(libraryPool);
    for (const c of fallbackPool) {
      if (reds.length >= 3) break;
      const turn = isValidBoard(c.fen, c.pvUci);
      if (!turn) continue;
      pushUnique(reds, {
        id: `sl-r-${c.id}`,
        zone: 'RED',
        fen: c.fen,
        orientation: turn,
        pvUci: c.pvUci.slice(0, 4),
        title: c.title || 'Critical tactical turn',
        isQuiet: false,
        sourceMeta: c.gameMeta,
      });
    }
  }

  return shuffle([...greens, ...yellows, ...reds]);
}

function avg(nums: number[]): number {
  if (nums.length === 0) return 0;
  return Math.round((nums.reduce((s, n) => s + n, 0) / nums.length) * 10) / 10;
}

/**
 * Scores both move accuracy AND Clock Allocation IQ (0..100) after a Stoplight gauntlet.
 */
export function scoreStoplightSession(
  results: Array<{ zone: StoplightZone; solved: boolean; thinkSec: number }>
): StoplightScorecard {
  if (results.length === 0) {
    return {
      accuracyPct: 0,
      clockIq: 0,
      avgGreenSec: 0,
      avgYellowSec: 0,
      avgRedSec: 0,
      summary: 'No boards completed.',
    };
  }

  const solvedCount = results.filter((r) => r.solved).length;
  const accuracyPct = Math.round((solvedCount / results.length) * 100);

  let iq = 75;
  for (const r of results) {
    if (r.zone === 'GREEN') {
      if (r.thinkSec > 12) iq -= 12;
      else if (r.thinkSec <= 6 && r.solved) iq += 4;
      else if (!r.solved && r.thinkSec < 2) iq -= 8;
    } else if (r.zone === 'YELLOW') {
      if (r.thinkSec > 25) iq -= 10;
      else if (r.thinkSec >= 5 && r.thinkSec <= 18 && r.solved) iq += 4;
    } else if (r.zone === 'RED') {
      if (!r.solved && r.thinkSec < 4) iq -= 15;
      else if (r.solved && r.thinkSec >= 8 && r.thinkSec <= 35) iq += 5;
      else if (r.solved) iq += 2;
    }
  }

  const clockIq = Math.max(0, Math.min(100, Math.round(iq)));
  const avgGreenSec = avg(results.filter((r) => r.zone === 'GREEN').map((r) => r.thinkSec));
  const avgYellowSec = avg(results.filter((r) => r.zone === 'YELLOW').map((r) => r.thinkSec));
  const avgRedSec = avg(results.filter((r) => r.zone === 'RED').map((r) => r.thinkSec));

  let summary = 'Solid rapid pacing.';
  if (avgGreenSec > 12) {
    summary = 'You overthought routine Green boards — bank that time for Red turns.';
  } else if (results.some((r) => r.zone === 'RED' && !r.solved && r.thinkSec < 4)) {
    summary = 'You blitzed a critical Red board — slow down when tension spikes.';
  } else if (clockIq >= 85) {
    summary = 'Sharp triage — fast on Greens, disciplined on Reds.';
  }

  return {
    accuracyPct,
    clockIq,
    avgGreenSec,
    avgYellowSec,
    avgRedSec,
    summary,
  };
}
