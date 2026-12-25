import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { createEmptyCard } from 'ts-fsrs';
import { CORE_CORPUS } from '../../data/tacticsCorpus';
import type { FsrsCardRecord } from '../../types';
import {
  advanceWoodpeckerProgress,
  buildWoodpeckerSet,
  computeCycleTargetSec,
  computeMedian,
  extractWeakMotifsFromFsrs,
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

  it('extracts weak motifs from lapsed/low-stability FSRS cards and prioritizes them', () => {
    const weakCard: FsrsCardRecord = {
      id: 'f1',
      originMomentId: 'm1',
      originFen: '8/8/8/8/8/8/4K3/4k3 w - - 0 1',
      originPvUci: ['e2e3'],
      fingerprint: {
        motifs: ['pin', 'fork'],
        plyDepth: 1,
        moveRoleSeq: [],
        activePieces: [],
        geometryVectors: [],
        occupiedSquares: [],
      },
      card: { ...createEmptyCard(new Date()), lapses: 3, stability: 1.5 },
      stage: 'ANCHOR',
      seenCorpusIds: [],
      due: Date.now(),
      leech: true,
    };
    const weak = extractWeakMotifsFromFsrs([weakCard]);
    expect(weak).toContain('pin');
    expect(weak).toContain('fork');
  });

  it('builds valid sets, transforms Cycle 2/3 legally, and finishes Cycle 3 cleanly with completedAt', () => {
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
    for (let cycle = 1; cycle <= 3; cycle++) {
      for (let i = 0; i < 4; i++) {
        const res = advanceWoodpeckerProgress(cur, i < 3, 12 - cycle * 2);
        cur = res.updated;
      }
    }
    expect(cur.cycleHistory).toHaveLength(3);
    expect(cur.completedAt).toBeDefined();
    expect(cur.currentCycle).toBe(3);
    expect(cur.currentIndex).toBe(4);
  });
});
