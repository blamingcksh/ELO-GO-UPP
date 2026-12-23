import Dexie, { type Table } from 'dexie';
import type {
  CorpusItem,
  CustomRepertoireRecord,
  FailureMode,
  FsrsCardRecord,
  GameRecord,
  MomentRecord,
  NoveltyRecord,
  RepertoireProgressRecord,
  SkillProfileRecord,
  SparringPositionRecord,
  StructureDepthRecord,
  WoodpeckerSetRecord,
} from '../types';

export class CrucibleDatabase extends Dexie {
  games!: Table<GameRecord, string>;
  moments!: Table<MomentRecord, string>;
  fsrsCards!: Table<FsrsCardRecord, string>;
  corpus!: Table<CorpusItem, string>;
  skillProfile!: Table<SkillProfileRecord, string>;
  structureDepth!: Table<StructureDepthRecord, string>;
  novelties!: Table<NoveltyRecord, string>;
  sparringPositions!: Table<SparringPositionRecord, string>;
  woodpeckerSets!: Table<WoodpeckerSetRecord, string>;
  repertoireProgress!: Table<RepertoireProgressRecord, string>;
  customRepertoires!: Table<CustomRepertoireRecord, string>;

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
    this.version(2).stores({
      games: 'id, source, playedAt, analyzed',
      moments: 'id, gameId, lens, solved, due',
      fsrsCards: 'id, originMomentId, due, stage',
      corpus: 'id, rating, *motifs',
      skillProfile: 'id',
      structureDepth: 'structureHash',
      novelties: 'id, createdAt',
      sparringPositions: 'id, kind, gameId, createdAt',
      woodpeckerSets: 'id, updatedAt',
    });
    this.version(3).stores({
      games: 'id, source, playedAt, analyzed',
      moments: 'id, gameId, lens, solved, due',
      fsrsCards: 'id, originMomentId, due, stage',
      corpus: 'id, rating, *motifs',
      skillProfile: 'id',
      structureDepth: 'structureHash',
      novelties: 'id, createdAt',
      sparringPositions: 'id, kind, gameId, createdAt',
      woodpeckerSets: 'id, updatedAt',
      repertoireProgress: 'id, repId, due, locked',
      customRepertoires: 'id, color, updatedAt',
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
    blunderRadar: 1000,
    plyDepth: 1000,
    quietAttack: 1000,
    baitResistance: 1000,
    steelmanSurvival: 1000,
    isomorphicTransfer: 1000,
    prophylaxis: 1000,
  },
  failureHistogram: { ...DEFAULT_FAILURE_HISTOGRAM },
  // Brutal from Day 1 — no handholding
  calibration: {
    vizPlyDepth: 4,
    vizFogMode: 'ghost',
    radarSeconds: 6,
    baitSeconds: 10,
    autopsySeconds: 35,
    repeatSeconds: 25,
    miningMode: 'fast',
    engineWorkers: 'auto',
    blindLensMode: true,
    thinkLockSeconds: 0,
    commitMode: false,
  },
  sessionsCompleted: 0,
  totalSolved: 0,
  totalAttempted: 0,
  lastUpdated: Date.now(),
};

export async function ensureSkillProfile(): Promise<SkillProfileRecord> {
  const existing = await db.skillProfile.get('primary');
  if (existing) {
    if (
      existing.calibration.miningMode === undefined ||
      existing.calibration.engineWorkers === undefined ||
      existing.calibration.blindLensMode === undefined ||
      existing.calibration.thinkLockSeconds === undefined ||
      existing.calibration.repeatSeconds === undefined ||
      existing.calibration.commitMode === undefined
    ) {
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

export async function incrementSessionsCompleted(): Promise<SkillProfileRecord> {
  const profile = await ensureSkillProfile();
  const updated: SkillProfileRecord = {
    ...profile,
    sessionsCompleted: (profile.sessionsCompleted ?? 0) + 1,
    lastUpdated: Date.now(),
  };
  await db.skillProfile.put(updated);
  return updated;
}

export async function deleteGameAndMoments(gameId: string): Promise<void> {
  await db.transaction('rw', [db.games, db.moments, db.sparringPositions], async () => {
    await Promise.all([
      db.games.delete(gameId),
      db.moments.where('gameId').equals(gameId).delete(),
      db.sparringPositions.where('gameId').equals(gameId).delete(),
    ]);
  });
}

export async function clearAllUserData(): Promise<void> {
  await db.transaction(
    'rw',
    [
      db.games,
      db.moments,
      db.fsrsCards,
      db.corpus,
      db.skillProfile,
      db.structureDepth,
      db.novelties,
      db.sparringPositions,
      db.woodpeckerSets,
      db.repertoireProgress,
      db.customRepertoires,
    ],
    async () => {
      await Promise.all([
        db.games.clear(),
        db.moments.clear(),
        db.fsrsCards.clear(),
        db.skillProfile.clear(),
        db.structureDepth.clear(),
        db.novelties.clear(),
        db.sparringPositions.clear(),
        db.woodpeckerSets.clear(),
        db.repertoireProgress.clear(),
        db.customRepertoires.clear(),
        db.corpus.filter((c) => c.source === 'user_mined').delete(),
      ]);
      await db.skillProfile.put({ ...DEFAULT_SKILL_PROFILE, lastUpdated: Date.now() });
    }
  );
}

export interface CrucibleBackupV1 {
  app: 'ELO-GO-UPP';
  schemaVersion: 1 | 2 | 3;
  exportedAt: string;
  data: {
    games: GameRecord[];
    moments: MomentRecord[];
    fsrsCards: FsrsCardRecord[];
    userCorpus: CorpusItem[];
    skillProfile: SkillProfileRecord[];
    structureDepth: StructureDepthRecord[];
    novelties: NoveltyRecord[];
    sparringPositions?: SparringPositionRecord[];
    woodpeckerSets?: WoodpeckerSetRecord[];
    repertoireProgress?: RepertoireProgressRecord[];
    customRepertoires?: CustomRepertoireRecord[];
  };
}

export interface RestoreSummary {
  games: number;
  moments: number;
  fsrsCards: number;
  novelties: number;
}

export async function exportDatabaseBackup(): Promise<CrucibleBackupV1> {
  const [
    games,
    moments,
    fsrsCards,
    allCorpus,
    skillProfile,
    structureDepth,
    novelties,
    sparringPositions,
    woodpeckerSets,
    repertoireProgress,
    customRepertoires,
  ] = await Promise.all([
    db.games.toArray(),
    db.moments.toArray(),
    db.fsrsCards.toArray(),
    db.corpus.toArray(),
    db.skillProfile.toArray(),
    db.structureDepth.toArray(),
    db.novelties.toArray(),
    db.sparringPositions.toArray(),
    db.woodpeckerSets.toArray(),
    db.repertoireProgress.toArray(),
    db.customRepertoires.toArray(),
  ]);

  return {
    app: 'ELO-GO-UPP',
    schemaVersion: 3,
    exportedAt: new Date().toISOString(),
    data: {
      games,
      moments,
      fsrsCards,
      userCorpus: allCorpus.filter((c) => c.source === 'user_mined'),
      skillProfile,
      structureDepth,
      novelties,
      sparringPositions,
      woodpeckerSets,
      repertoireProgress,
      customRepertoires,
    },
  };
}

export function parseAndValidateBackup(rawJson: string): CrucibleBackupV1 {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('File is not valid JSON.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid backup format.');
  }

  const obj = parsed as Partial<CrucibleBackupV1>;
  if (
    obj.app !== 'ELO-GO-UPP' ||
    (obj.schemaVersion !== 1 && obj.schemaVersion !== 2 && obj.schemaVersion !== 3) ||
    !obj.data
  ) {
    throw new Error('Not a valid ELO GO UPP backup file.');
  }

  const d = obj.data;
  if (
    !Array.isArray(d.games) ||
    !Array.isArray(d.moments) ||
    !Array.isArray(d.fsrsCards) ||
    !Array.isArray(d.skillProfile) ||
    !Array.isArray(d.structureDepth) ||
    !Array.isArray(d.novelties)
  ) {
    throw new Error('Backup file is missing required tables.');
  }

  for (let i = 0; i < d.games.length; i++) {
    const g = d.games[i] as Partial<GameRecord> | null;
    if (!g || typeof g.id !== 'string' || typeof g.pgn !== 'string') {
      throw new Error(`Invalid game entry at index ${i}.`);
    }
  }
  for (let i = 0; i < d.moments.length; i++) {
    const m = d.moments[i] as Partial<MomentRecord> | null;
    if (!m || typeof m.id !== 'string' || typeof m.fen !== 'string') {
      throw new Error(`Invalid moment entry at index ${i}.`);
    }
  }

  // Rehydrate ts-fsrs Date fields lost during JSON serialization
  const hydratedCards: FsrsCardRecord[] = d.fsrsCards.map((rec, idx) => {
    if (!rec || typeof rec.id !== 'string' || typeof rec.originFen !== 'string' || !rec.card) {
      throw new Error(`Invalid FSRS card entry at index ${idx}.`);
    }
    const dueDate = new Date(rec.card.due);
    if (Number.isNaN(dueDate.getTime())) {
      throw new Error(`Invalid FSRS card due date at index ${idx}.`);
    }
    const lastReview = rec.card.last_review ? new Date(rec.card.last_review) : undefined;
    if (lastReview && Number.isNaN(lastReview.getTime())) {
      throw new Error(`Invalid FSRS card last_review date at index ${idx}.`);
    }
    return {
      ...rec,
      card: {
        ...rec.card,
        due: dueDate,
        last_review: lastReview,
      },
    };
  });

  const hydratedRepProgress: RepertoireProgressRecord[] = Array.isArray(d.repertoireProgress)
    ? d.repertoireProgress.map((rec) => {
        const dueDate = rec.card?.due ? new Date(rec.card.due) : new Date(rec.due || Date.now());
        const lastReview = rec.card?.last_review ? new Date(rec.card.last_review) : undefined;
        return {
          ...rec,
          card: {
            ...rec.card,
            due: dueDate,
            last_review: lastReview,
          },
        };
      })
    : [];

  return {
    app: 'ELO-GO-UPP',
    schemaVersion: obj.schemaVersion,
    exportedAt: typeof obj.exportedAt === 'string' ? obj.exportedAt : new Date().toISOString(),
    data: {
      games: d.games,
      moments: d.moments,
      fsrsCards: hydratedCards,
      userCorpus: Array.isArray(d.userCorpus) ? d.userCorpus : [],
      skillProfile: d.skillProfile,
      structureDepth: d.structureDepth,
      novelties: d.novelties,
      sparringPositions: Array.isArray(d.sparringPositions) ? d.sparringPositions : [],
      woodpeckerSets: Array.isArray(d.woodpeckerSets) ? d.woodpeckerSets : [],
      repertoireProgress: hydratedRepProgress,
      customRepertoires: Array.isArray(d.customRepertoires) ? d.customRepertoires : [],
    },
  };
}

export async function importDatabaseBackup(rawJson: string): Promise<RestoreSummary> {
  const backup = parseAndValidateBackup(rawJson);
  const {
    games,
    moments,
    fsrsCards,
    userCorpus,
    skillProfile,
    structureDepth,
    novelties,
    sparringPositions = [],
    woodpeckerSets = [],
    repertoireProgress = [],
    customRepertoires = [],
  } = backup.data;

  await db.transaction(
    'rw',
    [
      db.games,
      db.moments,
      db.fsrsCards,
      db.corpus,
      db.skillProfile,
      db.structureDepth,
      db.novelties,
      db.sparringPositions,
      db.woodpeckerSets,
      db.repertoireProgress,
      db.customRepertoires,
    ],
    async () => {
      await Promise.all([
        db.games.clear(),
        db.moments.clear(),
        db.fsrsCards.clear(),
        db.skillProfile.clear(),
        db.structureDepth.clear(),
        db.novelties.clear(),
        db.sparringPositions.clear(),
        db.woodpeckerSets.clear(),
        db.repertoireProgress.clear(),
        db.customRepertoires.clear(),
        db.corpus.filter((c) => c.source === 'user_mined').delete(),
      ]);

      if (games.length > 0) await db.games.bulkPut(games);
      if (moments.length > 0) await db.moments.bulkPut(moments);
      if (fsrsCards.length > 0) await db.fsrsCards.bulkPut(fsrsCards);
      if (userCorpus.length > 0) await db.corpus.bulkPut(userCorpus);
      if (skillProfile.length > 0) {
        const patched = skillProfile.map((p) => ({
          ...p,
          calibration: { ...DEFAULT_SKILL_PROFILE.calibration, ...p.calibration },
        }));
        await db.skillProfile.bulkPut(patched);
      } else {
        await db.skillProfile.put(DEFAULT_SKILL_PROFILE);
      }
      if (structureDepth.length > 0) await db.structureDepth.bulkPut(structureDepth);
      if (novelties.length > 0) await db.novelties.bulkPut(novelties);
      if (sparringPositions.length > 0) await db.sparringPositions.bulkPut(sparringPositions);
      if (woodpeckerSets.length > 0) await db.woodpeckerSets.bulkPut(woodpeckerSets);
      if (repertoireProgress.length > 0) await db.repertoireProgress.bulkPut(repertoireProgress);
      if (customRepertoires.length > 0) await db.customRepertoires.bulkPut(customRepertoires);
    }
  );

  return {
    games: games.length,
    moments: moments.length,
    fsrsCards: fsrsCards.length,
    novelties: novelties.length,
  };
}
