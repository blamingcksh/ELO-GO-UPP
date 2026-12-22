import { createEmptyCard, fsrs, Rating, type Grade } from 'ts-fsrs';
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
import { extractFingerprint, findIsomorphicSibling, type IsomorphicMatch } from './isomorphism';
import type { OpeningLeakNode } from './openingLeaks';

const scheduler = fsrs({
  request_retention: 0.9,
  enable_fuzz: false,
  enable_short_term: true,
});

export interface GradeMetrics {
  solvedFirstTry: boolean;
  hintsUsed: number;
  timeTakenSec: number;
  timeLimitSec: number;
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
  opts?: { skipAnchor?: boolean; userElo?: number }
): Promise<FsrsCardRecord> {
  const existing = await db.fsrsCards.where('originMomentId').equals(moment.id).first();
  if (existing) {
    const patch: Partial<FsrsCardRecord> = {};
    if (failureMode && existing.lastFailureMode !== failureMode) {
      patch.lastFailureMode = failureMode;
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
  const emptyCard = createEmptyCard(now);
  const record: FsrsCardRecord = {
    id: `fsrs-${moment.id}`,
    originMomentId: moment.id,
    originFen: moment.fen,
    originPvUci: moment.bestPvUci,
    fingerprint: moment.fingerprint,
    card: emptyCard,
    stage: opts?.skipAnchor ? 'ISOMORPHIC_1' : 'ANCHOR',
    seenCorpusIds: [],
    lastFailureMode: failureMode ?? moment.failureMode,
    due: now.getTime(),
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

export async function queueOpeningLeakToFsrs(
  leak: OpeningLeakNode,
  bestPvUci: string[]
): Promise<FsrsCardRecord> {
  const existing = await db.fsrsCards.where('originMomentId').equals(leak.id).first();
  if (existing) {
    return existing;
  }

  const pv = bestPvUci.length > 0 ? bestPvUci : leak.suggestedPvUci ?? [leak.topPlayedMove.uci];
  const fingerprint = extractFingerprint(leak.fen, pv);
  const now = new Date();
  const emptyCard = createEmptyCard(now);
  const record: FsrsCardRecord = {
    id: `fsrs-${leak.id}`,
    originMomentId: leak.id,
    originFen: leak.fen,
    originPvUci: pv,
    fingerprint,
    card: emptyCard,
    stage: 'ANCHOR',
    seenCorpusIds: [],
    due: now.getTime(),
  };

  await db.fsrsCards.put(record);

  const leakTitle = leak.lineSan
    ? `Opening Leak: ${leak.lineSan}`
    : `Opening Leak (Move ${leak.moveNumber})`;
  await db.corpus.put({
    id: `mined-${leak.id}`,
    fen: leak.fen,
    pvUci: pv,
    rating: 1350,
    motifs: fingerprint.motifs,
    title: leakTitle,
    fingerprint,
    source: 'user_mined',
  });

  return record;
}

export function computeStrictGrade(metrics: GradeMetrics): Grade {
  if (!metrics.solvedFirstTry && metrics.hintsUsed >= 2) {
    return Rating.Again;
  }
  if (!metrics.solvedFirstTry || metrics.hintsUsed > 0 || metrics.timeTakenSec > metrics.timeLimitSec * 0.8) {
    return Rating.Hard;
  }
  if (metrics.timeTakenSec <= metrics.timeLimitSec * 0.4 && metrics.hintsUsed === 0 && metrics.solvedFirstTry) {
    return Rating.Easy;
  }
  return Rating.Good;
}

function nextStage(current: FsrsStage, grade: Grade): FsrsStage {
  if (grade === Rating.Again) {
    return current === 'ANCHOR' ? 'ANCHOR' : 'ISOMORPHIC_1';
  }
  if (grade === Rating.Hard) {
    return current === 'ANCHOR' ? 'ISOMORPHIC_1' : current;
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
  solvedCorpusId: string | null
): Promise<{ updated: FsrsCardRecord; rating: Grade }> {
  const grade = computeStrictGrade(metrics);
  const now = new Date();
  const result = scheduler.next(record.card, now, grade);

  const nextSeen = solvedCorpusId
    ? Array.from(new Set([...record.seenCorpusIds, solvedCorpusId]))
    : record.seenCorpusIds;

  const updated: FsrsCardRecord = {
    ...record,
    card: result.card,
    stage: nextStage(record.stage, grade),
    seenCorpusIds: nextSeen,
    lastFailureMode: metrics.failureMode ?? record.lastFailureMode,
    due: result.card.due.getTime(),
  };

  await db.fsrsCards.put(updated);
  return { updated, rating: grade };
}

export async function resolveReviewDrill(
  record: FsrsCardRecord,
  targetRating?: number
): Promise<ResolvedFsrsDrill> {
  if (record.stage === 'ANCHOR') {
    return {
      fen: record.originFen,
      pvUci: record.originPvUci,
      title: 'Anchor Position (Exact Game Blunder)',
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
