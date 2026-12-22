import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyCard } from 'ts-fsrs';
import type {
  CorpusItem,
  FsrsCardRecord,
  GameRecord,
  MomentRecord,
  WoodpeckerSetRecord,
} from '../../types';
import { extractFingerprint } from '../isomorphism';

const mockGames: GameRecord[] = [];
const mockMoments: MomentRecord[] = [];
const mockFsrs: FsrsCardRecord[] = [];
const mockWoodpecker: WoodpeckerSetRecord[] = [];
const mockCorpus: CorpusItem[] = [];

vi.mock('../../db/database', () => ({
  db: {
    games: {
      toArray: vi.fn(async () => [...mockGames]),
      update: vi.fn(async (id: string, patch: Partial<GameRecord>) => {
        const idx = mockGames.findIndex((g) => g.id === id);
        if (idx >= 0) mockGames[idx] = { ...mockGames[idx], ...patch };
        return 1;
      }),
    },
    moments: {
      toArray: vi.fn(async () => [...mockMoments]),
      where: vi.fn(() => ({
        equals: (gameId: string) => ({
          toArray: vi.fn(async () => mockMoments.filter((m) => m.gameId === gameId)),
          delete: vi.fn(async () => {
            for (let i = mockMoments.length - 1; i >= 0; i--) {
              if (mockMoments[i].gameId === gameId) mockMoments.splice(i, 1);
            }
            return 1;
          }),
        }),
      })),
      put: vi.fn(async (m: MomentRecord) => {
        const idx = mockMoments.findIndex((x) => x.id === m.id);
        if (idx >= 0) mockMoments[idx] = m;
        else mockMoments.push(m);
        return m.id;
      }),
    },
    fsrsCards: {
      toArray: vi.fn(async () => [...mockFsrs]),
      put: vi.fn(async (c: FsrsCardRecord) => {
        const idx = mockFsrs.findIndex((x) => x.id === c.id);
        if (idx >= 0) mockFsrs[idx] = c;
        else mockFsrs.push(c);
        return c.id;
      }),
    },
    woodpeckerSets: {
      toArray: vi.fn(async () => [...mockWoodpecker]),
      put: vi.fn(async (s: WoodpeckerSetRecord) => {
        const idx = mockWoodpecker.findIndex((x) => x.id === s.id);
        if (idx >= 0) mockWoodpecker[idx] = s;
        else mockWoodpecker.push(s);
        return s.id;
      }),
    },
    corpus: {
      get: vi.fn(async (id: string) => mockCorpus.find((c) => c.id === id)),
      put: vi.fn(async (item: CorpusItem) => {
        const idx = mockCorpus.findIndex((c) => c.id === item.id);
        if (idx >= 0) mockCorpus[idx] = item;
        else mockCorpus.push(item);
        return item.id;
      }),
    },
    structureDepth: {
      get: vi.fn(async () => undefined),
      put: vi.fn(async () => 'hash'),
    },
    sparringPositions: {
      get: vi.fn(async () => undefined),
      put: vi.fn(async () => 'id'),
    },
  },
}));

vi.mock('../stockfish', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../stockfish')>();
  return {
    ...actual,
    stockfish: {
      init: vi.fn(async () => undefined),
      setChess960: vi.fn(async () => undefined),
      analyze: vi.fn(async (_fen: string, opts?: { depth?: number }) => ({
        bestMove: 'e2e4',
        lines: [
          {
            multipv: 1,
            depth: opts?.depth ?? 16,
            scoreCp: 35,
            mate: null,
            pv: ['e2e4', 'e7e5'],
            winProbStm: 54,
          },
        ],
      })),
    },
  };
});

import { reanalyzeAllStoredData } from '../reanalyzer';

const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

describe('reanalyzeAllStoredData', () => {
  beforeEach(() => {
    mockGames.length = 0;
    mockMoments.length = 0;
    mockFsrs.length = 0;
    mockWoodpecker.length = 0;
    mockCorpus.length = 0;
  });

  it('re-analyzes orphan moments, FSRS repeat cards, and Woodpecker sets while preserving progress', async () => {
    const dueTs = Date.now() + 86_400_000;
    mockMoments.push({
      id: 'orphan-1',
      gameId: 'deleted-game',
      moveNumber: 5,
      fen: START_FEN,
      lens: 'MISSED_PUNISHMENT',
      sideToPlay: 'w',
      userPlayedUci: 'a2a3',
      bestPvUci: ['d2d4'],
      winDropPct: 20,
      causalSummary: 'summary',
      diagnosticPrompt: '',
      diagnosticTargetSquares: [],
      solved: true,
      attempts: 3,
      failureMode: 'Tunnel Vision',
      due: dueTs,
      depthLayer: 1,
      fingerprint: extractFingerprint(START_FEN, ['d2d4']),
    });

    const cardState = createEmptyCard(new Date(dueTs));
    mockFsrs.push({
      id: 'fsrs-orphan-1',
      originMomentId: 'orphan-1',
      originFen: START_FEN,
      originPvUci: ['d2d4'],
      fingerprint: extractFingerprint(START_FEN, ['d2d4']),
      card: cardState,
      stage: 'ISOMORPHIC_1',
      seenCorpusIds: ['c-1'],
      lastFailureMode: 'Tunnel Vision',
      due: dueTs,
    });

    mockWoodpecker.push({
      id: 'wp-1',
      name: 'Test Set',
      items: [
        {
          id: 'wp-item-1',
          fen: START_FEN,
          pvUci: ['d2d4'],
          motifs: [],
          rating: 1400,
          title: 'Board 1',
        },
      ],
      currentCycle: 2,
      currentIndex: 0,
      currentTimesSec: [4.2],
      currentCorrect: 1,
      cycleHistory: [],
      createdAt: 1,
      updatedAt: 1,
    });

    const summary = await reanalyzeAllStoredData('fast');
    expect(summary.momentsUpdated).toBe(1);
    expect(summary.fsrsCardsUpdated).toBe(1);
    expect(summary.woodpeckerBoardsUpdated).toBe(1);

    // User progress preserved
    expect(mockMoments[0].solved).toBe(true);
    expect(mockMoments[0].attempts).toBe(3);
    expect(mockMoments[0].failureMode).toBe('Tunnel Vision');
    expect(mockMoments[0].precomputedLines?.length).toBeGreaterThan(0);

    expect(mockFsrs[0].stage).toBe('ISOMORPHIC_1');
    expect(mockFsrs[0].due).toBe(dueTs);
    expect(mockFsrs[0].seenCorpusIds).toEqual(['c-1']);
    expect(mockFsrs[0].precomputedLines?.length).toBeGreaterThan(0);

    expect(mockWoodpecker[0].currentCycle).toBe(2);
    expect(mockWoodpecker[0].currentTimesSec).toEqual([4.2]);
    expect(mockWoodpecker[0].items[0].precomputedLines?.length).toBeGreaterThan(0);
  });

  it('honors AbortSignal cleanly', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(reanalyzeAllStoredData('fast', undefined, ac.signal)).rejects.toThrow(/cancelled/i);
  });
});
