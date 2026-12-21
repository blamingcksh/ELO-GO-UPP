import { describe, expect, it } from 'vitest';
import type { GameRecord, MomentRecord, TacticalFingerprint } from '../../types';
import { computePositionFragility } from '../physics';
import { computeRapidForensics } from '../rapidForensics';
import { classifyTermination } from '../importer';

const DUMMY_FP: TacticalFingerprint = {
  motifs: ['fork'],
  plyDepth: 1,
  moveRoleSeq: ['NQ'],
  activePieces: ['n'],
  geometryVectors: [[1, 2]],
  occupiedSquares: [],
};

function makeGame(over: Partial<GameRecord>): GameRecord {
  return {
    id: 'g-1',
    source: 'lichess',
    pgn: '',
    white: 'Hero',
    black: 'Villain',
    userColor: 'w',
    result: '1-0',
    playedAt: 1_700_000_000_000,
    analyzed: true,
    structureHash: 'h',
    summary: 'test',
    ...over,
  };
}

describe('rapidForensics & fragility', () => {
  it('computes real median Elo, flag rate, conversion rate, phase leaks, and tilt streaks', () => {
    const baseTs = 1_700_000_000_000;
    const games: GameRecord[] = [
      makeGame({
        id: '1',
        result: '0-1',
        userElo: 1420,
        termination: 'time_forfeit',
        peakWinProb: 85,
        minWinProb: 10,
        move15ClockPct: 60,
        phaseBlunders: { opening: 1, middlegame: 2, endgame: 0 },
        cascadeBlunders: 1,
        playedAt: baseTs,
      }),
      makeGame({
        id: '2',
        result: '0-1',
        userElo: 1460,
        termination: 'resign',
        peakWinProb: 55,
        minWinProb: 15,
        move15ClockPct: 70,
        phaseBlunders: { opening: 0, middlegame: 1, endgame: 1 },
        playedAt: baseTs + 8 * 60_000, // 8 min after loss -> tilt streak!
      }),
      makeGame({
        id: '3',
        result: '1-0',
        userElo: 1440,
        termination: 'checkmate',
        peakWinProb: 95,
        minWinProb: 45,
        move15ClockPct: 80,
        phaseBlunders: { opening: 0, middlegame: 0, endgame: 0 },
        playedAt: baseTs + 60 * 60_000,
      }),
    ];

    const moments: MomentRecord[] = [
      {
        id: 'm1',
        gameId: '1',
        moveNumber: 15,
        fen: '8/8/8/8/8/8/8/4K2k w - - 0 1',
        lens: 'TIME_BLEED',
        sideToPlay: 'w',
        userPlayedUci: 'e1d1',
        bestPvUci: ['e1e2'],
        winDropPct: 0,
        causalSummary: '',
        diagnosticPrompt: '',
        diagnosticTargetSquares: [],
        solved: false,
        attempts: 0,
        due: 0,
        depthLayer: 1,
        fingerprint: DUMMY_FP,
        timePressureTag: 'OVERTHINK',
      },
    ];

    const f = computeRapidForensics(games, moments);
    expect(f.estimatedUserElo).toBe(1440);
    expect(f.eloSource).toBe('lichess');
    expect(f.decidedGames).toBe(3);
    expect(f.flagLosses).toBe(1);
    expect(f.flagRatePct).toBe(33);
    expect(f.winningPositionsReached).toBe(2);
    expect(f.winningPositionsConverted).toBe(1);
    expect(f.conversionRatePct).toBe(50);
    expect(f.blownWinCount).toBe(1);
    expect(f.avgMove15ClockPct).toBe(70);
    expect(f.worstPhase).toBe('middlegame');
    expect(f.cascadeBlunders).toBe(1);
    expect(f.tiltRematchLosses).toBe(1);
    expect(f.overthinkCount).toBe(1);
  });

  it('classifies PGN/API terminations cleanly', () => {
    expect(classifyTermination('Time forfeit')).toBe('time_forfeit');
    expect(classifyTermination(undefined, 'outoftime')).toBe('time_forfeit');
    expect(classifyTermination('Normal', 'mate')).toBe('checkmate');
    expect(classifyTermination('Alice won by resignation')).toBe('resign');
    expect(classifyTermination(undefined, undefined, '1/2-1/2')).toBe('draw');
    expect(classifyTermination('Game abandoned')).toBe('abandoned');
  });

  it('computes bounded Barthélemy positional fragility (0..100) and scores tense positions higher than sparse endgames', () => {
    const sparse = computePositionFragility('8/8/8/8/4k3/8/4P3/4K3 w - - 0 1');
    const tense = computePositionFragility(
      'r1bq1rk1/ppp2ppp/2np1n2/2b1p3/2BPP3/2N2N2/PPP2PPP/R1BQ1RK1 b - - 0 7'
    );
    expect(sparse).toBe(0);
    expect(tense).toBeGreaterThanOrEqual(0);
    expect(tense).toBeLessThanOrEqual(100);
    expect(tense).toBeGreaterThan(sparse);
  });
});
