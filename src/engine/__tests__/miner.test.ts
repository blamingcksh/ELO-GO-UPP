import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import type { GameRecord, MomentRecord, StructureDepthRecord } from '../../types';
import type { AnalysisResult } from '../stockfish';

const mockMoments: MomentRecord[] = [];
const mockStructureMap = new Map<string, StructureDepthRecord>();
const mockGameUpdates: Array<{ id: string; patch: Partial<GameRecord> }> = [];
const mockAnalyzeCalls: Array<{ fen: string; opts?: { depth?: number; movetime?: number } }> = [];

let analyzeImpl: (fen: string, opts?: { depth?: number; movetime?: number }) => AnalysisResult =
  () => ({
    bestMove: '',
    lines: [{ multipv: 1, depth: 10, scoreCp: 0, mate: null, pv: [], winProbStm: 50 }],
  });

vi.mock('../../db/database', () => ({
  db: {
    structureDepth: {
      get: vi.fn(async (hash: string) => mockStructureMap.get(hash)),
      put: vi.fn(async (rec: StructureDepthRecord) => {
        mockStructureMap.set(rec.structureHash, rec);
        return rec.structureHash;
      }),
    },
    moments: {
      where: vi.fn((field: string) => ({
        equals: (val: string) => ({
          delete: vi.fn(async () => {
            if (field === 'gameId') {
              for (let i = mockMoments.length - 1; i >= 0; i--) {
                if (mockMoments[i].gameId === val) mockMoments.splice(i, 1);
              }
            }
            return 1;
          }),
        }),
      })),
      put: vi.fn(async (m: MomentRecord) => {
        mockMoments.push(m);
        return m.id;
      }),
    },
    games: {
      update: vi.fn(async (id: string, patch: Partial<GameRecord>) => {
        mockGameUpdates.push({ id, patch });
        return 1;
      }),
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
      analyze: vi.fn(async (fen: string, opts?: { depth?: number; movetime?: number }) => {
        mockAnalyzeCalls.push({ fen, opts });
        return analyzeImpl(fen, opts);
      }),
    },
  };
});

import { MINING_PRESETS, mineGamesDeepAutopsy } from '../miner';

// Short 10-ply game (5 full moves) where we know every ply's exact FEN
const TEST_PGN = `1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. O-O Nf6 5. d3 d6 1-0`;

function buildGame(pgn = TEST_PGN, userColor: 'w' | 'b' = 'w'): GameRecord {
  return {
    id: 'test-game-1',
    source: 'pgn',
    pgn,
    white: 'Hero',
    black: 'Villain',
    userColor,
    result: '1-0',
    playedAt: Date.now(),
    analyzed: false,
    structureHash: 'w:e4|b:e5',
    summary: 'Hero vs Villain',
  };
}

function getFensForPgn(pgn: string): string[] {
  const c = new Chess();
  c.loadPgn(pgn);
  const hist = c.history({ verbose: true });
  const sim = new Chess();
  const fens = [sim.fen()];
  for (const mv of hist) {
    sim.move(mv);
    fens.push(sim.fen());
  }
  return fens;
}

function firstLegalUci(fen: string, skip?: string): string {
  const c = new Chess(fen);
  const moves = c.moves({ verbose: true });
  const pick = moves.find((m) => `${m.from}${m.to}` !== skip) ?? moves[0];
  return pick ? `${pick.from}${pick.to}` : '';
}

beforeEach(() => {
  mockMoments.length = 0;
  mockStructureMap.clear();
  mockGameUpdates.length = 0;
  mockAnalyzeCalls.length = 0;
});

describe('miner: 4-lens autopsy extraction', () => {
  it('extracts ROLE_REVERSAL on user blunder (>=12% drop) and flips sideToPlay to opponent', async () => {
    const fens = getFensForPgn(TEST_PGN);
    // Start scanning at ply 6 (White's 4. O-O). Simulate White blundering on ply 6:
    // ply 6 (White to move): winProbStm = 60 -> White win = 60%
    // ply 7 (Black to move): winProbStm = 75 -> White win = 25% (drop = 35%!)
    analyzeImpl = (fen) => {
      const legal = firstLegalUci(fen);
      if (fen === fens[6]) {
        return {
          bestMove: legal,
          lines: [{ multipv: 1, depth: 10, scoreCp: 80, mate: null, pv: [legal], winProbStm: 60 }],
        };
      }
      if (fen === fens[7]) {
        return {
          bestMove: legal,
          lines: [{ multipv: 1, depth: 11, scoreCp: 220, mate: null, pv: [legal], winProbStm: 75 }],
        };
      }
      return {
        bestMove: legal,
        lines: [{ multipv: 1, depth: 10, scoreCp: 0, mate: null, pv: [legal], winProbStm: 50 }],
      };
    };

    const moments = await mineGamesDeepAutopsy([buildGame()], undefined, 'fast');
    const rr = moments.find((m) => m.lens === 'ROLE_REVERSAL');

    expect(rr).toBeDefined();
    expect(rr!.sideToPlay).toBe('b'); // Flipped so user punishes their own White blunder
    expect(rr!.winDropPct).toBe(35);
    expect(mockGameUpdates).toEqual([{ id: 'test-game-1', patch: { analyzed: true } }]);
  });

  it('extracts both MISSED_PUNISHMENT and decoupled STEELMAN_DUEL on opponent blunder', async () => {
    const fens = getFensForPgn(TEST_PGN);
    // ply 7 is Black's 4...Nf6 (g8f6). Simulate Black gifting +30% win prob to White,
    // and White missing it on ply 8 (5. d3)!
    // ply 7 (Black STM): winProbStm = 55 -> White win = 45%
    // ply 8 (White STM): winProbStm = 78 -> White win = 78% (oppGift = +33%!)
    // ply 9 (Black STM): winProbStm = 50 -> White win = 50% (White dropped 28%!)
    const steelmanAlt = firstLegalUci(fens[7], 'g8f6');

    analyzeImpl = (fen) => {
      const legal = firstLegalUci(fen);
      if (fen === fens[7]) {
        return {
          bestMove: steelmanAlt,
          lines: [{ multipv: 1, depth: 10, scoreCp: 40, mate: null, pv: [steelmanAlt], winProbStm: 55 }],
        };
      }
      if (fen === fens[8]) {
        const bestWhitePunish = firstLegalUci(fen, 'd2d3');
        return {
          bestMove: bestWhitePunish,
          lines: [
            {
              multipv: 1,
              depth: 11,
              scoreCp: 260,
              mate: null,
              pv: [bestWhitePunish],
              winProbStm: 78,
            },
          ],
        };
      }
      return {
        bestMove: legal,
        lines: [{ multipv: 1, depth: 10, scoreCp: 0, mate: null, pv: [legal], winProbStm: 50 }],
      };
    };

    const moments = await mineGamesDeepAutopsy([buildGame()], undefined, 'fast');
    const mp = moments.find((m) => m.lens === 'MISSED_PUNISHMENT');
    const sm = moments.find((m) => m.lens === 'STEELMAN_DUEL');

    expect(mp).toBeDefined();
    expect(mp!.sideToPlay).toBe('w');
    expect(sm).toBeDefined();
    expect(sm!.sideToPlay).toBe('w');
    expect(sm!.steelmanReplyUci).toBe(steelmanAlt);
  });

  it('extracts INITIATIVE_DROP when user is pressing (>=54%) and drops 7-11% win chance', async () => {
    const fens = getFensForPgn(TEST_PGN);
    // ply 6 (White STM): winProbStm = 62 -> White win = 62%
    // ply 7 (Black STM): winProbStm = 47 -> White win = 53% (drop = 9%, < 12% so INITIATIVE_DROP!)
    analyzeImpl = (fen) => {
      const legal = firstLegalUci(fen, 'e1g1');
      if (fen === fens[6]) {
        return {
          bestMove: legal,
          lines: [{ multipv: 1, depth: 10, scoreCp: 90, mate: null, pv: [legal], winProbStm: 62 }],
        };
      }
      if (fen === fens[7]) {
        return {
          bestMove: legal,
          lines: [{ multipv: 1, depth: 10, scoreCp: -20, mate: null, pv: [legal], winProbStm: 47 }],
        };
      }
      return {
        bestMove: legal,
        lines: [{ multipv: 1, depth: 10, scoreCp: 0, mate: null, pv: [legal], winProbStm: 50 }],
      };
    };

    const moments = await mineGamesDeepAutopsy([buildGame()], undefined, 'fast');
    const initDrop = moments.find((m) => m.lens === 'INITIATIVE_DROP');
    expect(initDrop).toBeDefined();
    expect(initDrop!.sideToPlay).toBe('w');
    expect(initDrop!.winDropPct).toBe(9);
  });

  it('guarantees a fallback moment in clean games and honors Deep vs Fast Stockfish presets', async () => {
    analyzeImpl = (fen) => {
      const legal = firstLegalUci(fen);
      return {
        bestMove: legal,
        lines: [{ multipv: 1, depth: 12, scoreCp: 10, mate: null, pv: [legal], winProbStm: 51 }],
      };
    };

    const moments = await mineGamesDeepAutopsy([buildGame()], undefined, 'deep');
    expect(moments.length).toBeGreaterThanOrEqual(1);
    expect(
      mockAnalyzeCalls.every((c) => c.opts?.movetime === MINING_PRESETS.deep.scanMovetime)
    ).toBe(true);
  });

  it('does not create contradictory MISSED_PUNISHMENT when refined best move equals what the user played', async () => {
    const fens = getFensForPgn(TEST_PGN);
    // ply 7: Black plays 4...Nf6 gifting +30% to White; ply 8: White plays 5. d3 (d2d3)
    // Even if refined search returns d2d3 as best move, MISSED_PUNISHMENT must not be emitted
    analyzeImpl = (fen, opts) => {
      const legal = firstLegalUci(fen);
      if (fen === fens[7]) {
        return {
          bestMove: firstLegalUci(fen, 'g8f6'),
          lines: [{ multipv: 1, depth: 10, scoreCp: 0, mate: null, pv: [firstLegalUci(fen, 'g8f6')], winProbStm: 55 }],
        };
      }
      if (fen === fens[8]) {
        const move = opts?.depth === MINING_PRESETS.fast.refineDepth ? 'd2d3' : firstLegalUci(fen, 'd2d3');
        return {
          bestMove: move,
          lines: [{ multipv: 1, depth: opts?.depth ?? 10, scoreCp: 260, mate: null, pv: [move], winProbStm: 78 }],
        };
      }
      return {
        bestMove: legal,
        lines: [{ multipv: 1, depth: 10, scoreCp: 0, mate: null, pv: [legal], winProbStm: 50 }],
      };
    };

    const moments = await mineGamesDeepAutopsy([buildGame()], undefined, 'fast');
    expect(moments.find((m) => m.lens === 'MISSED_PUNISHMENT')).toBeUndefined();
  });

  it('replaces previous moments on re-scan without duplicating and mines 6-7 ply games', async () => {
    const scholarsPgn = '1. e4 e5 2. Qh5 Nc6 3. Bc4 Nf6 4. Qxf7# 1-0';
    analyzeImpl = (fen) => {
      const legal = firstLegalUci(fen);
      return {
        bestMove: legal,
        lines: [{ multipv: 1, depth: 10, scoreCp: 20, mate: null, pv: legal ? [legal] : [], winProbStm: 52 }],
      };
    };

    const game = buildGame(scholarsPgn, 'w');
    await mineGamesDeepAutopsy([game], undefined, 'fast');
    const firstCount = mockMoments.length;
    expect(firstCount).toBeGreaterThanOrEqual(1);

    await mineGamesDeepAutopsy([{ ...game, analyzed: true }], undefined, 'fast');
    expect(mockMoments.length).toBe(firstCount);
  });
});
