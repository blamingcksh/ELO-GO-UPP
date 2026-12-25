import { Rating } from 'ts-fsrs';
import type {
  CompiledRepertoire,
  GameRecord,
  OpeningBandId,
  RepertoireOpponentNode,
  RepertoirePlayerNode,
  RepertoireProgressRecord,
} from '../types';
import { auditGameAgainstRepertoire } from './openingClosedLoop';
import {
  computeBandReachMap,
  createInitialProgress,
  isNodeLocked,
  reconstructPathToNode,
} from './openingTrainer';
import {
  chooseOpeningContextMode,
  computeNormalizedOpeningPaceMs,
  computeOpeningGrade,
  deriveOpeningStage,
  getCardRetrievability,
  isLeechCard,
  isPracticeAhead,
  recordReviewLog,
  scheduleCard,
  scoreCardPriority,
} from './srsCore';

export const MAX_ACTIVE_LEARNING = 3;
export const RETEST_GAP_CARDS = 4;
export const RETEST_MIN_TIME_MS = 10 * 60_000;

export function isNodeSeen(rec: RepertoireProgressRecord | undefined): boolean {
  return Boolean(rec && ((rec.guidedViews ?? 0) > 0 || rec.attempts > 0));
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Calibrates the user's personal median think time (ms) from recent unguided correct moves.
 * Clamped to [1800, 4500] ms; defaults to 3000 ms with fewer than 8 samples.
 */
export function computePersonalPaceMs(records: Iterable<RepertoireProgressRecord>): number {
  const samples: Array<{ at: number; ms: number }> = [];
  for (const rec of records) {
    for (const r of rec.recentResults ?? []) {
      if (r.ok && !r.guided && r.ms >= 250 && r.ms <= 30_000) {
        samples.push({ at: r.at, ms: r.ms });
      }
    }
  }
  if (samples.length < 8) return 3000;
  samples.sort((a, b) => b.at - a.at);
  const recent = samples.slice(0, 40).map((s) => s.ms);
  const med = median(recent);
  return Math.max(1800, Math.min(4500, Math.round(med)));
}

export function computeTroubleScore(
  rec: RepertoireProgressRecord | undefined,
  paceMs: number
): number {
  if (!rec || rec.attempts === 0) return 0;
  const unguided = (rec.recentResults ?? []).filter((r) => !r.guided);
  const missRate = 1 - rec.correct / Math.max(1, rec.attempts);
  const lastMissed = unguided.length > 0 && !unguided[unguided.length - 1].ok;
  const recent3 = unguided.slice(-3);
  const recentMisses = recent3.filter((r) => !r.ok).length;
  const lapses = rec.card?.lapses ?? 0;
  const difficulty = rec.card?.difficulty ?? 5;
  const slowHesitation = recent3.length >= 2 && median(recent3.map((r) => r.ms)) > paceMs * 1.6;

  const raw = Math.round(
    missRate * 40 +
      (lastMissed ? 35 : 0) +
      (recentMisses >= 2 ? 20 : 0) +
      Math.min(30, lapses * 10) +
      Math.max(0, difficulty - 5) * 3 +
      (slowHesitation ? 15 : 0)
  );
  return Math.max(0, Math.min(100, raw));
}

export function isTroubleSpot(
  rec: RepertoireProgressRecord | undefined,
  paceMs: number
): boolean {
  if (!rec || rec.attempts === 0) return false;
  const unguided = (rec.recentResults ?? []).filter((r) => !r.guided);
  const lastMissed = unguided.length > 0 && !unguided[unguided.length - 1].ok;
  const recent3 = unguided.slice(-3);
  const recentMisses = recent3.filter((r) => !r.ok).length;
  const lapses = rec.card?.lapses ?? 0;
  const score = computeTroubleScore(rec, paceMs);

  return (
    (rec.attempts >= 2 &&
      (score >= 40 || recentMisses >= 2 || (rec.attempts >= 3 && rec.correct / rec.attempts < 0.65))) ||
    (rec.attempts >= 1 && lastMissed && lapses >= 1)
  );
}

export function formatInterval(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 90_000) return 'in 1 min';
  const hour = 3_600_000;
  const day = 86_400_000;
  if (ms < hour) return `in ${Math.max(1, Math.round(ms / 60_000))} min`;
  if (ms < day) {
    const hrs = Math.max(1, Math.round(ms / hour));
    return hrs === 1 ? 'in 1 hr' : `in ${hrs} hours`;
  }
  if (ms < 14 * day) {
    const days = Math.max(1, Math.round(ms / day));
    return days === 1 ? 'in 1 day' : `in ${days} days`;
  }
  const weeks = Math.max(2, Math.round(ms / (7 * day)));
  return `in ${weeks} weeks`;
}

export type SrsAttemptRating = 'guided' | 'instant' | 'solid' | 'slow' | 'missed';

export interface ApplySrsAttemptParams {
  existing?: RepertoireProgressRecord;
  repId: string;
  nodeKey: string;
  mode: 'guided' | 'unguided';
  outcome: 'perfect' | 'sound_alt' | 'wrong';
  elapsedMs: number;
  paceMs: number;
  ply?: number;
  contextMode?: 'path' | 'cold' | 'curveball';
  source?: RepertoireProgressRecord['source'];
  playedWrongUci?: string;
  practiceAheadSandbox?: boolean;
  logReview?: boolean;
  now?: Date;
}

export interface ApplySrsAttemptResult {
  record: RepertoireProgressRecord;
  rating: SrsAttemptRating;
  fsrsRating?: 1 | 2 | 3 | 4;
  nextIntervalLabel: string;
  needsSessionRetest: boolean;
  sandbox?: boolean;
}

export function applySrsAttempt(params: ApplySrsAttemptParams): ApplySrsAttemptResult {
  const {
    existing,
    repId,
    nodeKey,
    mode,
    outcome,
    elapsedMs,
    paceMs,
    ply = 4,
    contextMode = 'path',
    source,
    playedWrongUci,
    practiceAheadSandbox = false,
    logReview = false,
    now = new Date(),
  } = params;
  const base = existing ?? createInitialProgress(repId, nodeKey, now);
  const safeMs = Math.max(0, Math.round(elapsedMs));
  const nowMs = now.getTime();
  const domain = source === 'deviation_card' ? 'opening_deviation_punish' : 'opening_node';

  if (mode === 'guided') {
    const record: RepertoireProgressRecord = {
      ...base,
      stage: 'learning',
      guidedViews: (base.guidedViews ?? 0) + 1,
      due: nowMs,
      lastContext: contextMode,
      ...(source ? { source } : {}),
      recentResults: [...base.recentResults, { ok: true, ms: safeMs, at: nowMs, guided: true }].slice(-10),
    };
    return {
      record,
      rating: 'guided',
      nextIntervalLabel: `Testing from memory in ${RETEST_GAP_CARDS} cards`,
      needsSessionRetest: true,
      sandbox: false,
    };
  }

  const lastGuidedAtMs = base.recentResults
    .filter((r) => r.guided)
    .reduce((max, r) => Math.max(max, r.at), 0);

  const retrievabilityBefore = getCardRetrievability(domain, base.card, now);
  const { grade, rating } = computeOpeningGrade({
    card: base.card,
    outcome,
    elapsedMs: safeMs,
    paceMs,
    ply,
    now,
    lastGuidedAtMs: lastGuidedAtMs > 0 ? lastGuidedAtMs : undefined,
  });

  const sandbox = Boolean(practiceAheadSandbox || isPracticeAhead(base.card, nowMs));
  if (sandbox) {
    if (logReview) {
      void recordReviewLog({
        cardId: base.id,
        domain,
        pillar: 'openingMastery',
        rating: grade as 1 | 2 | 3 | 4,
        elapsedMs: safeMs,
        hints: 0,
        wasLapse: outcome === 'wrong',
        retrievabilityBefore,
        contextMode: source === 'deviation_card' ? 'deviation' : contextMode,
        at: nowMs,
      });
    }
    return {
      record: base,
      rating,
      fsrsRating: grade as 1 | 2 | 3 | 4,
      nextIntervalLabel: 'Practice sandbox · schedule preserved',
      needsSessionRetest: false,
      sandbox: true,
    };
  }

  const nextCard = scheduleCard(domain, base.card, grade, now).card;
  const stage = deriveOpeningStage(nextCard);
  const ok = outcome !== 'wrong';

  const nextRec: RepertoireProgressRecord = {
    ...base,
    card: nextCard,
    recentResults: [...base.recentResults, { ok, ms: safeMs, at: nowMs, guided: false }].slice(-10),
    attempts: base.attempts + 1,
    correct: base.correct + (ok ? 1 : 0),
    stage,
    lastContext: contextMode,
    ...(source ? { source } : {}),
    lastWrongUci: ok ? undefined : playedWrongUci ?? base.lastWrongUci,
    due: nextCard.due.getTime(),
    locked: false,
    leech: false,
  };

  const trouble = computeTroubleScore(nextRec, paceMs);
  nextRec.leech = isLeechCard(nextCard, trouble);
  const lockPaceLimitMs = Math.round(computeNormalizedOpeningPaceMs(paceMs, ply) * 1.15);
  nextRec.locked = ok ? isNodeLocked(nextRec, lockPaceLimitMs) : false;

  if (logReview) {
    void recordReviewLog({
      cardId: nextRec.id,
      domain,
      pillar: 'openingMastery',
      rating: grade as 1 | 2 | 3 | 4,
      elapsedMs: safeMs,
      hints: 0,
      wasLapse: grade === Rating.Again,
      retrievabilityBefore,
      contextMode: source === 'deviation_card' ? 'deviation' : contextMode,
      at: nowMs,
    });
  }

  return {
    record: nextRec,
    rating,
    fsrsRating: grade as 1 | 2 | 3 | 4,
    nextIntervalLabel: ok
      ? `Next review ${formatInterval(nextCard.due.getTime() - nowMs)}`
      : `Testing again in ${RETEST_GAP_CARDS} cards`,
    needsSessionRetest: outcome === 'wrong',
    sandbox: false,
  };
}

export interface GameLeakInfo {
  opponent: string;
  moveNumber: number;
  playedAt: number;
  playedUci?: string;
}

export function buildActiveGameLeakMap(
  games: GameRecord[],
  rep: CompiledRepertoire,
  progressMap: Map<string, RepertoireProgressRecord>
): Map<string, GameLeakInfo> {
  const leaks = new Map<string, GameLeakInfo>();
  const sorted = [...games].sort((a, b) => b.playedAt - a.playedAt);

  for (const g of sorted) {
    const audit = auditGameAgainstRepertoire(g, rep, progressMap);
    if (!audit || audit.exitReason !== 'user_deviation') continue;
    if (leaks.has(audit.exitNodeKey)) continue;

    const rec = progressMap.get(`${rep.id}|${audit.exitNodeKey}`);
    const lastCleanAt = (rec?.recentResults ?? [])
      .filter((r) => r.ok && !r.guided)
      .reduce((max, r) => Math.max(max, r.at), 0);
    if (lastCleanAt >= g.playedAt) continue;

    leaks.set(audit.exitNodeKey, {
      opponent: audit.opponent,
      moveNumber: audit.exitMoveNumber,
      playedAt: g.playedAt,
      playedUci: audit.exitMoveUci,
    });
  }

  return leaks;
}

export interface RetestEntry {
  readyAt: number;
  readyAfterMs: number;
  wasMiss: boolean;
}

export interface SrsSessionState {
  cardsDone: number;
  retestQueue: Map<string, RetestEntry>;
}

export function createSrsSessionState(): SrsSessionState {
  return {
    cardsDone: 0,
    retestQueue: new Map(),
  };
}

export type SrsCardReason =
  | 'new'
  | 'retest'
  | 'retry'
  | 'game_leak'
  | 'trouble'
  | 'review'
  | 'ahead';

export type NextSrsCard =
  | {
      kind: 'chain';
      oppMoveUci: string;
      nextNodeKey: string;
      guided: boolean;
      reason: SrsCardReason;
      contextMode?: 'path' | 'cold' | 'curveball';
      leakInfo?: GameLeakInfo;
    }
  | {
      kind: 'switch';
      nextNodeKey: string;
      pathUci: string[];
      guided: boolean;
      reason: SrsCardReason;
      contextMode?: 'path' | 'cold' | 'curveball';
      leakInfo?: GameLeakInfo;
      allCaughtUp?: boolean;
    };

function computePrereqEligible(
  rep: CompiledRepertoire,
  progressMap: Map<string, RepertoireProgressRecord>
): Set<string> {
  const eligible = new Set<string>();
  const ordered = Object.keys(rep.nodes).sort(
    (a, b) => (rep.nodes[a].ply ?? 0) - (rep.nodes[b].ply ?? 0)
  );
  eligible.add(rep.root);

  for (const key of ordered) {
    if (!eligible.has(key)) continue;
    const node = rep.nodes[key];
    if (node.kind === 'player') {
      if (node.next && rep.nodes[node.next] && isNodeSeen(progressMap.get(`${rep.id}|${key}`))) {
        eligible.add(node.next);
      }
    } else {
      for (const childKey of Object.values(node.children)) {
        if (rep.nodes[childKey]) eligible.add(childKey);
      }
    }
  }
  return eligible;
}

interface CandidateInfo {
  key: string;
  bucket: number;
  ready: boolean;
  score: number;
  guided: boolean;
  reason: SrsCardReason;
  contextMode: 'path' | 'cold' | 'curveball';
  leakInfo?: GameLeakInfo;
}

function nodeHasCurveball(rep: CompiledRepertoire, node: RepertoirePlayerNode): boolean {
  if (!node.next) return false;
  const opp = rep.nodes[node.next];
  if (!opp || opp.kind !== 'opponent') return false;
  return Object.values(opp.cards).some((c) => c[1] >= 30);
}

export interface PickNextSrsCardParams {
  rep: CompiledRepertoire;
  band: OpeningBandId;
  progressMap: Map<string, RepertoireProgressRecord>;
  session: SrsSessionState;
  paceMs: number;
  gameLeakMap: Map<string, GameLeakInfo>;
  currentNodeKey?: string | null;
  now?: number;
  random?: () => number;
}

export function pickNextSrsCard(params: PickNextSrsCardParams): NextSrsCard | null {
  const {
    rep,
    band,
    progressMap,
    session,
    paceMs,
    gameLeakMap,
    currentNodeKey = null,
    now = Date.now(),
    random = Math.random,
  } = params;

  const reachMap = computeBandReachMap(rep, band);
  const eligible = computePrereqEligible(rep, progressMap);

  let hasOverdueRetest = false;
  for (const entry of session.retestQueue.values()) {
    if (entry.readyAt <= session.cardsDone || (entry.readyAfterMs > 0 && now >= entry.readyAfterMs)) {
      hasOverdueRetest = true;
      break;
    }
  }

  const classify = (key: string): CandidateInfo | null => {
    const node = rep.nodes[key];
    if (!node || node.kind !== 'player') return null;
    const rec = progressMap.get(`${rep.id}|${key}`);

    // Bucket 1: in-session re-tests — enforce genuine inter-trial lag (cards or wall time)
    const retest = session.retestQueue.get(key);
    if (retest) {
      const ready =
        retest.readyAt <= session.cardsDone ||
        (retest.readyAfterMs > 0 && now >= retest.readyAfterMs);
      return {
        key,
        bucket: 1,
        ready,
        score: 1000 - retest.readyAt,
        guided: false,
        reason: retest.wasMiss ? 'retry' : 'retest',
        contextMode: 'path',
      };
    }

    // Bucket 2: active real-game leaks
    const leakInfo = gameLeakMap.get(key);
    if (leakInfo && eligible.has(key)) {
      const seen = isNodeSeen(rec);
      return {
        key,
        bucket: 2,
        ready: true,
        score: 500 + (reachMap.get(key) ?? 0) * 100,
        guided: !seen,
        reason: 'game_leak',
        contextMode: 'path',
        leakInfo,
      };
    }

    // Bucket 3: due reviews, persisted learning cards, and trouble spots (R(t) prioritized)
    if (rec && (rec.stage === 'learning' || (rec.attempts > 0 && rec.due <= now))) {
      const trouble = computeTroubleScore(rec, paceMs);
      const priority = scoreCardPriority({
        domain: rec.source === 'deviation_card' ? 'opening_deviation_punish' : 'opening_node',
        card: rec.card,
        now,
        troubleScore: trouble,
        reach: reachMap.get(key) ?? 0,
      });
      const contextMode = chooseOpeningContextMode(rec.card, nodeHasCurveball(rep, node), random);
      return {
        key,
        bucket: 3,
        ready: true,
        score: priority,
        guided: false,
        reason: isTroubleSpot(rec, paceMs) ? 'trouble' : 'review',
        contextMode,
      };
    }

    // Bucket 4: next shallow, high-reach unseen move (capped by MAX_ACTIVE_LEARNING)
    if (!isNodeSeen(rec) && eligible.has(key)) {
      const canIntroduceNew = session.retestQueue.size < MAX_ACTIVE_LEARNING && !hasOverdueRetest;
      if (!canIntroduceNew) return null;
      const score = ((reachMap.get(key) ?? 0.001) + 0.01) / (1 + (node.ply ?? 0) * 0.12);
      return {
        key,
        bucket: 4,
        ready: true,
        score,
        guided: true,
        reason: 'new',
        contextMode: 'path',
      };
    }

    return null;
  };

  // Step A: Try chaining directly along the same line
  if (currentNodeKey && rep.nodes[currentNodeKey]?.kind === 'player') {
    const curNode = rep.nodes[currentNodeKey] as RepertoirePlayerNode;
    if (curNode.next && rep.nodes[curNode.next]?.kind === 'opponent') {
      const oppNode = rep.nodes[curNode.next] as RepertoireOpponentNode;
      const pmap = oppNode.probs[band] ?? oppNode.probs[rep.primaryBand] ?? {};

      let bestChain: (CandidateInfo & { oppMoveUci: string; chainScore: number }) | null = null;
      for (const [oppUci, childKey] of Object.entries(oppNode.children)) {
        if (childKey === currentNodeKey || rep.nodes[childKey]?.kind !== 'player') continue;
        const cand = classify(childKey);
        if (!cand || !cand.ready) continue;
        const chainScore = cand.score + (pmap[oppUci] ?? 0) * 20;
        if (
          !bestChain ||
          cand.bucket < bestChain.bucket ||
          (cand.bucket === bestChain.bucket && chainScore > bestChain.chainScore)
        ) {
          bestChain = { ...cand, oppMoveUci: oppUci, chainScore };
        }
      }

      if (bestChain) {
        return {
          kind: 'chain',
          oppMoveUci: bestChain.oppMoveUci,
          nextNodeKey: bestChain.key,
          guided: bestChain.guided,
          reason: bestChain.reason,
          contextMode: bestChain.contextMode,
          leakInfo: bestChain.leakInfo,
        };
      }
    }
  }

  // Step B: Switch to the highest-priority ready card across the repertoire
  let best: CandidateInfo | null = null;
  for (const [key, node] of Object.entries(rep.nodes)) {
    if (node.kind !== 'player') continue;
    const cand = classify(key);
    if (!cand || !cand.ready) continue;
    if (
      !best ||
      cand.bucket < best.bucket ||
      (cand.bucket === best.bucket && cand.score > best.score)
    ) {
      best = cand;
    }
  }

  if (best) {
    return {
      kind: 'switch',
      nextNodeKey: best.key,
      pathUci: reconstructPathToNode(rep, best.key, band),
      guided: best.guided,
      reason: best.reason,
      contextMode: best.contextMode,
      leakInfo: best.leakInfo,
    };
  }

  // Fallback 1: only when NO other ready card exists, pull earliest pending item in retestQueue
  let earliestKey: string | null = null;
  let earliestAt = Infinity;
  for (const [key, entry] of session.retestQueue.entries()) {
    if (rep.nodes[key]?.kind === 'player' && entry.readyAt < earliestAt) {
      earliestAt = entry.readyAt;
      earliestKey = key;
    }
  }
  if (earliestKey) {
    const entry = session.retestQueue.get(earliestKey)!;
    return {
      kind: 'switch',
      nextNodeKey: earliestKey,
      pathUci: reconstructPathToNode(rep, earliestKey, band),
      guided: false,
      reason: entry.wasMiss ? 'retry' : 'retest',
      contextMode: 'path',
    };
  }

  // Fallback 2: all caught up — practice ahead on highest-trouble or soonest-due node
  let aheadKey: string | null = null;
  let aheadTrouble = -1;
  let aheadDue = Infinity;
  for (const [key, node] of Object.entries(rep.nodes)) {
    if (node.kind !== 'player') continue;
    const rec = progressMap.get(`${rep.id}|${key}`);
    const t = computeTroubleScore(rec, paceMs);
    const d = rec?.due ?? Infinity;
    if (t > aheadTrouble || (t === aheadTrouble && d < aheadDue)) {
      aheadKey = key;
      aheadTrouble = t;
      aheadDue = d;
    }
  }
  if (!aheadKey) return null;

  return {
    kind: 'switch',
    nextNodeKey: aheadKey,
    pathUci: reconstructPathToNode(rep, aheadKey, band),
    guided: !isNodeSeen(progressMap.get(`${rep.id}|${aheadKey}`)),
    reason: 'ahead',
    contextMode: 'path',
    allCaughtUp: true,
  };
}

export interface TroubleNodeSummary {
  nodeKey: string;
  fen: string;
  ply: number;
  bestUci: string;
  attempts: number;
  correct: number;
  accuracyPct: number;
  medianMs: number;
  troubleScore: number;
  lastWrongUci?: string;
}

export interface SrsSummaryState {
  learned: number;
  total: number;
  due: number;
  troubleCount: number;
  troubleNodes: TroubleNodeSummary[];
}

export function summarizeSrsState(
  rep: CompiledRepertoire,
  progressMap: Map<string, RepertoireProgressRecord>,
  paceMs: number,
  now = Date.now()
): SrsSummaryState {
  let total = 0;
  let learned = 0;
  let due = 0;
  const troubleNodes: TroubleNodeSummary[] = [];

  for (const [key, node] of Object.entries(rep.nodes)) {
    if (node.kind !== 'player') continue;
    total++;
    const rec = progressMap.get(`${rep.id}|${key}`);
    if (!rec) continue;

    if (rec.attempts > 0) learned++;
    if (rec.stage === 'learning' || (rec.attempts > 0 && rec.due <= now)) due++;

    if (isTroubleSpot(rec, paceMs)) {
      const unguidedMs = rec.recentResults.filter((r) => !r.guided && r.ms > 0).map((r) => r.ms);
      troubleNodes.push({
        nodeKey: key,
        fen: node.fen,
        ply: node.ply,
        bestUci: rec.overrideMoveUci || node.best.uci,
        attempts: rec.attempts,
        correct: rec.correct,
        accuracyPct: rec.attempts > 0 ? Math.round((rec.correct / rec.attempts) * 100) : 0,
        medianMs: Math.round(median(unguidedMs)),
        troubleScore: computeTroubleScore(rec, paceMs),
        lastWrongUci: rec.lastWrongUci,
      });
    }
  }

  troubleNodes.sort((a, b) => b.troubleScore - a.troubleScore || a.ply - b.ply);

  return {
    learned,
    total,
    due,
    troubleCount: troubleNodes.length,
    troubleNodes: troubleNodes.slice(0, 12),
  };
}
