import { db } from '../db/database';
import type { FsrsCardRecord, RepertoireProgressRecord } from '../types';
import { chooseOpeningContextMode, scoreCardPriority } from './srsCore';
import { isConstrainedMobileDevice } from './stockfish';

export type WorkoutDuration = 5 | 15 | 25;

export const DURATION_CARD_CAP: Record<WorkoutDuration, number> = {
  5: 6,
  15: 14,
  25: 22,
};

export type WorkoutStep =
  | {
      kind: 'opening_node';
      id: string;
      repId: string;
      nodeKey: string;
      contextMode: 'path' | 'cold' | 'curveball';
      priority: number;
    }
  | {
      kind: 'opening_deviation_punish';
      id: string;
      repId: string;
      oppNodeKey: string;
      opponentMoveUci: string;
      priority: number;
    }
  | {
      kind: 'tactical_transfer';
      id: string;
      cardId: string;
      priority: number;
    }
  | {
      kind: 'steelman_defense';
      id: string;
      cardId: string;
      priority: number;
    };

export interface PersistedWorkoutState {
  duration: WorkoutDuration;
  steps: WorkoutStep[];
  currentIndex: number;
  solvedCount: number;
  totalMs: number;
  consecutiveMisses: number;
  startedAt: number;
}

export interface DeviationCandidate {
  repId: string;
  oppNodeKey: string;
  opponentMoveUci: string;
  priority: number;
}

export interface ComposeDailySessionInput {
  duration: WorkoutDuration;
  fsrsCards: FsrsCardRecord[];
  repertoireProgress: RepertoireProgressRecord[];
  deviationCandidates?: DeviationCandidate[];
  now?: number;
  isMobile?: boolean;
  random?: () => number;
}

/**
 * Pure SRS-only session composer (strictly move-based card kinds):
 * opening_node, opening_deviation_punish, tactical_transfer, steelman_defense.
 * Groups opening items by repId on mobile to respect the 1-repertoire LRU cache.
 */
export function composeDailySession(input: ComposeDailySessionInput): WorkoutStep[] {
  const {
    duration,
    fsrsCards,
    repertoireProgress,
    deviationCandidates = [],
    now = Date.now(),
    isMobile = isConstrainedMobileDevice(),
    random = Math.random,
  } = input;

  const cap = DURATION_CARD_CAP[duration];

  const openingSteps: Extract<
    WorkoutStep,
    { kind: 'opening_node' | 'opening_deviation_punish' }
  >[] = [];
  for (const rec of repertoireProgress) {
    const isDue = rec.stage === 'learning' || (rec.attempts > 0 && rec.due <= now);
    if (!isDue) continue;
    const priority = scoreCardPriority({
      domain: rec.source === 'deviation_card' ? 'opening_deviation_punish' : 'opening_node',
      card: rec.card,
      now,
      troubleScore: rec.leech ? 80 : 0,
    });
    openingSteps.push({
      kind: 'opening_node',
      id: `op|${rec.id}`,
      repId: rec.repId,
      nodeKey: rec.nodeKey,
      contextMode: chooseOpeningContextMode(rec.card, false, random),
      priority,
    });
  }

  for (const dev of deviationCandidates) {
    openingSteps.push({
      kind: 'opening_deviation_punish',
      id: `dev|${dev.repId}|${dev.oppNodeKey}|${dev.opponentMoveUci}`,
      repId: dev.repId,
      oppNodeKey: dev.oppNodeKey,
      opponentMoveUci: dev.opponentMoveUci,
      priority: dev.priority,
    });
  }

  // Group opening steps by repId ordered by each repertoire's highest-priority card
  const byRep = new Map<string, typeof openingSteps>();
  for (const s of openingSteps) {
    const arr = byRep.get(s.repId) ?? [];
    arr.push(s);
    byRep.set(s.repId, arr);
  }
  const repGroups = Array.from(byRep.entries())
    .map(([repId, items]) => {
      items.sort((a, b) => b.priority - a.priority);
      return { repId, items, topPriority: items[0]?.priority ?? 0 };
    })
    .sort((a, b) => b.topPriority - a.topPriority);

  const orderedOpenings: typeof openingSteps = [];
  if (isMobile && repGroups.length > 0) {
    // Keep mobile strictly inside the top repertoire first to avoid thrashing the 1-rep LRU cache
    for (const grp of repGroups) {
      orderedOpenings.push(...grp.items);
    }
  } else {
    for (const grp of repGroups) {
      orderedOpenings.push(...grp.items);
    }
  }

  const tacticSteps: Extract<
    WorkoutStep,
    { kind: 'tactical_transfer' | 'steelman_defense' }
  >[] = [];
  for (const card of fsrsCards) {
    if (card.due > now) continue;
    const isSteelman = card.cardKind === 'steelman_defense';
    const domain = isSteelman ? 'steelman_defense' : 'tactical_transfer';
    const priority = scoreCardPriority({
      domain,
      card: card.card,
      now,
      maiaTag: card.maiaTag,
      troubleScore: card.leech ? 80 : 0,
    });
    tacticSteps.push({
      kind: domain,
      id: `${domain}|${card.id}`,
      cardId: card.id,
      priority,
    });
  }
  tacticSteps.sort((a, b) => b.priority - a.priority);

  // Interleave in small bursts (2 opening cards <-> 2 tactic/steelman cards)
  const out: WorkoutStep[] = [];
  let oi = 0;
  let ti = 0;
  while (out.length < cap && (oi < orderedOpenings.length || ti < tacticSteps.length)) {
    for (let k = 0; k < 2 && oi < orderedOpenings.length && out.length < cap; k++) {
      out.push(orderedOpenings[oi++]);
    }
    for (let k = 0; k < 2 && ti < tacticSteps.length && out.length < cap; k++) {
      out.push(tacticSteps[ti++]);
    }
  }

  return out;
}

export function summarizeComposition(steps: WorkoutStep[]): string {
  if (steps.length === 0) return 'All caught up';
  let openings = 0;
  let deviations = 0;
  let tactics = 0;
  let defense = 0;
  for (const s of steps) {
    if (s.kind === 'opening_node') openings++;
    else if (s.kind === 'opening_deviation_punish') deviations++;
    else if (s.kind === 'tactical_transfer') tactics++;
    else if (s.kind === 'steelman_defense') defense++;
  }
  const parts: string[] = [];
  if (openings > 0) parts.push(`${openings} Opening${openings === 1 ? '' : 's'}`);
  if (deviations > 0) parts.push(`${deviations} Dev`);
  if (tactics > 0) parts.push(`${tactics} Tactic${tactics === 1 ? '' : 's'}`);
  if (defense > 0) parts.push(`${defense} Defense`);
  return parts.join(' · ');
}

export function shouldShowTiltWrapUp(consecutiveMisses: number): boolean {
  return consecutiveMisses >= 3;
}

export async function loadActiveWorkout(): Promise<PersistedWorkoutState | null> {
  if (!db?.sessionState || typeof db.sessionState.get !== 'function') return null;
  try {
    const rec = await db.sessionState.get('active_workout');
    const st = rec?.activeWorkout as PersistedWorkoutState | undefined;
    if (!st || !Array.isArray(st.steps) || st.steps.length === 0) return null;
    if (st.currentIndex >= st.steps.length) return null;
    return st;
  } catch {
    return null;
  }
}

export async function saveActiveWorkout(state: PersistedWorkoutState): Promise<void> {
  if (!db?.sessionState || typeof db.sessionState.put !== 'function') return;
  try {
    await db.sessionState.put({
      id: 'active_workout',
      updatedAt: Date.now(),
      activeWorkout: state,
    });
  } catch {
    // ignore storage errors
  }
}

export async function clearActiveWorkout(): Promise<void> {
  if (!db?.sessionState || typeof db.sessionState.delete !== 'function') return;
  try {
    await db.sessionState.delete('active_workout');
  } catch {
    // ignore storage errors
  }
}
