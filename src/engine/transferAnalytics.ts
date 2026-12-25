import { Chess } from 'chess.js';
import type { GameRecord, MomentRecord, ReviewLogRecord, TrainingSessionRecord } from '../types';
import { normalizePositionFen } from './openingLeaks';
import { createChessFromPgnStart } from './physics';

export interface RetentionSummary {
  overallPct: number;
  openingsPct: number | null;
  tacticsPct: number | null;
  sampleCount: number;
}

export interface ClockIqSummary {
  latest: number;
  delta7d: number | null;
  sessionCount: number;
}

export interface GameTransferSummary {
  cleanCount: number;
  testedCount: number;
  label: string;
}

export interface TransferAnalyticsResult {
  retention30d: RetentionSummary | null;
  clockIq: ClockIqSummary | null;
  gameTransfer: GameTransferSummary;
  hasAnyData: boolean;
}

function nonLapsePct(logs: ReviewLogRecord[]): number | null {
  if (logs.length === 0) return null;
  const ok = logs.filter((r) => !r.wasLapse).length;
  return Math.round((ok / logs.length) * 100);
}

/**
 * Computes 3 honest metrics from persisted logs:
 * 1. 30-day Retention % (non-lapse rate from reviewLogs)
 * 2. Latest Clock IQ + 7d delta (from Stoplight trainingSessions)
 * 3. Real-Game Transfer (strictly counts drilled opening nodes ONLY when that
 *    position actually occurred in the user's latest 10 games played after drilling)
 */
export function computeTransferAnalytics(params: {
  reviewLogs: ReviewLogRecord[];
  trainingSessions: TrainingSessionRecord[];
  games: GameRecord[];
  moments: MomentRecord[];
  now?: number;
}): TransferAnalyticsResult {
  const { reviewLogs, trainingSessions, games, moments, now = Date.now() } = params;
  const dayMs = 86_400_000;

  // 1. 30-day retention %
  const recentLogs = reviewLogs.filter((r) => now - r.at <= 30 * dayMs);
  const openingLogs = recentLogs.filter(
    (r) => r.domain === 'opening_node' || r.domain === 'opening_deviation_punish'
  );
  const tacticLogs = recentLogs.filter(
    (r) => r.domain === 'tactical_transfer' || r.domain === 'steelman_defense'
  );

  const retention30d: RetentionSummary | null =
    recentLogs.length > 0
      ? {
          overallPct: nonLapsePct(recentLogs) ?? 0,
          openingsPct: nonLapsePct(openingLogs),
          tacticsPct: nonLapsePct(tacticLogs),
          sampleCount: recentLogs.length,
        }
      : null;

  // 2. Clock IQ + 7d delta
  const stoplightSessions = trainingSessions
    .filter((s) => s.mode === 'stoplight' && typeof s.clockIq === 'number')
    .sort((a, b) => b.completedAt - a.completedAt);

  let clockIq: ClockIqSummary | null = null;
  if (stoplightSessions.length > 0) {
    const latest = stoplightSessions[0].clockIq!;
    const weekAgo = now - 7 * dayMs;
    const within7d = stoplightSessions.filter((s) => s.completedAt >= weekAgo);
    const baseline =
      within7d.length >= 2
        ? within7d[within7d.length - 1].clockIq!
        : stoplightSessions.length >= 2
          ? stoplightSessions[1].clockIq!
          : null;
    clockIq = {
      latest,
      delta7d: baseline !== null ? Math.round(latest - baseline) : null,
      sessionCount: stoplightSessions.length,
    };
  }

  // 3. Real-Game Transfer (honest denominator: only positions that ACTUALLY occurred post-drill)
  const firstDrilledByNodeKey = new Map<string, number>();
  for (const log of reviewLogs) {
    if (log.domain !== 'opening_node' && log.domain !== 'opening_deviation_punish') continue;
    const nodeKey = log.cardId.includes('|') ? log.cardId.split('|').slice(1).join('|') : log.cardId;
    if (!nodeKey) continue;
    const prev = firstDrilledByNodeKey.get(nodeKey);
    if (prev === undefined || log.at < prev) {
      firstDrilledByNodeKey.set(nodeKey, log.at);
    }
  }

  const latestGames = [...games].sort((a, b) => b.playedAt - a.playedAt).slice(0, 10);

  // Map gameId -> set of normalized FENs where user made a mistake
  const mistakesByGame = new Map<string, Set<string>>();
  for (const m of moments) {
    if (m.winDropPct < 12 && m.lens !== 'ROLE_REVERSAL') continue;
    const errFen = m.fenBefore ?? m.fen;
    if (!errFen) continue;
    const norm = normalizePositionFen(errFen);
    const set = mistakesByGame.get(m.gameId) ?? new Set<string>();
    set.add(norm);
    mistakesByGame.set(m.gameId, set);
  }

  // Collect all normalized positions visited in the latest 10 games (up to ply 24)
  const gamePositions: Array<{ playedAt: number; gameId: string; positions: Set<string> }> = [];
  for (const g of latestGames) {
    const positions = new Set<string>();
    try {
      const full = new Chess();
      full.loadPgn(g.pgn);
      const history = full.history({ verbose: true });
      const sim = createChessFromPgnStart(g.pgn);
      positions.add(normalizePositionFen(sim.fen()));
      for (let i = 0; i < history.length && i < 24; i++) {
        sim.move(history[i]);
        positions.add(normalizePositionFen(sim.fen()));
      }
    } catch {
      continue;
    }
    gamePositions.push({ playedAt: g.playedAt, gameId: g.id, positions });
  }

  let testedCount = 0;
  let cleanCount = 0;
  for (const [nodeKey, firstDrilledAt] of firstDrilledByNodeKey.entries()) {
    let occurred = false;
    let hadMistake = false;
    for (const gp of gamePositions) {
      if (gp.playedAt <= firstDrilledAt) continue;
      if (!gp.positions.has(nodeKey)) continue;
      occurred = true;
      if (mistakesByGame.get(gp.gameId)?.has(nodeKey)) {
        hadMistake = true;
      }
    }
    if (!occurred) continue;
    testedCount++;
    if (!hadMistake) cleanCount++;
  }

  const gameTransfer: GameTransferSummary = {
    cleanCount,
    testedCount,
    label: testedCount === 0 ? 'No repeat tests yet' : `${cleanCount}/${testedCount} clean`,
  };

  return {
    retention30d,
    clockIq,
    gameTransfer,
    hasAnyData: retention30d !== null || clockIq !== null || testedCount > 0,
  };
}
