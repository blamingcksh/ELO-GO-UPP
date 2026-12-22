import { describe, expect, it } from 'vitest';
import {
  buildGoCommand,
  computeStockfishStrengthConfig,
  parseInfoLine,
  selectConsistentMultiPvLines,
  type EngineLine,
} from '../stockfish';

describe('stockfishRecovery & strength helpers', () => {
  it('builds UCI go commands cleanly for depth, movetime, and both', () => {
    expect(buildGoCommand({ depth: 12 })).toBe('go depth 12');
    expect(buildGoCommand({ movetime: 250 })).toBe('go movetime 250');
    expect(buildGoCommand({ depth: 10, movetime: 240 })).toBe('go depth 10 movetime 240');
    expect(buildGoCommand({})).toBe('go depth 12');
  });

  it('parses WDL and ignores lowerbound/upperbound info lines', () => {
    expect(
      parseInfoLine('info depth 10 score cp 40 lowerbound pv e2e4')
    ).toBeNull();

    const line = parseInfoLine(
      'info depth 12 multipv 1 score cp 120 wdl 550 380 70 pv e2e4 e7e5'
    );
    expect(line).not.toBeNull();
    expect(line!.wdl).toEqual([550, 380, 70]);
    expect(line!.winProbStm).toBeCloseTo(74, 1);
    expect(line!.pv).toEqual(['e2e4', 'e7e5']);
  });

  it('maps targetElo onto UCI_LimitStrength / UCI_Elo >= 1320 and Skill Level 0..6 below 1320', () => {
    expect(computeStockfishStrengthConfig(undefined)).toEqual({
      limitStrength: false,
      skillLevel: 20,
    });
    expect(computeStockfishStrengthConfig(1320)).toEqual({
      limitStrength: true,
      uciElo: 1320,
      skillLevel: 20,
    });
    expect(computeStockfishStrengthConfig(1850)).toEqual({
      limitStrength: true,
      uciElo: 1850,
      skillLevel: 20,
    });
    expect(computeStockfishStrengthConfig(4000)).toEqual({
      limitStrength: true,
      uciElo: 3190,
      skillLevel: 20,
    });

    const elo600 = computeStockfishStrengthConfig(600);
    expect(elo600.limitStrength).toBe(false);
    expect(elo600.skillLevel).toBe(0);

    const elo1000 = computeStockfishStrengthConfig(1000);
    expect(elo1000.limitStrength).toBe(false);
    expect(elo1000.skillLevel).toBeGreaterThanOrEqual(2);
    expect(elo1000.skillLevel).toBeLessThanOrEqual(5);

    const elo1319 = computeStockfishStrengthConfig(1319);
    expect(elo1319.limitStrength).toBe(false);
    expect(elo1319.skillLevel).toBe(6);
  });

  it('selects depth-consistent MultiPV lines without duplicate moves and falls back to bounds', () => {
    const mkLine = (multipv: number, depth: number, move: string, scoreCp: number): EngineLine => ({
      multipv,
      depth,
      scoreCp,
      mate: null,
      pv: [move],
      winProbStm: 50,
    });

    // Depth 14 is complete (2 PVs), depth 15 only finished PV1 with a different move
    const exactByDepth = new Map<number, Map<number, EngineLine>>([
      [14, new Map([[1, mkLine(1, 14, 'e2e4', 40)], [2, mkLine(2, 14, 'd2d4', 25)]])],
      [15, new Map([[1, mkLine(1, 15, 'd2d4', 45)]])],
    ]);
    const consistent = selectConsistentMultiPvLines(exactByDepth, new Map(), 2);
    expect(consistent).toHaveLength(2);
    expect(consistent[0].depth).toBe(14);
    expect(consistent[1].depth).toBe(14);
    expect(new Set(consistent.map((l) => l.pv[0])).size).toBe(2);

    // Partial MultiPV without any complete depth merges without duplicating pv[0]
    const partial = new Map<number, Map<number, EngineLine>>([
      [15, new Map([[1, mkLine(1, 15, 'd2d4', 50)]])],
      [14, new Map([[1, mkLine(1, 14, 'd2d4', 45)], [2, mkLine(2, 14, 'e2e4', 35)]])],
    ]);
    const merged = selectConsistentMultiPvLines(partial, new Map(), 2);
    expect(merged.map((l) => l.pv[0])).toEqual(['d2d4', 'e2e4']);

    // Empty exact lines fall back to bound lines so lines: [] is avoided on fast cutoffs
    const bounds = new Map<number, EngineLine>([[1, mkLine(1, 12, 'g1f3', 60)]]);
    const fromBounds = selectConsistentMultiPvLines(new Map(), bounds, 1);
    expect(fromBounds).toHaveLength(1);
    expect(fromBounds[0].pv[0]).toBe('g1f3');
  });
});
