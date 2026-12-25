import { createEmptyCard, Rating, type Card, type Grade } from 'ts-fsrs';
import { loadLazyPuzzlePool } from '../data/puzzlePool';
import { db } from '../db/database';
import type {
  CorpusItem,
  FailureMode,
  FsrsCardRecord,
  FsrsStage,
  MomentRecord,
  Motif,
  PrecomputedBranchMap,
  PrecomputedLine,
} from '../types';
import { findIsomorphicSibling, type IsomorphicMatch } from './isomorphism';
import {
  computePostReviewCoolingMs,
  computeTacticalGrade,
  getCardRetrievability,
  isLeechCard,
  isPracticeAhead,
  recordReviewLog,
  scheduleCard,
  scoreCardPriority,
} from './srsCore';

export interface GradeMetrics {
  solvedFirstTry: boolean;
  hintsUsed: number;
  timeTakenSec: number;
  timeLimitSec: number;
  failed?: boolean;
  targetUserPlies?: number;
  tacticPerPlyMs?: number;
  failureMode?: FailureMode;
}

export interface ResolvedFsrsDrill {
  fen: string;
  pvUci: string[];
  title: string;
  corpusId: string | null;
  motifs: Motif[];
  rating?: number;
  structuralScore: number;
  visualOverlap: number;
  transformApplied: IsomorphicMatch['transformApplied'];
  analysisDepth?: number;
  precomputedLines?: PrecomputedLine[];
  precomputedBranches?: PrecomputedBranchMap;
}

export async function queueMomentToFsrs(
  moment: MomentRecord,
  failureMode?: FailureMode,
  opts?: { skipAnchor?: boolean; failed?: boolean; clean?: boolean; userElo?: number }
): Promise<FsrsCardRecord> {
  const cardKind: FsrsCardRecord['cardKind'] =
    moment.lens === 'STEELMAN_DUEL' ? 'steelman_defense' : 'tactical_transfer';
  const existing = await db.fsrsCards.where('originMomentId').equals(moment.id).first();
  if (existing) {
    const patch: Partial<FsrsCardRecord> = {};
    if (failureMode && existing.lastFailureMode !== failureMode) {
      patch.lastFailureMode = failureMode;
    }
    if (!existing.cardKind) {
      patch.cardKind = cardKind;
    }
    if (!existing.maiaTag && moment.maiaInsight?.tag) {
      patch.maiaTag = moment.maiaInsight.tag;
    }
    if (!existing.steelmanReplyUci && moment.steelmanReplyUci) {
      patch.steelmanReplyUci = moment.steelmanReplyUci;
    }
    if (!existing.precomputedLines?.length && moment.precomputedLines?.length) {
      patch.analysisDepth = moment.analysisDepth;
      patch.precomputedLines = moment.precomputedLines;
      if (moment.precomputedBranches) {
        patch.precomputedBranches = moment.precomputedBranches;
      }
    }
    if (Object.keys(patch).length > 0) {
      await db.fsrsCards.update(existing.id, patch);
    }
    return { ...existing, ...patch };
  }

  const now = new Date();
  const isClean = Boolean(opts?.clean ?? opts?.skipAnchor);
  const coolingMs = computePostReviewCoolingMs({
    failed: Boolean(opts?.failed),
    clean: isClean,
  });
  const dueMs = now.getTime() + coolingMs;
  const emptyCard: Card = { ...createEmptyCard(now), due: new Date(dueMs) };
  const record: FsrsCardRecord = {
    id: `fsrs-${moment.id}`,
    originMomentId: moment.id,
    originFen: moment.fen,
    originPvUci: moment.bestPvUci,
    fingerprint: moment.fingerprint,
    card: emptyCard,
    stage: opts?.skipAnchor && cardKind !== 'steelman_defense' ? 'ISOMORPHIC_1' : 'ANCHOR',
    seenCorpusIds: [],
    lastFailureMode: failureMode ?? moment.failureMode,
    due: dueMs,
    coolingUntil: dueMs,
    cardKind,
    ...(moment.maiaInsight?.tag ? { maiaTag: moment.maiaInsight.tag } : {}),
    ...(moment.steelmanReplyUci ? { steelmanReplyUci: moment.steelmanReplyUci } : {}),
    ...(moment.analysisDepth ? { analysisDepth: moment.analysisDepth } : {}),
    ...(moment.precomputedLines ? { precomputedLines: moment.precomputedLines } : {}),
    ...(moment.precomputedBranches ? { precomputedBranches: moment.precomputedBranches } : {}),
  };

  await db.fsrsCards.put(record);

  // Also add tactical moments to corpus as user_mined so future mistakes can match against them
  if (
    moment.lens !== 'QUIET_IMPROVEMENT' &&
    moment.lens !== 'STEELMAN_DUEL' &&
    moment.lens !== 'TIME_BLEED'
  ) {
    const minedCorpusItem: CorpusItem = {
      id: `mined-${moment.id}`,
      fen: moment.fen,
      pvUci: moment.bestPvUci,
      rating:
        typeof opts?.userElo === 'number' && Number.isFinite(opts.userElo)
          ? Math.round(opts.userElo)
          : 1300 + moment.depthLayer * 150,
      motifs: moment.fingerprint.motifs,
      title: `${moment.lens.replace(/_/g, ' ')} (Move ${moment.moveNumber})`,
      fingerprint: moment.fingerprint,
      source: 'user_mined',
    };
    await db.corpus.put(minedCorpusItem);
  }

  return record;
}

export function computeStrictGrade(metrics: GradeMetrics): Grade {
  return computeTacticalGrade(metrics);
}

function nextStage(current: FsrsStage, grade: Grade, leech = false): FsrsStage {
  if (leech) {
    return 'ANCHOR';
  }
  if (grade === Rating.Again) {
    return current === 'ANCHOR' ? 'ANCHOR' : 'ISOMORPHIC_1';
  }
  if (grade === Rating.Hard) {
    return current;
  }
  switch (current) {
    case 'ANCHOR':
      return 'ISOMORPHIC_1';
    case 'ISOMORPHIC_1':
      return 'ISOMORPHIC_2';
    case 'ISOMORPHIC_2':
      return 'MASTERED';
    case 'MASTERED':
      return 'MASTERED';
  }
}

export async function gradeAndAdvanceCard(
  record: FsrsCardRecord,
  metrics: GradeMetrics,
  solvedCorpusId: string | null,
  opts?: { practiceAheadSandbox?: boolean }
): Promise<{ updated: FsrsCardRecord; rating: Grade; sandbox?: boolean }> {
  const now = new Date();
  const domain =
    record.cardKind === 'steelman_defense' ? 'steelman_defense' : 'tactical_transfer';
  const pillar = domain === 'steelman_defense' ? 'conversionClock' : 'tacticalSpeed';
  const retrievabilityBefore = getCardRetrievability(domain, record.card, now);
  const grade = computeTacticalGrade({
    ...metrics,
    card: record.card,
    now,
  });

  const sandbox = Boolean(opts?.practiceAheadSandbox || isPracticeAhead(record.card, now.getTime()));
  const contextMode =
    domain === 'steelman_defense'
      ? 'steelman'
      : record.stage === 'ANCHOR'
        ? 'anchor'
        : 'isomorphic';

  if (sandbox) {
    void recordReviewLog({
      cardId: record.id,
      domain,
      pillar,
      rating: grade as 1 | 2 | 3 | 4,
      elapsedMs: Math.round(metrics.timeTakenSec * 1000),
      hints: metrics.hintsUsed,
      wasLapse: grade === Rating.Again,
      retrievabilityBefore,
      contextMode,
      at: now.getTime(),
    });
    return { updated: record, rating: grade, sandbox: true };
  }

  const result = scheduleCard(domain, record.card, grade, now);
  const leech = isLeechCard(result.card);

  const nextSeen = solvedCorpusId
    ? Array.from(new Set([...record.seenCorpusIds, solvedCorpusId]))
    : record.seenCorpusIds;

  const updated: FsrsCardRecord = {
    ...record,
    card: result.card,
    stage: nextStage(record.stage, grade, leech),
    seenCorpusIds: nextSeen,
    lastFailureMode: metrics.failureMode ?? record.lastFailureMode,
    due: result.card.due.getTime(),
    lastElapsedMs: Math.round(metrics.timeTakenSec * 1000),
    leech,
  };

  await db.fsrsCards.put(updated);
  void recordReviewLog({
    cardId: updated.id,
    domain,
    pillar,
    rating: grade as 1 | 2 | 3 | 4,
    elapsedMs: Math.round(metrics.timeTakenSec * 1000),
    hints: metrics.hintsUsed,
    wasLapse: grade === Rating.Again,
    retrievabilityBefore,
    contextMode,
    at: now.getTime(),
  });
  return { updated, rating: grade, sandbox: false };
}

export function sortDueFsrsCards(
  cards: FsrsCardRecord[],
  nowMs = Date.now()
): FsrsCardRecord[] {
  return [...cards].sort((a, b) => {
    const scoreA = scoreCardPriority({
      domain: a.cardKind === 'steelman_defense' ? 'steelman_defense' : 'tactical_transfer',
      card: a.card,
      now: nowMs,
      maiaTag: a.maiaTag,
      troubleScore: a.leech ? 80 : 0,
    });
    const scoreB = scoreCardPriority({
      domain: b.cardKind === 'steelman_defense' ? 'steelman_defense' : 'tactical_transfer',
      card: b.card,
      now: nowMs,
      maiaTag: b.maiaTag,
      troubleScore: b.leech ? 80 : 0,
    });
    return scoreB - scoreA || a.due - b.due;
  });
}

export async function resolveReviewDrill(
  record: FsrsCardRecord,
  targetRating?: number
): Promise<ResolvedFsrsDrill> {
  if (record.stage === 'ANCHOR' || record.cardKind === 'steelman_defense') {
    return {
      fen: record.originFen,
      pvUci: record.originPvUci,
      title:
        record.cardKind === 'steelman_defense'
          ? 'Survival Defense (Hold the Line)'
          : 'Anchor Position (Exact Game Blunder)',
      corpusId: null,
      motifs: record.fingerprint.motifs,
      structuralScore: 1,
      visualOverlap: 1,
      transformApplied: 'NONE',
      ...(record.analysisDepth ? { analysisDepth: record.analysisDepth } : {}),
      ...(record.precomputedLines ? { precomputedLines: record.precomputedLines } : {}),
      ...(record.precomputedBranches ? { precomputedBranches: record.precomputedBranches } : {}),
    };
  }

  const [dbCorpus, lazyPool] = await Promise.all([db.corpus.toArray(), loadLazyPuzzlePool()]);
  const seenIds = new Set(dbCorpus.map((c) => c.id));
  const corpus = [...dbCorpus];
  for (const item of lazyPool) {
    if (!seenIds.has(item.id)) {
      corpus.push(item);
      seenIds.add(item.id);
    }
  }
  const exclude = [...record.seenCorpusIds, `mined-${record.originMomentId}`];
  const match = findIsomorphicSibling(
    record.fingerprint,
    record.originFen,
    corpus,
    exclude,
    targetRating
  );

  if (!match) {
    return {
      fen: record.originFen,
      pvUci: record.originPvUci,
      title: 'Anchor Replay',
      corpusId: null,
      motifs: record.fingerprint.motifs,
      structuralScore: 1,
      visualOverlap: 1,
      transformApplied: 'NONE',
      ...(record.analysisDepth ? { analysisDepth: record.analysisDepth } : {}),
      ...(record.precomputedLines ? { precomputedLines: record.precomputedLines } : {}),
      ...(record.precomputedBranches ? { precomputedBranches: record.precomputedBranches } : {}),
    };
  }

  return {
    fen: match.item.fen,
    pvUci: match.item.pvUci,
    title: match.item.title,
    corpusId: match.item.id,
    motifs: match.item.motifs,
    rating: match.item.rating,
    structuralScore: match.structuralScore,
    visualOverlap: match.visualOverlap,
    transformApplied: match.transformApplied,
  };
}

export function formatNextDue(dueMs: number, nowMs = Date.now()): string {
  const diffSec = Math.round((dueMs - nowMs) / 1000);
  if (diffSec <= 60) return 'Now';
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `in ${diffMin}m`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 48) return `in ${diffHr}h`;
  const diffDays = Math.round(diffHr / 24);
  return `in ${diffDays}d`;
}

export async function getDueFsrsCards(): Promise<FsrsCardRecord[]> {
  const now = Date.now();
  return db.fsrsCards.where('due').belowOrEqual(now).toArray();
}
