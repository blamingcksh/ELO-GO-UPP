import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearPositionCache,
  getCachedAnalysis,
  getPositionCacheSize,
  normalizeEngineFen,
  putCachedAnalysis,
  seedCacheFromPrecomputed,
  toPrecomputedLines,
} from '../positionCache';

describe('positionCache', () => {
  beforeEach(() => {
    clearPositionCache();
  });

  it('normalizes halfmove/fullmove clocks while keeping castling and en passant', () => {
    const a = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
    const b = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 4 12';
    const c = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    expect(normalizeEngineFen(a)).toBe(normalizeEngineFen(b));
    expect(normalizeEngineFen(a)).not.toBe(normalizeEngineFen(c));
  });

  it('stores, serves matching depth/multiPv, and resists downgrade overwrites', () => {
    const fen = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    putCachedAnalysis(
      fen,
      {
        bestMove: 'e7e5',
        lines: [
          { multipv: 1, depth: 16, scoreCp: 20, mate: null, pv: ['e7e5', 'g1f3'], winProbStm: 52 },
          { multipv: 2, depth: 16, scoreCp: 10, mate: null, pv: ['c7c5', 'g1f3'], winProbStm: 51 },
          { multipv: 3, depth: 16, scoreCp: 0, mate: null, pv: ['e7e6', 'd2d4'], winProbStm: 50 },
        ],
      },
      { requestedMultiPv: 3 }
    );

    expect(getCachedAnalysis(fen, { minDepth: 16, minMultiPv: 3 })?.bestMove).toBe('e7e5');
    expect(getCachedAnalysis(fen, { minDepth: 18, minMultiPv: 3 })).toBeNull();
    expect(getCachedAnalysis(fen, { minDepth: 14, minMultiPv: 5 })).toBeNull();

    // Shallow single-PV write must NOT overwrite deep MultiPV=3 entry
    putCachedAnalysis(
      fen,
      {
        bestMove: 'd7d5',
        lines: [{ multipv: 1, depth: 10, scoreCp: -40, mate: null, pv: ['d7d5'], winProbStm: 45 }],
      },
      { requestedMultiPv: 1 }
    );
    expect(getCachedAnalysis(fen, { minDepth: 16, minMultiPv: 3 })?.bestMove).toBe('e7e5');
  });

  it('seeds both root and branch entries from precomputed data', () => {
    const rootFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    const branchFen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2';
    const rootLines = toPrecomputedLines([
      { multipv: 1, depth: 17, scoreCp: 30, mate: null, pv: ['e2e4', 'e7e5'], winProbStm: 53 },
    ]);
    const branchLines = toPrecomputedLines([
      { multipv: 1, depth: 15, scoreCp: 25, mate: null, pv: ['g1f3', 'b8c6'], winProbStm: 52 },
    ]);

    seedCacheFromPrecomputed(rootFen, rootLines, {
      [normalizeEngineFen(branchFen)]: { depth: 15, lines: branchLines },
    });

    expect(getPositionCacheSize()).toBe(2);
    expect(getCachedAnalysis(rootFen, { minDepth: 17, minMultiPv: 1 })?.bestMove).toBe('e2e4');
    expect(getCachedAnalysis(branchFen, { minDepth: 15, minMultiPv: 1 })?.bestMove).toBe('g1f3');
  });
});
