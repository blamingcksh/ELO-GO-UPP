import { describe, expect, it } from 'vitest';
import {
  buildGoCommand,
  computeStockfishStrengthConfig,
  parseInfoLine,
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
});
