import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { CORE_CORPUS } from '../../data/tacticsCorpus';
import {
  advanceWoodpeckerProgress,
  buildWoodpeckerSet,
  computeCycleTargetSec,
  computeMedian,
  prepareCycleBoard,
} from '../woodpecker';
import { applyUciMove } from '../physics';

describe('woodpecker speed-compression engine', () => {
  it('computes accurate medians and compressing target paces across Cycles 1..3', () => {
    expect(computeMedian([])).toBe(0);
    expect(computeMedian([10, 4, 20])).toBe(10);
    expect(computeMedian([10, 2, 20, 4])).toBe(7);

    expect(computeCycleTargetSec([], 1)).toBe(20);
    const c1History = [
      { cycle: 1 as const, completedAt: 1, total: 10, correct: 8, medianSec: 14.0, accuracyPct: 80 },
    ];
    expect(computeCycleTargetSec(c1History, 2)).toBe(8);
    expect(computeCycleTargetSec(c1History, 3)).toBe(4);
  });

  it('builds valid sets, transforms Cycle 2/3 legally, and rolls Cycle 1 -> 2 -> 3', () => {
    const set = buildWoodpeckerSet({
      moments: [],
      libraryPool: CORE_CORPUS,
      targetRating: 1300,
      size: 4,
    });
    expect(set.items).toHaveLength(4);
    expect(set.currentCycle).toBe(1);

    for (const item of set.items) {
      for (const cycle of [1, 2, 3] as const) {
        const board = prepareCycleBoard(item, cycle);
        const c = new Chess(board.fen);
        expect(c.isGameOver()).toBe(false);
        expect(applyUciMove(c, board.pvUci[0])).not.toBeNull();
      }
    }

    let cur = set;
    const times = [12, 10, 14, 16];
    let completed = undefined;
    for (let i = 0; i < 4; i++) {
      const res = advanceWoodpeckerProgress(cur, i < 3, times[i]);
      cur = res.updated;
      if (res.cycleCompleted) completed = res.cycleCompleted;
    }
    expect(completed).toBeDefined();
    expect(completed!.cycle).toBe(1);
    expect(completed!.accuracyPct).toBe(75);
    expect(completed!.medianSec).toBe(13);
    expect(cur.currentCycle).toBe(2);
    expect(cur.currentIndex).toBe(0);
    expect(cur.cycleHistory).toHaveLength(1);
  });
});
