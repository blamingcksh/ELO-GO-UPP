import { fsrs, generatorParameters, Rating, State, type Card, type Grade, type RecordLogItem } from 'ts-fsrs';
import { db } from '../db/database';
import type {
  DailyBudgetConfig,
  MaiaMomentTag,
  PersistedRetestEntry,
  ReviewLogRecord,
  SrsCardKind,
} from '../types';

export const MAX_REVIEW_LOGS = 5000;
export const DEFAULT_DAILY_BUDGET: DailyBudgetConfig = {
  newCap: 12,
  reviewCap: 50,
  workoutMinutes: 15,
};

const RETENTION_BY_DOMAIN: Record<SrsCardKind, number> = {
  tactical_transfer: 0.9,
  opening_node: 0.92,
  opening_deviation_punish: 0.9,
  steelman_defense: 0.88,
  conversion_sparring: 0.85,
};

const schedulers = {
  tactical_transfer: fsrs(
    generatorParameters({
      request_retention: RETENTION_BY_DOMAIN.tactical_transfer,
      maximum_interval: 180,
      enable_fuzz: true,
      enable_short_term: true,
    })
  ),
  opening_node: fsrs(
    generatorParameters({
      request_retention: RETENTION_BY_DOMAIN.opening_node,
      maximum_interval: 180,
      enable_fuzz: true,
      enable_short_term: true,
    })
  ),
  opening_deviation_punish: fsrs(
    generatorParameters({
      request_retention: RETENTION_BY_DOMAIN.opening_deviation_punish,
      maximum_interval: 180,
      enable_fuzz: true,
      enable_short_term: true,
    })
  ),
  steelman_defense: fsrs(
    generatorParameters({
      request_retention: RETENTION_BY_DOMAIN.steelman_defense,
      maximum_interval: 180,
      enable_fuzz: true,
      enable_short_term: true,
    })
  ),
  conversion_sparring: fsrs(
    generatorParameters({
      request_retention: RETENTION_BY_DOMAIN.conversion_sparring,
      maximum_interval: 180,
      enable_fuzz: true,
      enable_short_term: true,
    })
  ),
};

export function getScheduler(domain: SrsCardKind) {
  return schedulers[domain];
}

/**
 * Returns estimated FSRS-6 retrievability in [0, 1] using ts-fsrs v6 `scheduler.retrievability`.
 * New or missing cards return 1.
 */
export function getCardRetrievability(
  domain: SrsCardKind,
  card: Card | undefined | null,
  now: Date | number = new Date()
): number {
  if (!card || card.state === State.New) return 1;
  const dt = now instanceof Date ? now : new Date(now);
  try {
    const val = schedulers[domain].retrievability(card, dt);
    if (typeof val === 'number' && Number.isFinite(val)) {
      return Math.max(0, Math.min(1, val));
    }
    return 1;
  } catch {
    return 1;
  }
}

/**
 * Consolidation guardrail: `Rating.Easy` is mathematically disallowed until a card has
 * graduated to `State.Review`, at least 50% of its scheduled interval has elapsed, and
 * at least 4 hours have passed since the latest guided encoding event.
 */
export function canAwardEasy(
  card: Card | undefined | null,
  now: Date | number = new Date(),
  lastEncodedAtMs?: number
): boolean {
  if (!card || card.state !== State.Review) return false;
  if (!card.last_review) return false;
  const nowMs = now instanceof Date ? now.getTime() : now;
  const lastMs =
    card.last_review instanceof Date ? card.last_review.getTime() : new Date(card.last_review).getTime();
  if (!Number.isFinite(lastMs)) return false;

  const minElapsedMs = 0.5 * Math.max(1, card.scheduled_days || 1) * 86_400_000;
  if (nowMs - lastMs < minElapsedMs) return false;
  if (typeof lastEncodedAtMs === 'number' && lastEncodedAtMs > 0) {
    if (nowMs - lastEncodedAtMs < 4 * 3_600_000) return false;
  }
  return true;
}

export function isPracticeAhead(card: Card | undefined | null, nowMs = Date.now()): boolean {
  if (!card || card.state === State.New) return false;
  const dueMs = card.due instanceof Date ? card.due.getTime() : new Date(card.due).getTime();
  return Number.isFinite(dueMs) && dueMs > nowMs;
}

export function isLeechCard(card: Card | undefined | null, troubleScore = 0): boolean {
  return (card?.lapses ?? 0) >= 6 || troubleScore >= 75;
}

export function deriveOpeningStage(card: Card | undefined | null): 'learning' | 'graduated' {
  return card?.state === State.Review ? 'graduated' : 'learning';
}

/**
 * Post-Review cooling-off delay to prevent immediate working-memory inflation.
 * Failed -> +20m · Hints/strikes -> +4h · Clean solve -> +20h.
 */
export function computePostReviewCoolingMs(opts: { failed: boolean; clean: boolean }): number {
  if (opts.failed) return 20 * 60_000;
  if (opts.clean) return 20 * 3_600_000;
  return 4 * 3_600_000;
}

export function computeNormalizedOpeningPaceMs(basePaceMs: number, ply: number): number {
  const safeBase = Math.max(1500, Math.min(6000, basePaceMs || 3000));
  return Math.round(safeBase * (1 + 0.06 * Math.max(0, ply - 4)));
}

export function computeNormalizedTacticSec(tacticPerPlyMs: number, targetUserPlies: number): number {
  const safeBase = Math.max(2000, Math.min(25_000, tacticPerPlyMs || 8000));
  return (safeBase / 1000) * (0.7 + 0.35 * Math.max(1, targetUserPlies));
}

export interface TacticalGradeInput {
  solvedFirstTry: boolean;
  hintsUsed: number;
  timeTakenSec: number;
  timeLimitSec: number;
  failed?: boolean;
  targetUserPlies?: number;
  tacticPerPlyMs?: number;
  card?: Card;
  now?: Date;
}

/**
 * Psychologically honest tactical SRS grading:
 * - Failure or hint reveal -> `Rating.Again` (true FSRS lapse).
 * - First-try miss on a 1-ply board -> `Rating.Again`.
 * - Multi-ply clean recovery on try 2 with 0 hints -> `Rating.Hard` (caller freezes stage).
 * - Fast clean solve -> `Rating.Easy` only when `canAwardEasy` permits, else `Rating.Good`.
 */
export function computeTacticalGrade(metrics: TacticalGradeInput): Grade {
  if (metrics.failed || metrics.hintsUsed > 0) {
    return Rating.Again;
  }

  const plies = Math.max(1, metrics.targetUserPlies ?? 1);
  if (!metrics.solvedFirstTry) {
    return plies <= 1 ? Rating.Again : Rating.Hard;
  }

  const normalizedSec = computeNormalizedTacticSec(metrics.tacticPerPlyMs ?? 8000, plies);
  const hardThreshold = Math.max(metrics.timeLimitSec * 0.8, normalizedSec * 1.4);
  if (metrics.timeTakenSec > hardThreshold) {
    return Rating.Hard;
  }

  const easyThreshold = Math.min(metrics.timeLimitSec * 0.4, normalizedSec * 0.65);
  if (metrics.timeTakenSec <= easyThreshold) {
    if (metrics.card) {
      return canAwardEasy(metrics.card, metrics.now ?? new Date()) ? Rating.Easy : Rating.Good;
    }
    return Rating.Easy;
  }

  return Rating.Good;
}

export type OpeningGradeLabel = 'instant' | 'solid' | 'slow' | 'missed';

export interface OpeningGradeInput {
  card: Card;
  outcome: 'perfect' | 'sound_alt' | 'wrong';
  elapsedMs: number;
  paceMs: number;
  ply?: number;
  now?: Date;
  lastGuidedAtMs?: number;
}

export function computeOpeningGrade(input: OpeningGradeInput): {
  grade: Grade;
  rating: OpeningGradeLabel;
} {
  if (input.outcome === 'wrong') {
    return { grade: Rating.Again, rating: 'missed' };
  }
  if (input.outcome === 'sound_alt') {
    return { grade: Rating.Hard, rating: 'slow' };
  }

  const expectedMs = computeNormalizedOpeningPaceMs(input.paceMs, input.ply ?? 4);
  if (input.elapsedMs > expectedMs * 1.75) {
    return { grade: Rating.Hard, rating: 'slow' };
  }

  if (input.elapsedMs <= expectedMs * 0.85) {
    const allowEasy = canAwardEasy(input.card, input.now ?? new Date(), input.lastGuidedAtMs);
    return allowEasy
      ? { grade: Rating.Easy, rating: 'instant' }
      : { grade: Rating.Good, rating: 'solid' };
  }

  return { grade: Rating.Good, rating: 'solid' };
}

export function scheduleCard(
  domain: SrsCardKind,
  card: Card,
  grade: Grade,
  now: Date = new Date()
): RecordLogItem {
  return schedulers[domain].next(card, now, grade);
}

/**
 * Stability-gated context variability for Opening SRS:
 * - Learning / S < 5d -> 100% Path Replay
 * - 5d <= S < 14d -> 50% Cold Start / 50% Path Replay
 * - S >= 14d -> 50% Cold Start / 25% Path Replay / 25% Deviation Curveball
 */
export function chooseOpeningContextMode(
  card: Card | undefined | null,
  hasCurveball: boolean,
  random: () => number = Math.random
): 'path' | 'cold' | 'curveball' {
  if (!card || card.state !== State.Review) return 'path';
  const s = card.stability ?? 0;
  if (s < 5) return 'path';
  const r = random();
  if (s < 14) {
    return r < 0.5 ? 'cold' : 'path';
  }
  if (r < 0.5) return 'cold';
  if (r < 0.75) return 'path';
  return hasCurveball ? 'curveball' : 'path';
}

export interface CardPriorityInput {
  domain: SrsCardKind;
  card: Card | undefined | null;
  now?: Date | number;
  hasActiveGameLeak?: boolean;
  troubleScore?: number;
  maiaTag?: MaiaMomentTag;
  reach?: number;
}

/**
 * Unified priority score across SRS queues:
 * Active Game Leak > Overdue Low-R(t) & Trouble > Maia COMMON_TRAP / BLINDSPOT >
 * Standard Due > New > Deprioritized ENGINE_ONLY.
 */
export function scoreCardPriority(input: CardPriorityInput): number {
  const {
    domain,
    card,
    now = Date.now(),
    hasActiveGameLeak = false,
    troubleScore = 0,
    maiaTag,
    reach = 0,
  } = input;

  const r = getCardRetrievability(domain, card, now);
  const urgency = (1 - r) * 180; // lower retrievability -> higher urgency

  let score = urgency + troubleScore * 1.6 + Math.min(40, reach * 45);
  if (hasActiveGameLeak) score += 500;
  if (maiaTag === 'COMMON_TRAP') score += 95;
  else if (maiaTag === 'BLINDSPOT') score += 80;
  else if (maiaTag === 'FINDABLE_TACTIC') score += 45;
  else if (maiaTag === 'ENGINE_ONLY') score -= 75;

  if (card && card.state === State.Relearning) score += 60;
  else if (card && card.state === State.Learning) score += 35;

  return Math.round(score * 100) / 100;
}

// --- Persistence helpers (guarded for non-IndexedDB unit test contexts) ---

export async function recordReviewLog(entry: Omit<ReviewLogRecord, 'id'>): Promise<void> {
  if (!db?.reviewLogs || typeof db.reviewLogs.add !== 'function') return;
  try {
    await db.reviewLogs.add(entry);
    const count = await db.reviewLogs.count();
    if (count > MAX_REVIEW_LOGS) {
      const overflow = count - MAX_REVIEW_LOGS;
      const oldestKeys = await db.reviewLogs.orderBy('id').limit(overflow).primaryKeys();
      if (oldestKeys.length > 0) {
        await db.reviewLogs.bulkDelete(oldestKeys);
      }
    }
  } catch {
    // Non-critical telemetry write
  }
}

export interface PersistedOpeningRetestState {
  cardsDone: number;
  entries: PersistedRetestEntry[];
}

export async function loadPersistedRetestState(repId: string): Promise<PersistedOpeningRetestState> {
  if (!db?.sessionState || typeof db.sessionState.get !== 'function') {
    return { cardsDone: 0, entries: [] };
  }
  try {
    const rec = await db.sessionState.get('opening_retest');
    if (!rec) return { cardsDone: 0, entries: [] };
    return {
      cardsDone: rec.cardsDoneByRep?.[repId] ?? 0,
      entries: (rec.retestQueue ?? []).filter((e) => e.repId === repId),
    };
  } catch {
    return { cardsDone: 0, entries: [] };
  }
}

export async function savePersistedRetestState(
  repId: string,
  cardsDone: number,
  queue: Map<string, { readyAt: number; readyAfterMs: number; wasMiss: boolean }>
): Promise<void> {
  if (!db?.sessionState || typeof db.sessionState.put !== 'function') return;
  try {
    const existing = await db.sessionState.get('opening_retest');
    const otherEntries = (existing?.retestQueue ?? []).filter((e) => e.repId !== repId);
    const ownEntries: PersistedRetestEntry[] = Array.from(queue.entries()).map(([nodeKey, v]) => ({
      repId,
      nodeKey,
      readyAt: v.readyAt,
      readyAfterMs: v.readyAfterMs,
      wasMiss: v.wasMiss,
    }));
    await db.sessionState.put({
      id: 'opening_retest',
      updatedAt: Date.now(),
      retestQueue: [...otherEntries, ...ownEntries],
      cardsDoneByRep: { ...(existing?.cardsDoneByRep ?? {}), [repId]: cardsDone },
    });
  } catch {
    // ignore storage errors
  }
}

function todayKey(now: Date | number = new Date()): string {
  const dt = now instanceof Date ? now : new Date(now);
  return dt.toISOString().slice(0, 10);
}

export async function getDailyBudgetState(now: Date | number = new Date()): Promise<{
  date: string;
  newCount: number;
  reviewCount: number;
}> {
  const date = todayKey(now);
  if (!db?.sessionState || typeof db.sessionState.get !== 'function') {
    return { date, newCount: 0, reviewCount: 0 };
  }
  try {
    const rec = await db.sessionState.get('daily_budget');
    if (!rec || rec.dailyDate !== date) {
      return { date, newCount: 0, reviewCount: 0 };
    }
    return {
      date,
      newCount: rec.dailyNewCount ?? 0,
      reviewCount: rec.dailyReviewCount ?? 0,
    };
  } catch {
    return { date, newCount: 0, reviewCount: 0 };
  }
}

export async function incrementDailyBudget(
  kind: 'new' | 'review',
  now: Date | number = new Date()
): Promise<void> {
  if (!db?.sessionState || typeof db.sessionState.put !== 'function') return;
  try {
    const cur = await getDailyBudgetState(now);
    await db.sessionState.put({
      id: 'daily_budget',
      updatedAt: Date.now(),
      dailyDate: cur.date,
      dailyNewCount: cur.newCount + (kind === 'new' ? 1 : 0),
      dailyReviewCount: cur.reviewCount + (kind === 'review' ? 1 : 0),
    });
  } catch {
    // ignore storage errors
  }
}
