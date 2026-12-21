import type { GameRecord, MomentRecord } from '../types';

export interface RapidForensicsSummary {
  estimatedUserElo: number | null;
  eloSource: 'lichess' | 'chesscom' | 'pgn' | null;
  decidedGames: number;
  losses: number;
  flagLosses: number;
  flagRatePct: number;
  winningPositionsReached: number;
  winningPositionsConverted: number;
  conversionRatePct: number | null;
  blownWinCount: number;
  worsePositionsFaced: number;
  swindlesSaved: number;
  swindleRatePct: number | null;
  avgMove15ClockPct: number | null;
  phaseBlunders: { opening: number; middlegame: number; endgame: number };
  worstPhase: 'opening' | 'middlegame' | 'endgame' | null;
  cascadeBlunders: number;
  tiltRematchLosses: number;
  overthinkCount: number;
}

function userResultOutcome(game: GameRecord): 'win' | 'draw' | 'loss' | 'unknown' {
  if (game.result === '1-0') return game.userColor === 'w' ? 'win' : 'loss';
  if (game.result === '0-1') return game.userColor === 'b' ? 'win' : 'loss';
  if (game.result === '1/2-1/2') return 'draw';
  return 'unknown';
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Pure aggregation over synced GameRecord + MomentRecord arrays to surface
 * real rating calibration, flag rate, conversion rate, phase leaks, and tilt streaks.
 */
export function computeRapidForensics(
  games: GameRecord[],
  moments: MomentRecord[]
): RapidForensicsSummary {
  const sortedNewest = [...games].sort((a, b) => b.playedAt - a.playedAt);

  // 1. Real Elo estimate: median of up to 15 most recent games carrying userElo
  const eloSamples = sortedNewest
    .filter((g) => typeof g.userElo === 'number' && Number.isFinite(g.userElo))
    .slice(0, 15);
  const estimatedUserElo =
    eloSamples.length > 0 ? median(eloSamples.map((g) => g.userElo!)) : null;
  const topSource = eloSamples[0]?.source;
  const eloSource =
    topSource === 'lichess' || topSource === 'chesscom' || topSource === 'pgn' ? topSource : null;

  // 2. Flag / conversion / swindle / phase / cascade metrics
  let decidedGames = 0;
  let losses = 0;
  let flagLosses = 0;
  let winningPositionsReached = 0;
  let winningPositionsConverted = 0;
  let blownWinCount = 0;
  let worsePositionsFaced = 0;
  let swindlesSaved = 0;
  let cascadeBlunders = 0;
  const move15Samples: number[] = [];
  const phaseBlunders = { opening: 0, middlegame: 0, endgame: 0 };

  for (const g of games) {
    const outcome = userResultOutcome(g);
    if (outcome !== 'unknown') {
      decidedGames++;
      if (outcome === 'loss') {
        losses++;
        if (g.termination === 'time_forfeit') {
          flagLosses++;
        }
      }
    }

    if (typeof g.peakWinProb === 'number' && g.peakWinProb >= 80 && outcome !== 'unknown') {
      winningPositionsReached++;
      if (outcome === 'win') {
        winningPositionsConverted++;
      } else {
        blownWinCount++;
      }
    }

    if (typeof g.minWinProb === 'number' && g.minWinProb <= 20 && outcome !== 'unknown') {
      worsePositionsFaced++;
      if (outcome === 'win' || outcome === 'draw') {
        swindlesSaved++;
      }
    }

    if (typeof g.move15ClockPct === 'number') {
      move15Samples.push(g.move15ClockPct);
    }

    if (g.phaseBlunders) {
      phaseBlunders.opening += g.phaseBlunders.opening;
      phaseBlunders.middlegame += g.phaseBlunders.middlegame;
      phaseBlunders.endgame += g.phaseBlunders.endgame;
    }

    if (typeof g.cascadeBlunders === 'number') {
      cascadeBlunders += g.cascadeBlunders;
    }
  }

  // Fallback phase counting from moments for older analyzed games without phaseBlunders saved
  const hasAnySavedPhase =
    phaseBlunders.opening + phaseBlunders.middlegame + phaseBlunders.endgame > 0;
  if (!hasAnySavedPhase) {
    for (const m of moments) {
      if (m.lens !== 'ROLE_REVERSAL') continue;
      if (m.moveNumber <= 12) phaseBlunders.opening++;
      else if (m.moveNumber <= 30) phaseBlunders.middlegame++;
      else phaseBlunders.endgame++;
    }
  }

  const totalPhase = phaseBlunders.opening + phaseBlunders.middlegame + phaseBlunders.endgame;
  let worstPhase: RapidForensicsSummary['worstPhase'] = null;
  if (totalPhase > 0) {
    if (
      phaseBlunders.opening >= phaseBlunders.middlegame &&
      phaseBlunders.opening >= phaseBlunders.endgame
    ) {
      worstPhase = 'opening';
    } else if (phaseBlunders.middlegame >= phaseBlunders.endgame) {
      worstPhase = 'middlegame';
    } else {
      worstPhase = 'endgame';
    }
  }

  // 3. Tilt rematch detector: consecutive user losses within 25 minutes of each other
  const chronological = [...games]
    .filter((g) => g.playedAt > 0 && userResultOutcome(g) !== 'unknown')
    .sort((a, b) => a.playedAt - b.playedAt);

  let tiltRematchLosses = 0;
  for (let i = 1; i < chronological.length; i++) {
    const prev = chronological[i - 1];
    const curr = chronological[i];
    const gapMs = curr.playedAt - prev.playedAt;
    if (
      userResultOutcome(prev) === 'loss' &&
      userResultOutcome(curr) === 'loss' &&
      gapMs > 0 &&
      gapMs <= 25 * 60_000
    ) {
      tiltRematchLosses++;
    }
  }

  const overthinkCount = moments.filter(
    (m) => m.timePressureTag === 'OVERTHINK' || m.lens === 'TIME_BLEED'
  ).length;

  return {
    estimatedUserElo,
    eloSource,
    decidedGames,
    losses,
    flagLosses,
    flagRatePct: decidedGames > 0 ? Math.round((flagLosses / decidedGames) * 100) : 0,
    winningPositionsReached,
    winningPositionsConverted,
    conversionRatePct:
      winningPositionsReached > 0
        ? Math.round((winningPositionsConverted / winningPositionsReached) * 100)
        : null,
    blownWinCount,
    worsePositionsFaced,
    swindlesSaved,
    swindleRatePct:
      worsePositionsFaced > 0 ? Math.round((swindlesSaved / worsePositionsFaced) * 100) : null,
    avgMove15ClockPct:
      move15Samples.length > 0
        ? Math.round(move15Samples.reduce((s, v) => s + v, 0) / move15Samples.length)
        : null,
    phaseBlunders,
    worstPhase,
    cascadeBlunders,
    tiltRematchLosses,
    overthinkCount,
  };
}
