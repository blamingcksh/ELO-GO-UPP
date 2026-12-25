import { db, ensureSkillProfile } from '../db/database';
import type {
  BrainPillarId,
  BrainPillars,
  BrainPillarState,
  FailureMode,
  GameRecord,
  MomentRecord,
  SkillDna,
  SkillProfileRecord,
} from '../types';
import { summarizeClockDiscipline } from './openingLeaks';
import { computeRapidForensics } from './rapidForensics';

export const PILLAR_ORDER: BrainPillarId[] = [
  'boardVision',
  'calculation',
  'impulseControl',
  'tacticalSpeed',
  'openingMastery',
  'conversionClock',
];

export const PILLAR_META: Record<
  BrainPillarId,
  { label: string; shortLabel: string; tip: string; legacyDna: keyof SkillDna }
> = {
  boardVision: {
    label: 'Board Vision & Threats',
    shortLabel: 'Vision',
    tip: 'Spotting loose pieces, opponent threats, and hanging blunders before moving.',
    legacyDna: 'blunderRadar',
  },
  calculation: {
    label: 'Calculation & Depth',
    shortLabel: 'Calc',
    tip: 'Visualizing multi-ply forcing lines without dropping pieces at the horizon.',
    legacyDna: 'plyDepth',
  },
  impulseControl: {
    label: 'Impulse & Trap Resistance',
    shortLabel: 'Inhibition',
    tip: 'Avoiding knee-jerk blunders and checking opponent refutations before committing.',
    legacyDna: 'baitResistance',
  },
  tacticalSpeed: {
    label: 'Tactical Pattern Speed',
    shortLabel: 'Tactics',
    tip: 'Recognizing recurring motifs quickly across transformed boards.',
    legacyDna: 'isomorphicTransfer',
  },
  openingMastery: {
    label: 'Opening Mastery & Punish',
    shortLabel: 'Openings',
    tip: 'Playing high-accuracy theory and punishing opponent deviations cleanly.',
    legacyDna: 'quietAttack',
  },
  conversionClock: {
    label: 'Conversion, Defense & Clock IQ',
    shortLabel: 'Convert/IQ',
    tip: 'Holding tough positions, converting winning edges, and managing clock pressure.',
    legacyDna: 'steelmanSurvival',
  },
};

function clampRating(val: number): number {
  return Math.max(400, Math.min(2600, Math.round(val)));
}

function makePillarState(baseRating: number, rd = 220): BrainPillarState {
  return {
    rating: clampRating(baseRating),
    rd,
    trend7d: 0,
    lastTrainedAt: 0,
    gameEvidenceCount: 0,
    drillEvidenceCount: 0,
  };
}

export function seedBrainPillars(baseElo = 1200): BrainPillars {
  const safe = clampRating(Number.isFinite(baseElo) ? baseElo : 1200);
  return {
    boardVision: makePillarState(safe),
    calculation: makePillarState(safe),
    impulseControl: makePillarState(safe),
    tacticalSpeed: makePillarState(safe),
    openingMastery: makePillarState(safe),
    conversionClock: makePillarState(safe),
  };
}

/**
 * Returns existing 6-pillar model if present; otherwise seeds from estimated user Elo
 * and applies lightweight adjustments from real-game forensics.
 */
export function ensureBrainPillars(
  profile: SkillProfileRecord,
  games: GameRecord[] = [],
  moments: MomentRecord[] = []
): BrainPillars {
  if (profile.pillars) {
    const seeded = seedBrainPillars(1200);
    const out = { ...seeded };
    for (const id of PILLAR_ORDER) {
      if (profile.pillars[id]) {
        out[id] = { ...profile.pillars[id] };
      }
    }
    return out;
  }

  const forensics = computeRapidForensics(games, moments);
  const baseElo = forensics.estimatedUserElo ?? 1200;
  const pillars = seedBrainPillars(baseElo);

  if (games.length > 0) {
    const scoredOpenings = games.filter(
      (g) => g.openingReport && g.openingReport.openingMovesEvaluated > 0
    );
    if (scoredOpenings.length > 0) {
      const avgAcc =
        scoredOpenings.reduce((s, g) => s + g.openingReport!.openingAccuracyPct, 0) /
        scoredOpenings.length;
      const offset = Math.round((avgAcc - 85) * 6);
      pillars.openingMastery.rating = clampRating(baseElo + offset);
      pillars.openingMastery.gameEvidenceCount = scoredOpenings.length;
      pillars.openingMastery.rd = Math.max(90, Math.round(220 - scoredOpenings.length * 8));
    }

    const clockStats = summarizeClockDiscipline(moments);
    if (clockStats.taggedTotal >= 3) {
      const impulseOffset = clockStats.impulsePct >= 35 ? -80 : clockStats.impulsePct <= 15 ? 40 : 0;
      pillars.impulseControl.rating = clampRating(baseElo + impulseOffset);
      pillars.impulseControl.gameEvidenceCount = clockStats.taggedTotal;
      pillars.impulseControl.rd = Math.max(90, Math.round(220 - clockStats.taggedTotal * 5));
    }

    if (forensics.decidedGames >= 3) {
      const convDelta =
        forensics.conversionRatePct !== null ? Math.round((forensics.conversionRatePct - 60) * 2) : 0;
      const flagDelta = forensics.flagRatePct >= 15 ? -60 : 0;
      pillars.conversionClock.rating = clampRating(baseElo + convDelta + flagDelta);
      pillars.conversionClock.gameEvidenceCount = forensics.decidedGames;
      pillars.conversionClock.rd = Math.max(95, Math.round(220 - forensics.decidedGames * 6));
    }

    const tvCount = profile.failureHistogram['Tunnel Vision'] ?? 0;
    const hzCount = profile.failureHistogram['Horizon Cut-off'] ?? 0;
    if (tvCount > 0) {
      pillars.boardVision.rating = clampRating(baseElo - Math.min(120, tvCount * 15));
      pillars.boardVision.gameEvidenceCount = tvCount;
    }
    if (hzCount > 0) {
      pillars.calculation.rating = clampRating(baseElo - Math.min(120, hzCount * 15));
      pillars.calculation.gameEvidenceCount = hzCount;
    }
  }

  return pillars;
}

export interface RecordPillarEvidenceOptions {
  solved: boolean;
  quality?: 'perfect' | 'good' | 'hard' | 'fail';
  failureMode?: FailureMode;
  source?: 'drill' | 'srs' | 'game';
  countAttempt?: boolean;
  baseEloHint?: number;
  now?: number;
  legacyDnaKey?: keyof SkillDna;
  legacyDelta?: number;
}

/**
 * Updates both the unified 6-pillar LearnerModel (RD-weighted Elo step) and the legacy
 * `profile.dna` field so existing screens and backups stay 100% consistent.
 */
export async function recordPillarEvidence(
  pillar: BrainPillarId,
  opts: RecordPillarEvidenceOptions
): Promise<SkillProfileRecord> {
  const profile = await ensureSkillProfile();
  const pillars = ensureBrainPillars(profile);
  const current = pillars[pillar];
  const now = opts.now ?? Date.now();

  const quality = opts.quality ?? (opts.solved ? 'good' : 'fail');
  const k = Math.max(8, Math.round(current.rd / 8));
  const multiplier =
    quality === 'perfect' ? 1.15 : quality === 'good' ? 0.85 : quality === 'hard' ? 0.25 : -0.9;
  const delta = Math.round(k * multiplier);
  const nextRating = clampRating(current.rating + delta);
  const nextRd = Math.max(45, Math.round(current.rd * 0.96));
  const withinWeek = current.lastTrainedAt > 0 && now - current.lastTrainedAt <= 7 * 86_400_000;
  const nextTrend = Math.max(-250, Math.min(250, (withinWeek ? current.trend7d : 0) + delta));

  const nextPillar: BrainPillarState = {
    rating: nextRating,
    rd: nextRd,
    trend7d: nextTrend,
    lastTrainedAt: now,
    gameEvidenceCount: current.gameEvidenceCount + (opts.source === 'game' ? 1 : 0),
    drillEvidenceCount: current.drillEvidenceCount + (opts.source !== 'game' ? 1 : 0),
  };

  const legacyKey = opts.legacyDnaKey ?? PILLAR_META[pillar].legacyDna;
  const legacyDelta =
    opts.legacyDelta ??
    (quality === 'perfect' ? 20 : quality === 'good' ? 12 : quality === 'hard' ? 4 : -10);
  const nextLegacyScore = clampRating(profile.dna[legacyKey] + legacyDelta);

  const nextHist = { ...profile.failureHistogram };
  if (opts.failureMode) {
    nextHist[opts.failureMode] = (nextHist[opts.failureMode] ?? 0) + 1;
  }

  const countAttempt = opts.countAttempt !== false;
  const updated: SkillProfileRecord = {
    ...profile,
    dna: { ...profile.dna, [legacyKey]: nextLegacyScore },
    pillars: { ...pillars, [pillar]: nextPillar },
    failureHistogram: nextHist,
    totalSolved: profile.totalSolved + (countAttempt && opts.solved ? 1 : 0),
    totalAttempted: profile.totalAttempted + (countAttempt ? 1 : 0),
    lastUpdated: now,
  };

  await db.skillProfile.put(updated);
  return updated;
}

export function getWeakestPillar(pillars: BrainPillars): BrainPillarId {
  let weakest: BrainPillarId = PILLAR_ORDER[0];
  let lowestScore = Infinity;
  for (const id of PILLAR_ORDER) {
    const p = pillars[id];
    // Slightly prioritize pillars with real evidence over totally uncalibrated ties
    const effective = p.rating;
    if (effective < lowestScore) {
      lowestScore = effective;
      weakest = id;
    }
  }
  return weakest;
}

export interface CognitiveScaffoldRecommendation {
  suggestThinkLock: boolean;
  suggestCommitMode: boolean;
  impulsePct: number;
  weakPillar: BrainPillarId;
  reasons: string[];
}

export function getCognitiveScaffolds(
  games: GameRecord[],
  moments: MomentRecord[],
  profile: SkillProfileRecord
): CognitiveScaffoldRecommendation {
  const clockStats = summarizeClockDiscipline(moments);
  const pillars = ensureBrainPillars(profile, games, moments);
  const weakPillar = getWeakestPillar(pillars);
  const reasons: string[] = [];

  const suggestThinkLock =
    clockStats.recommendThinkLock && (profile.calibration.thinkLockSeconds ?? 0) < 3;
  if (suggestThinkLock) {
    reasons.push(
      `${clockStats.impulsePct}% of tagged mistakes are impulse blunders — enable a 3–5s Think Lock.`
    );
  }

  const hopeChess = profile.failureHistogram['Hope Chess'] ?? 0;
  const suggestCommitMode = hopeChess >= 3 && !profile.calibration.commitMode;
  if (suggestCommitMode) {
    reasons.push(
      `${hopeChess} Hope Chess tags detected — turn on 2-Candidate Commit Mode to check refutations.`
    );
  }

  const forensics = computeRapidForensics(games, moments);
  if (forensics.flagRatePct >= 15) {
    reasons.push(`Flag rate is ${forensics.flagRatePct}% — add Stoplight triage sessions.`);
  }

  return {
    suggestThinkLock,
    suggestCommitMode,
    impulsePct: clockStats.impulsePct,
    weakPillar,
    reasons,
  };
}
