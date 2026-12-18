import Dexie, { type Table } from 'dexie';
import type {
  CorpusItem,
  FailureMode,
  FsrsCardRecord,
  GameRecord,
  MomentRecord,
  NoveltyRecord,
  SkillProfileRecord,
  StructureDepthRecord,
} from '../types';

export class CrucibleDatabase extends Dexie {
  games!: Table<GameRecord, string>;
  moments!: Table<MomentRecord, string>;
  fsrsCards!: Table<FsrsCardRecord, string>;
  corpus!: Table<CorpusItem, string>;
  skillProfile!: Table<SkillProfileRecord, string>;
  structureDepth!: Table<StructureDepthRecord, string>;
  novelties!: Table<NoveltyRecord, string>;

  constructor() {
    super('CrucibleDB');
    this.version(1).stores({
      games: 'id, source, playedAt, analyzed',
      moments: 'id, gameId, lens, solved, due',
      fsrsCards: 'id, originMomentId, due, stage',
      corpus: 'id, rating, *motifs',
      skillProfile: 'id',
      structureDepth: 'structureHash',
      novelties: 'id, createdAt',
    });
  }
}

export const db = new CrucibleDatabase();

export const DEFAULT_FAILURE_HISTOGRAM: Record<FailureMode, number> = {
  'Tunnel Vision': 0,
  'Horizon Cut-off': 0,
  'Hope Chess': 0,
  'Missed Gift': 0,
  'Initiative Drop': 0,
  'Phantom Fear': 0,
};

export const DEFAULT_SKILL_PROFILE: SkillProfileRecord = {
  id: 'primary',
  dna: {
    blunderRadar: 820,
    plyDepth: 850,
    quietAttack: 780,
    baitResistance: 800,
    steelmanSurvival: 790,
    isomorphicTransfer: 810,
    prophylaxis: 770,
  },
  failureHistogram: { ...DEFAULT_FAILURE_HISTOGRAM },
  // Brutal from Day 1 — no handholding
  calibration: {
    vizPlyDepth: 4,
    vizFogMode: 'ghost',
    radarSeconds: 6,
    baitSeconds: 10,
    autopsySeconds: 35,
    miningMode: 'fast',
  },
  sessionsCompleted: 0,
  totalSolved: 0,
  totalAttempted: 0,
  lastUpdated: Date.now(),
};

export async function ensureSkillProfile(): Promise<SkillProfileRecord> {
  const existing = await db.skillProfile.get('primary');
  if (existing) {
    if (!existing.calibration.miningMode) {
      const patched: SkillProfileRecord = {
        ...existing,
        calibration: { ...DEFAULT_SKILL_PROFILE.calibration, ...existing.calibration },
      };
      await db.skillProfile.put(patched);
      return patched;
    }
    return existing;
  }
  await db.skillProfile.put(DEFAULT_SKILL_PROFILE);
  return DEFAULT_SKILL_PROFILE;
}

export async function updateSkillDna(
  key: keyof SkillProfileRecord['dna'],
  delta: number,
  solved: boolean,
  failureMode?: FailureMode
): Promise<SkillProfileRecord> {
  const profile = await ensureSkillProfile();
  const nextScore = Math.max(400, Math.min(2600, Math.round(profile.dna[key] + delta)));
  const nextHist = { ...profile.failureHistogram };
  if (failureMode) {
    nextHist[failureMode] = (nextHist[failureMode] ?? 0) + 1;
  }
  const updated: SkillProfileRecord = {
    ...profile,
    dna: { ...profile.dna, [key]: nextScore },
    failureHistogram: nextHist,
    totalSolved: profile.totalSolved + (solved ? 1 : 0),
    totalAttempted: profile.totalAttempted + 1,
    lastUpdated: Date.now(),
  };
  await db.skillProfile.put(updated);
  return updated;
}

export async function recordFailureModeTag(
  prevMode: FailureMode | undefined,
  nextMode: FailureMode
): Promise<SkillProfileRecord> {
  const profile = await ensureSkillProfile();
  if (prevMode === nextMode) return profile;
  const nextHist = { ...profile.failureHistogram };
  if (prevMode) {
    nextHist[prevMode] = Math.max(0, (nextHist[prevMode] ?? 0) - 1);
  }
  nextHist[nextMode] = (nextHist[nextMode] ?? 0) + 1;
  const updated: SkillProfileRecord = {
    ...profile,
    failureHistogram: nextHist,
    lastUpdated: Date.now(),
  };
  await db.skillProfile.put(updated);
  return updated;
}

export async function updateCalibration(
  patch: Partial<SkillProfileRecord['calibration']>
): Promise<SkillProfileRecord> {
  const profile = await ensureSkillProfile();
  const updated: SkillProfileRecord = {
    ...profile,
    calibration: { ...profile.calibration, ...patch },
    lastUpdated: Date.now(),
  };
  await db.skillProfile.put(updated);
  return updated;
}
