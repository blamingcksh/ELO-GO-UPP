import { describe, expect, it } from 'vitest';
import { createEmptyCard } from 'ts-fsrs';
import { parseAndValidateBackup } from '../../db/database';
import { OPENINGS_PROGRESS_VERSION } from '../openingLoader';

describe('dbMigrationV4 backup validation & hydration', () => {
  it('hydrates v4 backups including sparringPositions FSRS Dates and reviewLogs', () => {
    const now = new Date('2026-12-24T10:00:00.000Z');
    const card = createEmptyCard(now);
    const payload = JSON.stringify({
      app: 'ELO-GO-UPP',
      schemaVersion: 4,
      openingsProgressVersion: OPENINGS_PROGRESS_VERSION,
      exportedAt: now.toISOString(),
      data: {
        games: [],
        moments: [],
        fsrsCards: [
          {
            id: 'fsrs-1',
            originMomentId: 'm1',
            originFen: '8/8/8/8/8/8/4K3/4k3 w - - 0 1',
            originPvUci: ['e2e3'],
            fingerprint: {
              motifs: ['endgame_technique'],
              plyDepth: 1,
              moveRoleSeq: [],
              activePieces: ['k'],
              geometryVectors: [],
              occupiedSquares: [],
            },
            card,
            stage: 'ANCHOR',
            seenCorpusIds: [],
            due: now.getTime(),
            cardKind: 'tactical_transfer',
          },
        ],
        userCorpus: [],
        skillProfile: [],
        structureDepth: [],
        novelties: [],
        sparringPositions: [
          {
            id: 'sp-1',
            kind: 'BLOWN_WIN',
            title: 'Blown win',
            subtitle: 'Convert',
            fen: '8/8/8/8/8/8/4K3/4k3 w - - 0 1',
            userColor: 'w',
            initialClockSec: 45,
            incrementSec: 3,
            startWinProb: 85,
            goal: 'win',
            attempts: 1,
            solvedCount: 0,
            createdAt: now.getTime(),
            card,
            due: now.getTime(),
          },
        ],
        repertoireProgress: [
          {
            id: 'rep|n0',
            repId: 'rep',
            nodeKey: 'n0',
            card,
            recentResults: [],
            attempts: 1,
            correct: 1,
            locked: false,
            due: now.getTime(),
          },
        ],
        reviewLogs: [
          {
            cardId: 'fsrs-1',
            domain: 'tactical_transfer',
            pillar: 'tacticalSpeed',
            rating: 3,
            elapsedMs: 4200,
            hints: 0,
            wasLapse: false,
            retrievabilityBefore: 0.9,
            at: now.getTime(),
          },
        ],
        trainingSessions: [
          {
            id: 'stoplight-1',
            mode: 'stoplight',
            startedAt: now.getTime() - 60_000,
            completedAt: now.getTime(),
            accuracyPct: 80,
            itemsCompleted: 6,
            clockIq: 88,
          },
        ],
      },
    });

    const parsed = parseAndValidateBackup(payload);
    expect(parsed.schemaVersion).toBe(4);
    expect(parsed.openingsProgressVersion).toBe(OPENINGS_PROGRESS_VERSION);
    expect(parsed.data.fsrsCards[0].card.due).toBeInstanceOf(Date);
    expect(parsed.data.sparringPositions?.[0].card?.due).toBeInstanceOf(Date);
    expect(parsed.data.repertoireProgress?.[0].card.due).toBeInstanceOf(Date);
    expect(parsed.data.reviewLogs).toHaveLength(1);
    expect(parsed.data.trainingSessions).toHaveLength(1);
  });

  it('continues accepting legacy v1/v2/v3 backups cleanly without openingsProgressVersion', () => {
    for (const schemaVersion of [1, 2, 3] as const) {
      const legacy = JSON.stringify({
        app: 'ELO-GO-UPP',
        schemaVersion,
        exportedAt: '2026-12-20T00:00:00.000Z',
        data: {
          games: [],
          moments: [],
          fsrsCards: [],
          userCorpus: [],
          skillProfile: [],
          structureDepth: [],
          novelties: [],
          repertoireProgress: [
            {
              id: 'rep|old',
              repId: 'rep',
              nodeKey: 'old',
              card: createEmptyCard(new Date('2026-12-20T00:00:00.000Z')),
              recentResults: [],
              attempts: 2,
              correct: 0,
              locked: false,
              due: 1000,
            },
          ],
        },
      });
      const parsed = parseAndValidateBackup(legacy);
      expect(parsed.schemaVersion).toBe(schemaVersion);
      expect(parsed.openingsProgressVersion).toBeUndefined();
    }
  });
});
