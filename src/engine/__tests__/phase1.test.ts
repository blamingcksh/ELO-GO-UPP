import { describe, expect, it } from 'vitest';
import {
  classifyTimeControl,
  computePlyClockMetrics,
  extractPlyClocks,
  matchesTimeControlFilter,
  parseClockToSeconds,
  parseTimeControlHeader,
} from '../clockParser';
import {
  detectOpeningLeaks,
  normalizePositionFen,
  summarizeClockDiscipline,
} from '../openingLeaks';
import type { GameRecord, MomentRecord, TacticalFingerprint } from '../../types';

const SAMPLE_CLK_PGN = `[Event "Rated Rapid game"]
[White "Hero"]
[Black "Villain"]
[Result "0-1"]
[TimeControl "600+0"]

1. e4 { [%clk 0:10:00] } 1... e5 { [%clk 0:10:00] } 2. Nf3 { [%clk 0:09:58] } 2... Nc6 { [%clk 0:09:55] } 3. Bc4 { [%clk 0:09:56] } (3. Bb5 { [%clk 0:09:50] } 3... a6) 3... Bc5 { [%clk 0:09:10] } 4. Qh5 { [%clk 0:00:40] } 4... g6 { [%clk 0:08:50] } 0-1`;

const DUMMY_FP: TacticalFingerprint = {
  motifs: ['fork'],
  plyDepth: 1,
  moveRoleSeq: ['NQ'],
  activePieces: ['n'],
  geometryVectors: [[1, 2]],
  occupiedSquares: [],
};

describe('clockParser', () => {
  it('parses H:MM:SS, MM:SS, and decimal clock formats accurately', () => {
    expect(parseClockToSeconds('0:10:00')).toBe(600);
    expect(parseClockToSeconds('0:09:58.4')).toBe(598.4);
    expect(parseClockToSeconds('05:30')).toBe(330);
    expect(parseClockToSeconds('bad')).toBeNull();
  });

  it('parses TimeControl headers and classifies speeds & filters', () => {
    expect(parseTimeControlHeader('[TimeControl "600+5"]')).toEqual({
      raw: '600+5',
      baseSec: 600,
      incSec: 5,
    });
    expect(classifyTimeControl('[TimeControl "60+0"]')).toBe('bullet');
    expect(classifyTimeControl('[TimeControl "180+2"]')).toBe('blitz');
    expect(classifyTimeControl('[TimeControl "600+5"]')).toBe('rapid');
    expect(classifyTimeControl('[TimeControl "1800+0"]')).toBe('classical');
    expect(classifyTimeControl('', 'ultraBullet')).toBe('bullet');

    expect(matchesTimeControlFilter('bullet', 'rapid_plus')).toBe(false);
    expect(matchesTimeControlFilter('blitz', 'rapid_plus')).toBe(false);
    expect(matchesTimeControlFilter('rapid', 'rapid_plus')).toBe(true);
    expect(matchesTimeControlFilter('blitz', 'blitz_plus')).toBe(true);
  });

  it('extracts [%clk] per mainline ply while ignoring nested variations', () => {
    const clocks = extractPlyClocks(SAMPLE_CLK_PGN);
    expect(clocks).toEqual([600, 600, 598, 595, 596, 550, 40, 530]);
  });

  it('computes think times and flags IMPULSE vs TIME_TROUBLE vs NORMAL', () => {
    const metrics = computePlyClockMetrics(SAMPLE_CLK_PGN);
    // Ply 2 (2. Nf3): White had 600s, ended with 598s -> 2s think with 600s left => IMPULSE
    expect(metrics[2].thinkSeconds).toBe(2);
    expect(metrics[2].timePressureTag).toBe('IMPULSE');

    // Ply 5 (3...Bc5): Black had 595s, ended with 550s -> 45s think => NORMAL
    expect(metrics[5].thinkSeconds).toBe(45);
    expect(metrics[5].timePressureTag).toBe('NORMAL');

    // Ply 6 (4. Qh5): White dropped to 40s? Wait: before ply 6, White had 596s -> normal,
    // wait on ply 7 if White had <=45s it's TIME_TROUBLE. Check a ply where prevClock <= 45s:
    const lowClockPgn = `[TimeControl "60+0"]\n1. e4 { [%clk 0:00:40] } 1... e5 { [%clk 0:00:55] } 2. Nf3 { [%clk 0:00:35] } 1-0`;
    const lowMetrics = computePlyClockMetrics(lowClockPgn);
    expect(lowMetrics[2].clockRemainingSec).toBe(40);
    expect(lowMetrics[2].timePressureTag).toBe('TIME_TROUBLE');
  });
});

describe('openingLeaks & clock discipline', () => {
  it('merges transpositions, attributes ROLE_REVERSAL mistakes, and deduplicates line extensions', () => {
    const g1: GameRecord = {
      id: 'g1',
      source: 'pgn',
      pgn: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Ng5 d5 5. exd5 Nxd5 0-1',
      white: 'Hero',
      black: 'A',
      userColor: 'w',
      result: '0-1',
      playedAt: 1,
      analyzed: true,
      structureHash: 'h1',
      summary: 'g1',
    };
    // Transposes at move 3 into the exact same position after 2...Nf6 3. Bc4 Nc6
    const g2: GameRecord = {
      id: 'g2',
      source: 'pgn',
      pgn: '1. e4 e5 2. Nf3 Nf6 3. Bc4 Nc6 4. Ng5 d5 5. exd5 Na5 0-1',
      white: 'Hero',
      black: 'B',
      userColor: 'w',
      result: '0-1',
      playedAt: 2,
      analyzed: true,
      structureHash: 'h2',
      summary: 'g2',
    };

    const m1: MomentRecord = {
      id: 'g1-rr-6',
      gameId: 'g1',
      moveNumber: 4,
      fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p1N1/2B1P3/8/PPPP1PPP/RNBQK2R b KQkq - 5 4',
      lens: 'ROLE_REVERSAL',
      sideToPlay: 'b',
      userPlayedUci: 'f3g5',
      bestPvUci: ['d7d5'],
      winDropPct: 22,
      causalSummary: '',
      diagnosticPrompt: '',
      diagnosticTargetSquares: [],
      solved: false,
      attempts: 0,
      due: 0,
      depthLayer: 1,
      fingerprint: DUMMY_FP,
    };

    const leaks = detectOpeningLeaks([g1, g2], [m1], { color: 'w', minVisits: 2 });
    expect(leaks.length).toBeGreaterThanOrEqual(1);
    const top = leaks[0];
    expect(top.visits).toBe(2);
    expect(top.scorePct).toBe(0);
    expect(top.mistakeCount).toBe(1);
    expect(top.topPlayedMove.uci).toBe('f3g5');
    expect(normalizePositionFen(top.fen)).toBe(top.normalizedFen);
  });

  it('recommends Think Lock when >=35% of tagged mistakes are impulse blunders', () => {
    const base: MomentRecord = {
      id: 'm',
      gameId: 'g',
      moveNumber: 10,
      fen: '8/8/8/8/8/8/8/4K2k w - - 0 1',
      lens: 'ROLE_REVERSAL',
      sideToPlay: 'b',
      userPlayedUci: 'e1d1',
      bestPvUci: ['h1g1'],
      winDropPct: 20,
      causalSummary: '',
      diagnosticPrompt: '',
      diagnosticTargetSquares: [],
      solved: false,
      attempts: 0,
      due: 0,
      depthLayer: 1,
      fingerprint: DUMMY_FP,
    };

    const summary = summarizeClockDiscipline([
      { ...base, id: '1', timePressureTag: 'IMPULSE' },
      { ...base, id: '2', timePressureTag: 'IMPULSE' },
      { ...base, id: '3', timePressureTag: 'NORMAL' },
      { ...base, id: '4', timePressureTag: 'TIME_TROUBLE' },
    ]);
    expect(summary.taggedTotal).toBe(4);
    expect(summary.impulseCount).toBe(2);
    expect(summary.timeTroubleCount).toBe(1);
    expect(summary.impulsePct).toBe(50);
    expect(summary.recommendThinkLock).toBe(true);
  });
});
