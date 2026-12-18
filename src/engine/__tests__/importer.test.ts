import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GameRecord } from '../../types';

const mockGamesStore = new Map<string, GameRecord>();

vi.mock('../../db/database', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/database')>();
  return {
    ...actual,
    db: {
      ...actual.db,
      games: {
        get: vi.fn(async (id: string) => mockGamesStore.get(id)),
        put: vi.fn(async (rec: GameRecord) => {
          mockGamesStore.set(rec.id, rec);
          return rec.id;
        }),
      },
      corpus: {
        bulkPut: vi.fn(async () => undefined),
      },
    },
  };
});

import {
  importFromChessCom,
  importFromLichess,
  importFromPgnText,
} from '../importer';
import { parseAndValidateBackup } from '../../db/database';

const VALID_PGN_1 = `[Event "Rated Blitz"]
[White "Alice"]
[Black "Bob"]
[Result "1-0"]

1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 5. O-O Be7 1-0`;

const VALID_PGN_2 = `[Event "Rated Rapid"]
[White "Charlie"]
[Black "Alice"]
[Result "0-1"]

1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Bg5 Be7 5. e3 O-O 0-1`;

const SHORT_ABORT_PGN = `[Event "Aborted"]
[White "Alice"]
[Black "Bob"]
[Result "*"]

1. e4 e5 *`;

beforeEach(() => {
  mockGamesStore.clear();
  vi.restoreAllMocks();
});

describe('importer: importFromPgnText', () => {
  it('splits multi-game PGNs, skips <6 ply aborts, and deduplicates already analyzed games', async () => {
    const combined = `${VALID_PGN_1}\n\n${SHORT_ABORT_PGN}\n\n${VALID_PGN_2}`;
    const first = await importFromPgnText(combined, 'w');

    expect(first.fetched).toBe(3);
    expect(first.skippedAborts).toBe(1);
    expect(first.toMine).toHaveLength(2);
    expect(first.skippedExisting).toBe(0);

    // Mark first game as analyzed and re-import the exact same PGN batch
    const firstRec = first.toMine[0];
    mockGamesStore.set(firstRec.id, { ...firstRec, analyzed: true });

    const second = await importFromPgnText(combined, 'w');
    expect(second.skippedExisting).toBe(1);
    expect(second.toMine).toHaveLength(1);
    expect(second.skippedAborts).toBe(1);
  });

  it('throws cleanly when given empty or abort-only PGN text', async () => {
    await expect(importFromPgnText('   ')).rejects.toThrow(/No valid PGN/i);
    await expect(importFromPgnText(SHORT_ABORT_PGN)).rejects.toThrow(/fewer than 6 plies/i);
  });

  it('replaces headerless "?" player names with White / Black fallbacks', async () => {
    const res = await importFromPgnText('1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0', 'w');
    expect(res.toMine).toHaveLength(1);
    expect(res.toMine[0].white).toBe('White');
    expect(res.toMine[0].black).toBe('Black');
  });
});

describe('importer: importFromLichess', () => {
  it('parses NDJSON, detects case-insensitive userColor, and skips variant/unparseable PGNs', async () => {
    const ndjson = [
      JSON.stringify({
        id: 'variant1',
        pgn: '[Variant "Crazyhouse"]\n1. e4 e5 2. N@f6 1-0',
        createdAt: 1700000003000,
        players: { white: { user: { name: 'MyUser' } }, black: { user: { name: 'Opp' } } },
      }),
      JSON.stringify({
        id: 'antichess1',
        variant: 'antichess',
        pgn: VALID_PGN_1,
        createdAt: 1700000002500,
        players: { white: { user: { name: 'MyUser' } }, black: { user: { name: 'Opp' } } },
      }),
      JSON.stringify({
        id: 'short1',
        pgn: SHORT_ABORT_PGN,
        createdAt: 1700000002000,
        players: { white: { user: { name: 'MyUser' } }, black: { user: { name: 'Opp' } } },
      }),
      JSON.stringify({
        id: 'good1',
        variant: 'standard',
        opening: { name: "Queen's Gambit Declined" },
        pgn: VALID_PGN_2,
        createdAt: 1700000001000,
        players: { white: { user: { name: 'Charlie' } }, black: { user: { name: 'MyUser' } } },
      }),
    ].join('\n');

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      ok: true,
      status: 200,
      text: async () => ndjson,
    }));
    vi.stubGlobal('fetch', fetchMock);

    const ac = new AbortController();
    const res = await importFromLichess('myuser', { limit: 5, signal: ac.signal });
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain('opening=true');
    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(ac.signal);
    expect(res.skippedAborts).toBe(3);
    expect(res.toMine).toHaveLength(1);
    expect(res.toMine[0].id).toBe('lichess-good1');
    expect(res.toMine[0].userColor).toBe('b');
    expect(res.toMine[0].openingName).toBe("Queen's Gambit Declined");
  });

  it('filters Lichess games by timeControlFilter=rapid_plus', async () => {
    const ndjson = [
      JSON.stringify({
        id: 'blitz1',
        speed: 'blitz',
        pgn: `[TimeControl "180+0"]\n1. e4 e5 2. Nf3 Nc6 3. Bb5 a6 4. Ba4 Nf6 1-0`,
        players: { white: { user: { name: 'MyUser' } }, black: { user: { name: 'Opp' } } },
      }),
      JSON.stringify({
        id: 'rapid1',
        speed: 'rapid',
        pgn: `[TimeControl "600+0"]\n1. d4 d5 2. c4 e6 3. Nc3 Nf6 4. Bg5 Be7 0-1`,
        players: { white: { user: { name: 'Opp' } }, black: { user: { name: 'MyUser' } } },
      }),
    ].join('\n');

    const fetchMock = vi.fn(async (_url: string) => ({
      ok: true,
      status: 200,
      text: async () => ndjson,
    }));
    vi.stubGlobal('fetch', fetchMock);

    const res = await importFromLichess('myuser', { limit: 5, timeControlFilter: 'rapid_plus' });
    const calledUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(calledUrl).toContain('perfType=rapid,classical');
    expect(calledUrl).toContain('clocks=true');
    expect(res.toMine).toHaveLength(1);
    expect(res.toMine[0].id).toBe('lichess-rapid1');
    expect(res.toMine[0].timeControl).toBe('rapid');
  });
});

describe('importer: importFromChessCom', () => {
  it('rolls back to the previous monthly archive when the latest month is empty', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url.endsWith('/games/archives')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            archives: [
              'https://api.chess.com/pub/player/alice/games/2026/11',
              'https://api.chess.com/pub/player/alice/games/2026/12',
            ],
          }),
        };
      }
      if (url.endsWith('/2026/12')) {
        return { ok: true, status: 200, json: async () => ({ games: [] }) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          games: [
            {
              uuid: 'cc-123',
              pgn: VALID_PGN_1,
              end_time: 1700000000,
              white: { username: 'Alice' },
              black: { username: 'Bob' },
            },
          ],
        }),
      };
    });

    vi.stubGlobal('fetch', fetchMock);

    const res = await importFromChessCom('ALICE', { limit: 5 });
    expect(res.toMine).toHaveLength(1);
    expect(res.toMine[0].id).toBe('chesscom-cc-123');
    expect(res.toMine[0].userColor).toBe('w');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('filters Chess.com games by timeControlFilter=rapid_plus', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url.endsWith('/games/archives')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ archives: ['https://api.chess.com/pub/player/alice/games/2026/12'] }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            games: [
              {
                uuid: 'cc-960',
                rules: 'chess960',
                time_class: 'rapid',
                pgn: `[TimeControl "600+0"]\n${VALID_PGN_1}`,
                white: { username: 'Alice' },
                black: { username: 'Bob' },
              },
              {
                uuid: 'cc-bullet',
                rules: 'chess',
                time_class: 'bullet',
                pgn: `[TimeControl "60+0"]\n${VALID_PGN_1}`,
                white: { username: 'Alice' },
                black: { username: 'Bob' },
              },
              {
                uuid: 'cc-rapid',
                rules: 'chess',
                time_class: 'rapid',
                pgn: `[TimeControl "600+0"]\n${VALID_PGN_2}`,
                white: { username: 'Charlie' },
                black: { username: 'Alice' },
              },
            ],
          }),
        };
      })
    );

    const res = await importFromChessCom('alice', { limit: 5, timeControlFilter: 'rapid_plus' });
    expect(res.toMine).toHaveLength(1);
    expect(res.toMine[0].id).toBe('chesscom-cc-rapid');
    expect(res.toMine[0].timeControl).toBe('rapid');
  });
});

describe('database: parseAndValidateBackup', () => {
  it('rehydrates ts-fsrs Date fields and rejects foreign JSON', () => {
    const raw = JSON.stringify({
      app: 'ELO-GO-UPP',
      schemaVersion: 1,
      exportedAt: '2026-12-18T00:00:00.000Z',
      data: {
        games: [],
        moments: [],
        fsrsCards: [
          {
            id: 'fsrs-1',
            originMomentId: 'm-1',
            originFen: '8/8/8/8/8/8/8/4K2k w - - 0 1',
            originPvUci: ['e1d1'],
            fingerprint: {
              motifs: ['endgame_technique'],
              plyDepth: 1,
              moveRoleSeq: ['KQ'],
              activePieces: ['k'],
              geometryVectors: [[0, 1]],
              occupiedSquares: [],
            },
            card: {
              due: '2026-12-20T10:00:00.000Z',
              last_review: '2026-12-18T10:00:00.000Z',
              stability: 1,
              difficulty: 5,
              elapsed_days: 0,
              scheduled_days: 2,
              learning_steps: 0,
              reps: 1,
              lapses: 0,
              state: 2,
            },
            stage: 'ISOMORPHIC_1',
            seenCorpusIds: [],
            due: 1797760800000,
          },
        ],
        userCorpus: [],
        skillProfile: [],
        structureDepth: [],
        novelties: [],
      },
    });

    const parsed = parseAndValidateBackup(raw);
    expect(parsed.data.fsrsCards[0].card.due).toBeInstanceOf(Date);
    expect(parsed.data.fsrsCards[0].card.last_review).toBeInstanceOf(Date);

    expect(() => parseAndValidateBackup('{not json')).toThrow(/not valid JSON/i);
    expect(() => parseAndValidateBackup(JSON.stringify({ app: 'OTHER' }))).toThrow(
      /Not a valid ELO GO UPP backup/i
    );

    const badCardDue = JSON.stringify({
      app: 'ELO-GO-UPP',
      schemaVersion: 1,
      data: {
        games: [],
        moments: [],
        fsrsCards: [
          {
            id: 'fsrs-bad',
            originFen: '8/8/8/8/8/8/8/4K2k w - - 0 1',
            card: { due: 'not-a-date' },
          },
        ],
        skillProfile: [],
        structureDepth: [],
        novelties: [],
      },
    });
    expect(() => parseAndValidateBackup(badCardDue)).toThrow(/Invalid FSRS card due date/i);

    const missingFenMoment = JSON.stringify({
      app: 'ELO-GO-UPP',
      schemaVersion: 1,
      data: {
        games: [],
        moments: [{ id: 'm-bad' }],
        fsrsCards: [],
        skillProfile: [],
        structureDepth: [],
        novelties: [],
      },
    });
    expect(() => parseAndValidateBackup(missingFenMoment)).toThrow(/Invalid moment entry/i);
  });
});
