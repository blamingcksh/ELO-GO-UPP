import { Chess } from 'chess.js';
import type {
  CorpusItem,
  MomentRecord,
  WoodpeckerCycleStat,
  WoodpeckerSetRecord,
} from '../types';
import { flipColors, mirrorFiles } from './isomorphism';
import { applyUciMove } from './physics';

function shuffleCopy<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function isValidWoodpeckerPuzzle(fen: string, pvUci: string[]): boolean {
  if (!fen || pvUci.length === 0) return false;
  try {
    const c = new Chess(fen);
    if (c.isGameOver()) return false;
    return Boolean(applyUciMove(c, pvUci[0]));
  } catch {
    return false;
  }
}

export function computeMedian(nums: number[]): number {
  if (nums.length === 0) return 0;
  const sorted = [...nums].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const val = sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return Math.round(val * 10) / 10;
}

export function computeCycleTargetSec(
  history: WoodpeckerCycleStat[],
  cycle: 1 | 2 | 3
): number {
  if (cycle === 1) return 20;
  const baseline = history.find((h) => h.cycle === 1)?.medianSec ?? history[0]?.medianSec ?? 16;
  if (cycle === 2) return Math.max(4, Math.round(baseline * 0.55));
  return Math.max(3, Math.round(baseline * 0.3));
}

/**
 * Builds a compact Woodpecker Speed-Compression set (default 24 boards)
 * prioritizing the user's own tactical moments, filled out with rating-matched corpus items.
 */
export function buildWoodpeckerSet(params: {
  moments: MomentRecord[];
  libraryPool: CorpusItem[];
  targetRating: number;
  size?: number;
}): WoodpeckerSetRecord {
  const { moments, libraryPool, targetRating, size = 24 } = params;
  const seenNorm = new Set<string>();
  const items: WoodpeckerSetRecord['items'] = [];

  const pushUnique = (item: WoodpeckerSetRecord['items'][number]): boolean => {
    const norm = item.fen.split(' ').slice(0, 3).join(' ');
    if (seenNorm.has(norm) || !isValidWoodpeckerPuzzle(item.fen, item.pvUci)) return false;
    seenNorm.add(norm);
    items.push(item);
    return true;
  };

  // 1. Prioritize unique user tactical moments
  const userTactics = shuffleCopy(
    moments.filter(
      (m) =>
        m.lens !== 'QUIET_IMPROVEMENT' &&
        m.lens !== 'TIME_BLEED' &&
        m.bestPvUci.length >= 2
    )
  );
  for (const m of userTactics) {
    if (items.length >= size) break;
    pushUnique({
      id: `wp-m-${m.id}`,
      fen: m.fen,
      pvUci: m.bestPvUci.slice(0, 4),
      motifs: m.fingerprint.motifs,
      rating: targetRating,
      title: `Your game · Move ${m.moveNumber}`,
    });
  }

  // 2. Fill remaining slots with rating-matched corpus puzzles
  const nearRating = [...libraryPool]
    .filter((c) => c.pvUci.length >= 2)
    .sort((a, b) => Math.abs(a.rating - targetRating) - Math.abs(b.rating - targetRating));
  const poolSlice = shuffleCopy(nearRating.slice(0, Math.min(200, nearRating.length)));
  for (const c of poolSlice) {
    if (items.length >= size) break;
    pushUnique({
      id: `wp-c-${c.id}`,
      fen: c.fen,
      pvUci: c.pvUci.slice(0, 4),
      motifs: c.motifs,
      rating: c.rating,
      title: c.title,
    });
  }

  const now = Date.now();
  return {
    id: `wp-set-${now}`,
    name: `${items.length}-Board Rapid Sprint`,
    items,
    currentCycle: 1,
    currentIndex: 0,
    currentTimesSec: [],
    currentCorrect: 0,
    cycleHistory: [],
    createdAt: now,
    updatedAt: now,
  };
}

/**
 * Prepares board geometry for the current Woodpecker cycle:
 * - Cycle 1: original
 * - Cycle 2: color-flipped (if legal) to prevent board-picture memorization
 * - Cycle 3: file-mirrored (if legal) for sub-3s reflex velocity
 */
export function prepareCycleBoard(
  item: WoodpeckerSetRecord['items'][number],
  cycle: 1 | 2 | 3
): { fen: string; pvUci: string[]; transformed: 'NONE' | 'COLOR_FLIP' | 'FILE_MIRROR' } {
  if (cycle === 2) {
    const flipped = flipColors(item.fen, item.pvUci);
    if (flipped) return { fen: flipped.fen, pvUci: flipped.pvUci, transformed: 'COLOR_FLIP' };
  } else if (cycle === 3) {
    const mirrored = mirrorFiles(item.fen, item.pvUci);
    if (mirrored) return { fen: mirrored.fen, pvUci: mirrored.pvUci, transformed: 'FILE_MIRROR' };
  }
  return { fen: item.fen, pvUci: item.pvUci, transformed: 'NONE' };
}

/**
 * Records a single puzzle result inside a Woodpecker set and rolls over to the next cycle when complete.
 */
export function advanceWoodpeckerProgress(
  set: WoodpeckerSetRecord,
  solved: boolean,
  elapsedSec: number
): { updated: WoodpeckerSetRecord; cycleCompleted?: WoodpeckerCycleStat } {
  const safeElapsed = Math.max(0.2, Math.round(elapsedSec * 10) / 10);
  const nextTimes = [...set.currentTimesSec, safeElapsed];
  const nextCorrect = set.currentCorrect + (solved ? 1 : 0);
  const nextIdx = set.currentIndex + 1;
  const now = Date.now();

  if (nextIdx >= set.items.length && set.items.length > 0) {
    const stat: WoodpeckerCycleStat = {
      cycle: set.currentCycle,
      completedAt: now,
      total: set.items.length,
      correct: nextCorrect,
      medianSec: computeMedian(nextTimes),
      accuracyPct: Math.round((nextCorrect / set.items.length) * 100),
    };
    const nextCycle = (set.currentCycle < 3 ? set.currentCycle + 1 : 3) as 1 | 2 | 3;
    const updated: WoodpeckerSetRecord = {
      ...set,
      items: shuffleCopy(set.items),
      currentCycle: nextCycle,
      currentIndex: 0,
      currentTimesSec: [],
      currentCorrect: 0,
      cycleHistory: [...set.cycleHistory, stat],
      updatedAt: now,
    };
    return { updated, cycleCompleted: stat };
  }

  return {
    updated: {
      ...set,
      currentIndex: nextIdx,
      currentTimesSec: nextTimes,
      currentCorrect: nextCorrect,
      updatedAt: now,
    },
  };
}
