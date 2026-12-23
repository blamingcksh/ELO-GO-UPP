import type {
  Color,
  GameOpeningReport,
  GameRecord,
  OpeningMoveGrade,
  OpeningMoveReport,
} from '../types';

/**
 * Lichess published win% formula from centipawns (side-to-move POV).
 * Must stay numerically identical to `scripts/openings/engines.py`.
 */
export function cpToLichessWinPct(cp: number): number {
  const clamped = Math.max(-4000, Math.min(4000, cp));
  return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * clamped)) - 1);
}

/**
 * Lichess published per-move accuracy formula from win% lost (Δ >= 0).
 * Must stay numerically identical to `scripts/openings/engines.py`.
 */
export function moveAccuracyFromWinDrop(winDrop: number): number {
  if (!Number.isFinite(winDrop) || winDrop <= 0) return 100;
  const raw = 103.1668 * Math.exp(-0.04354 * winDrop) - 3.1669;
  return Math.max(0, Math.min(100, raw));
}

export function classifyOpeningMoveGrade(winDrop: number): OpeningMoveGrade {
  const d = Math.max(0, winDrop);
  if (d <= 0.25) return 'perfect';
  if (d <= 1.2) return 'excellent';
  if (d <= 5.0) return 'inaccuracy';
  if (d <= 12.0) return 'mistake';
  return 'blunder';
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * Scores a player's opening moves (1..maxFullMoves) from per-ply White win% [0..100].
 * `plyWinProbsWhite[p]` is White's win% BEFORE ply `p` is played (index 0 = start position).
 */
export function computeGameOpeningReport(
  plyWinProbsWhite: number[],
  userColor: Color,
  maxFullMoves = 12
): GameOpeningReport | null {
  if (!Array.isArray(plyWinProbsWhite) || plyWinProbsWhite.length < 2) {
    return null;
  }

  const moves: OpeningMoveReport[] = [];
  let flawlessMoves = 0;
  let flawlessBroken = false;
  let firstInaccuracyMove: number | null = null;
  let gmFlawlessMoves = 0;
  let gmBroken = false;
  let firstGmSlipMove: number | null = null;
  let worstOpeningDrop = 0;
  let accSum = 0;

  const startPly = userColor === 'w' ? 0 : 1;
  for (let ply = startPly; ply + 1 < plyWinProbsWhite.length; ply += 2) {
    const moveNumber = Math.floor(ply / 2) + 1;
    if (moveNumber > maxFullMoves) break;

    const wBefore = plyWinProbsWhite[ply];
    const wAfter = plyWinProbsWhite[ply + 1];
    if (!Number.isFinite(wBefore) || !Number.isFinite(wAfter)) continue;

    const winBefore = userColor === 'w' ? wBefore : 100 - wBefore;
    const winAfter = userColor === 'w' ? wAfter : 100 - wAfter;
    const winDrop = round2(Math.max(0, winBefore - winAfter));
    const accuracy = round1(moveAccuracyFromWinDrop(winDrop));
    const grade = classifyOpeningMoveGrade(winDrop);

    moves.push({
      ply,
      moveNumber,
      winBefore: round2(winBefore),
      winAfter: round2(winAfter),
      winDrop,
      accuracy,
      grade,
    });

    accSum += accuracy;
    if (winDrop > worstOpeningDrop) worstOpeningDrop = winDrop;

    if (!flawlessBroken) {
      if (winDrop <= 1.2) {
        flawlessMoves++;
      } else {
        flawlessBroken = true;
        firstInaccuracyMove = moveNumber;
      }
    }

    if (!gmBroken) {
      if (winDrop <= 0.5) {
        gmFlawlessMoves++;
      } else {
        gmBroken = true;
        firstGmSlipMove = moveNumber;
      }
    }
  }

  if (moves.length === 0) return null;

  return {
    openingMovesEvaluated: moves.length,
    openingAccuracyPct: round1(accSum / moves.length),
    flawlessMoves,
    gmFlawlessMoves,
    firstInaccuracyMove,
    firstGmSlipMove,
    worstOpeningDrop: round2(worstOpeningDrop),
    moves,
  };
}

export interface ColorOpeningBaseline {
  count: number;
  medianFlawless: number | null;
  avgAcc: number | null;
}

export interface OpeningBaselineSummary {
  trackedGames: number;
  totalGames: number;
  medianFlawlessDepth: number | null;
  medianGmFlawlessDepth: number | null;
  avgOpeningAccuracyPct: number | null;
  flawlessTo8Pct: number | null;
  flawlessTo12Pct: number | null;
  byColor: {
    w: ColorOpeningBaseline;
    b: ColorOpeningBaseline;
  };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return round1(sorted[mid]);
  return round1((sorted[mid - 1] + sorted[mid]) / 2);
}

function mean(values: number[]): number | null {
  if (values.length === 0) return null;
  return round1(values.reduce((sum, v) => sum + v, 0) / values.length);
}

function summarizeColor(tracked: GameRecord[], color: Color): ColorOpeningBaseline {
  const subset = tracked.filter((g) => g.userColor === color && g.openingReport);
  if (subset.length === 0) {
    return { count: 0, medianFlawless: null, avgAcc: null };
  }
  return {
    count: subset.length,
    medianFlawless: median(subset.map((g) => g.openingReport!.flawlessMoves)),
    avgAcc: mean(subset.map((g) => g.openingReport!.openingAccuracyPct)),
  };
}

/**
 * Summarizes real-game opening baseline over the most recent `windowSize` tracked games.
 */
export function summarizeOpeningBaseline(
  games: GameRecord[],
  windowSize = 20
): OpeningBaselineSummary {
  const tracked = [...games]
    .filter((g) => g.openingReport && g.openingReport.openingMovesEvaluated > 0)
    .sort((a, b) => b.playedAt - a.playedAt)
    .slice(0, Math.max(1, windowSize));

  if (tracked.length === 0) {
    return {
      trackedGames: 0,
      totalGames: games.length,
      medianFlawlessDepth: null,
      medianGmFlawlessDepth: null,
      avgOpeningAccuracyPct: null,
      flawlessTo8Pct: null,
      flawlessTo12Pct: null,
      byColor: {
        w: { count: 0, medianFlawless: null, avgAcc: null },
        b: { count: 0, medianFlawless: null, avgAcc: null },
      },
    };
  }

  const reach8Pool = tracked.filter((g) => g.openingReport!.openingMovesEvaluated >= 8);
  const reach12Pool = tracked.filter((g) => g.openingReport!.openingMovesEvaluated >= 12);

  return {
    trackedGames: tracked.length,
    totalGames: games.length,
    medianFlawlessDepth: median(tracked.map((g) => g.openingReport!.flawlessMoves)),
    medianGmFlawlessDepth: median(tracked.map((g) => g.openingReport!.gmFlawlessMoves)),
    avgOpeningAccuracyPct: mean(tracked.map((g) => g.openingReport!.openingAccuracyPct)),
    flawlessTo8Pct:
      reach8Pool.length > 0
        ? Math.round(
            (reach8Pool.filter((g) => g.openingReport!.flawlessMoves >= 8).length /
              reach8Pool.length) *
              100
          )
        : null,
    flawlessTo12Pct:
      reach12Pool.length > 0
        ? Math.round(
            (reach12Pool.filter((g) => g.openingReport!.flawlessMoves >= 12).length /
              reach12Pool.length) *
              100
          )
        : null,
    byColor: {
      w: summarizeColor(tracked, 'w'),
      b: summarizeColor(tracked, 'b'),
    },
  };
}
