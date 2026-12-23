import { describe, expect, it } from 'vitest';
import type { GameRecord } from '../../types';
import {
  classifyOpeningMoveGrade,
  computeGameOpeningReport,
  cpToLichessWinPct,
  moveAccuracyFromWinDrop,
  summarizeOpeningBaseline,
} from '../openingAccuracy';

function makeGame(
  id: string,
  playedAt: number,
  userColor: 'w' | 'b',
  plyWinProbs?: number[]
): GameRecord {
  const report = plyWinProbs ? computeGameOpeningReport(plyWinProbs, userColor, 12) ?? undefined : undefined;
  return {
    id,
    source: 'chesscom',
    pgn: '',
    white: 'Hero',
    black: 'Opp',
    userColor,
    result: '1-0',
    playedAt,
    analyzed: true,
    structureHash: 'w:e4|b:e5',
    summary: 'Hero vs Opp',
    ...(plyWinProbs ? { plyWinProbs } : {}),
    ...(report ? { openingReport: report } : {}),
  };
}

describe('openingAccuracy', () => {
  it('matches Lichess win% formula symmetry and landmarks', () => {
    expect(cpToLichessWinPct(0)).toBeCloseTo(50, 6);
    expect(cpToLichessWinPct(250) + cpToLichessWinPct(-250)).toBeCloseTo(100, 6);
    expect(cpToLichessWinPct(300)).toBeGreaterThan(74);
    expect(cpToLichessWinPct(300)).toBeLessThan(76.5);
    expect(cpToLichessWinPct(4000)).toBeLessThanOrEqual(100);
    expect(cpToLichessWinPct(-4000)).toBeGreaterThanOrEqual(0);
  });

  it('matches Lichess accuracy curve thresholds and clamps bounds', () => {
    expect(moveAccuracyFromWinDrop(0)).toBe(100);
    expect(moveAccuracyFromWinDrop(-2)).toBe(100);
    expect(moveAccuracyFromWinDrop(0.25)).toBeGreaterThanOrEqual(98.8);
    expect(moveAccuracyFromWinDrop(1.2)).toBeGreaterThanOrEqual(94.6);
    expect(moveAccuracyFromWinDrop(1000)).toBe(0);
  });

  it('classifies opening move grades at exact boundaries', () => {
    expect(classifyOpeningMoveGrade(0.2)).toBe('perfect');
    expect(classifyOpeningMoveGrade(0.5)).toBe('excellent');
    expect(classifyOpeningMoveGrade(1.2)).toBe('excellent');
    expect(classifyOpeningMoveGrade(3.0)).toBe('inaccuracy');
    expect(classifyOpeningMoveGrade(8.0)).toBe('mistake');
    expect(classifyOpeningMoveGrade(15.0)).toBe('blunder');
  });

  it('computes opening reports accurately for both White and Black', () => {
    // 12 perfect White moves (25 plies: 0..24)
    const flat = Array<number>(25).fill(52);
    const whitePerfect = computeGameOpeningReport(flat, 'w', 12);
    expect(whitePerfect).not.toBeNull();
    expect(whitePerfect!.openingMovesEvaluated).toBe(12);
    expect(whitePerfect!.flawlessMoves).toBe(12);
    expect(whitePerfect!.gmFlawlessMoves).toBe(12);
    expect(whitePerfect!.firstInaccuracyMove).toBeNull();
    expect(whitePerfect!.firstGmSlipMove).toBeNull();
    expect(whitePerfect!.openingAccuracyPct).toBe(100);

    // White has a GM slip (0.7%) on move 2 and an inaccuracy (3.5%) on move 4
    const withSlips = Array<number>(13).fill(50);
    withSlips[3] = 49.3; // Move 2 (ply 2->3): drop 0.7 -> GM slip, still <= 1.2
    withSlips[4] = 50;
    withSlips[5] = 50;
    withSlips[7] = 46.5; // Move 4 (ply 6->7): drop 3.5 -> inaccuracy
    const whiteReport = computeGameOpeningReport(withSlips, 'w', 12)!;
    expect(whiteReport.gmFlawlessMoves).toBe(1);
    expect(whiteReport.firstGmSlipMove).toBe(2);
    expect(whiteReport.flawlessMoves).toBe(3);
    expect(whiteReport.firstInaccuracyMove).toBe(4);
    expect(whiteReport.worstOpeningDrop).toBe(3.5);

    // Black moves at plies 1->2, 3->4, 5->6. Higher White win% means Black lost win%
    const blackProbs = [50, 50, 50, 50, 56, 56, 56];
    const blackReport = computeGameOpeningReport(blackProbs, 'b', 12)!;
    expect(blackReport.openingMovesEvaluated).toBe(3);
    expect(blackReport.flawlessMoves).toBe(1);
    expect(blackReport.firstInaccuracyMove).toBe(2);
    expect(blackReport.worstOpeningDrop).toBe(6);

    expect(computeGameOpeningReport([50], 'w', 12)).toBeNull();
  });

  it('summarizes baseline medians, accuracy, reach rates, and color splits', () => {
    const perfect12 = Array<number>(25).fill(50);
    const slipOn9 = Array<number>(25).fill(50);
    slipOn9[17] = 46; // White move 9 drops 4% -> flawlessMoves = 8
    const slipOn5 = Array<number>(25).fill(50);
    slipOn5[10] = 58; // Black move 5 (ply 9->10) drops 8% -> flawlessMoves = 4

    const g1 = makeGame('g1', 300, 'w', perfect12); // flawless 12
    const g2 = makeGame('g2', 200, 'w', slipOn9); // flawless 8
    const g3 = makeGame('g3', 100, 'b', slipOn5); // flawless 4
    const gUnscored = makeGame('g4', 400, 'w'); // ignored

    const summary = summarizeOpeningBaseline([g1, g2, g3, gUnscored], 20);
    expect(summary.totalGames).toBe(4);
    expect(summary.trackedGames).toBe(3);
    expect(summary.medianFlawlessDepth).toBe(8);
    expect(summary.flawlessTo8Pct).toBe(67); // g1 & g2 out of 3
    expect(summary.flawlessTo12Pct).toBe(33); // g1 out of 3
    expect(summary.byColor.w.count).toBe(2);
    expect(summary.byColor.w.medianFlawless).toBe(10);
    expect(summary.byColor.b.count).toBe(1);
    expect(summary.byColor.b.medianFlawless).toBe(4);

    const empty = summarizeOpeningBaseline([gUnscored], 20);
    expect(empty.trackedGames).toBe(0);
    expect(empty.medianFlawlessDepth).toBeNull();
  });
});
