import { describe, expect, it } from 'vitest';
import {
  classifyTimeControl,
  computeGameClockSummary,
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

  it('computes relative think times and flags IMPULSE, TIME_TROUBLE, OVERTHINK, and NORMAL across speeds', () => {
    const metrics = computePlyClockMetrics(SAMPLE_CLK_PGN);
    // Ply 2 (2. Nf3): White had 600s, ended with 598s -> 2s think with 600s left => IMPULSE
    expect(metrics[2].thinkSeconds).toBe(2);
    expect(metrics[2].timePressureTag).toBe('IMPULSE');

    // Ply 5 (3...Bc5): Black had 595s, ended with 550s -> 45s think (<20% of 595s) => NORMAL
    expect(metrics[5].thinkSeconds).toBe(45);
    expect(metrics[5].timePressureTag).toBe('NORMAL');

    // Relative threshold on bullet 60+0: 10% baseSec = 6s -> 40s left is NOT time trouble, 9s left IS
    const bulletPgn = `[TimeControl "60+0"]\n1. e4 { [%clk 0:00:55] } 1... e5 { [%clk 0:00:55] } 2. Nf3 { [%clk 0:00:53] } 2... Nc6 { [%clk 0:00:09] } 3. Bc4 { [%clk 0:00:48] } 3... Bc5 { [%clk 0:00:07] } 1-0`;
    const bulletMetrics = computePlyClockMetrics(bulletPgn);
    expect(bulletMetrics[2].timePressureTag).toBe('IMPULSE'); // 2s think with 55s left (>= 35% of 60s)
    expect(bulletMetrics[5].timePressureTag).toBe('TIME_TROUBLE'); // 9s left (<= 10s floor on 60+0)

    // Relative threshold on rapid 900+10: timeTrouble = max(20, min(60, max(90, 30))) = 60s
    // Note: +10s inc means ending at 15:08 after 15:00 = 2s think -> IMPULSE
    const rapidIncPgn = `[TimeControl "900+10"]\n1. e4 { [%clk 0:15:00] } 1... e5 { [%clk 0:15:00] } 2. Nf3 { [%clk 0:15:08] } 2... Nc6 { [%clk 0:00:58] } 3. Bc4 { [%clk 0:11:30] } 3... Bc5 { [%clk 0:00:50] } 1-0`;
    const rapidMetrics = computePlyClockMetrics(rapidIncPgn);
    expect(rapidMetrics[2].thinkSeconds).toBe(2);
    expect(rapidMetrics[2].timePressureTag).toBe('IMPULSE');
    expect(rapidMetrics[5].timePressureTag).toBe('TIME_TROUBLE'); // 58s left <= 60s threshold
    // Ply 4 (3. Bc4): White had 908s, +10s inc = 918s, ended 690s -> 228s think (> 20% of 908s) => OVERTHINK
    expect(rapidMetrics[4].thinkSeconds).toBe(228);
    expect(rapidMetrics[4].timePressureTag).toBe('OVERTHINK');

    const summary = computeGameClockSummary(
      `[TimeControl "600+0"]\n1. e4 { [%clk 0:10:00] } 1... e5 { [%clk 0:10:00] } 2. Nf3 { [%clk 0:09:50] } 2... Nc6 { [%clk 0:09:50] } 3. Bc4 { [%clk 0:09:40] } 3... Bc5 { [%clk 0:09:40] } 4. O-O { [%clk 0:09:30] } 4... Nf6 { [%clk 0:09:30] } 5. d3 { [%clk 0:09:20] } 5... d6 { [%clk 0:09:20] } 6. c3 { [%clk 0:07:00] } 6... O-O { [%clk 0:09:10] } 1-0`,
      'w'
    );
    expect(summary.overthinkPlies).toEqual([10]);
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
