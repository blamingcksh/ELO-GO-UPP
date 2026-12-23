import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Chess } from 'chess.js';
import type {
  GameRecord,
  MomentRecord,
  SparringPositionRecord,
  StructureDepthRecord,
} from '../../types';
import type { AnalysisResult } from '../stockfish';

const mockMoments: MomentRecord[] = [];
const mockStructureMap = new Map<string, StructureDepthRecord>();
const mockSparringMap = new Map<string, SparringPositionRecord>();
const mockGameUpdates: Array<{ id: string; patch: Partial<GameRecord> }> = [];
const mockAnalyzeCalls: Array<{
  fen: string;
  opts?: { depth?: number; movetime?: number; multiPv?: number };
}> = [];

let analyzeImpl: (
  fen: string,
  opts?: { depth?: number; movetime?: number; multiPv?: number }
) => AnalysisResult =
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
          toArray: vi.fn(async () =>
            field === 'gameId' ? mockMoments.filter((m) => m.gameId === val) : []
          ),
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
    sparringPositions: {
      get: vi.fn(async (id: string) => mockSparringMap.get(id)),
      put: vi.fn(async (rec: SparringPositionRecord) => {
        mockSparringMap.set(rec.id, rec);
        return rec.id;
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

import { detectOpeningLeaks } from '../openingLeaks';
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
  mockSparringMap.clear();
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
    expect(rr!.fenBefore).toBe(fens[6]);
    expect(rr!.precomputedLines?.length).toBeGreaterThan(0);
    expect(mockGameUpdates).toHaveLength(1);
    expect(mockGameUpdates[0].id).toBe('test-game-1');
    expect(mockGameUpdates[0].patch).toEqual(
      expect.objectContaining({
        analyzed: true,
        analysisDepth: MINING_PRESETS.fast.refineDepth,
        analysisVersion: 2,
      })
    );
    expect(mockGameUpdates[0].patch.plyWinProbs).toHaveLength(fens.length);
    expect(mockGameUpdates[0].patch.openingReport).toBeDefined();
    expect(mockGameUpdates[0].patch.openingReport?.openingMovesEvaluated).toBe(5);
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
    expect(mp!.moveNumber).toBe(5); // White's 5. d3 is ply 8 -> moveNumber 5, not opponent's 4
    expect(sm).toBeDefined();
    expect(sm!.sideToPlay).toBe('w');
    expect(sm!.moveNumber).toBe(5);
    expect(sm!.userPlayedUci).toBe('');
    expect(sm!.steelmanReplyUci).toBe(steelmanAlt);

    // STEELMAN_DUEL must never pollute opening leaks as a user mistake
    const leaks = detectOpeningLeaks([buildGame()], [sm!], { color: 'w', minVisits: 1 });
    expect(leaks.every((l) => l.mistakeCount === 0)).toBe(true);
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
    const allowedMovetimes = new Set([
      MINING_PRESETS.deep.scanMovetime,
      MINING_PRESETS.deep.refineMovetime,
      MINING_PRESETS.deep.branchMovetime,
    ]);
    expect(mockAnalyzeCalls.every((c) => allowedMovetimes.has(c.opts?.movetime ?? -1))).toBe(true);
    expect(
      mockAnalyzeCalls.some((c) => c.opts?.movetime === MINING_PRESETS.deep.scanMovetime)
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

  it('replaces previous moments on re-scan without duplicating, preserves solved state, and honors AbortSignal', async () => {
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

    // Mark solved + tag failure mode, then re-scan
    mockMoments[0] = {
      ...mockMoments[0],
      solved: true,
      attempts: 2,
      failureMode: 'Tunnel Vision',
    };

    await mineGamesDeepAutopsy([{ ...game, analyzed: true }], undefined, 'fast');
    expect(mockMoments.length).toBe(firstCount);
    expect(mockMoments[0].solved).toBe(true);
    expect(mockMoments[0].attempts).toBe(2);
    expect(mockMoments[0].failureMode).toBe('Tunnel Vision');

    // Aborted signal cancels cleanly without marking game analyzed
    mockGameUpdates.length = 0;
    const ac = new AbortController();
    ac.abort();
    await expect(
      mineGamesDeepAutopsy([buildGame(scholarsPgn, 'w')], undefined, 'fast', ac.signal)
    ).rejects.toThrow(/cancelled/i);
    expect(mockGameUpdates).toHaveLength(0);
  });

  it('attaches [%clk] metrics and extracts up to 1 QUIET_IMPROVEMENT decoy on 16-ply games', async () => {
    const longPgn = `[TimeControl "600+0"]
1. e4 { [%clk 0:10:00] } 1... e5 { [%clk 0:10:00] } 2. Nf3 { [%clk 0:09:58] } 2... Nc6 { [%clk 0:09:55] } 3. Bc4 { [%clk 0:09:54] } 3... Bc5 { [%clk 0:09:50] } 4. O-O { [%clk 0:09:52] } 4... Nf6 { [%clk 0:09:45] } 5. d3 { [%clk 0:09:50] } 5... d6 { [%clk 0:09:40] } 6. c3 { [%clk 0:09:48] } 6... a6 { [%clk 0:09:30] } 7. Bb3 { [%clk 0:09:47] } 7... Ba7 { [%clk 0:09:20] } 8. h3 { [%clk 0:09:45] } 8... h6 { [%clk 0:09:10] } 1-0`;
    const fens = getFensForPgn(longPgn);

    analyzeImpl = (fen) => {
      const c = new Chess(fen);
      const quietMv = c.moves({ verbose: true }).find((m) => !m.captured && !m.promotion);
      const uci = quietMv ? `${quietMv.from}${quietMv.to}` : firstLegalUci(fen);
      // Blunder on ply 6 (4. O-O): win drops 60 -> 25
      if (fen === fens[6]) {
        return {
          bestMove: uci,
          lines: [{ multipv: 1, depth: 10, scoreCp: 80, mate: null, pv: [uci], winProbStm: 60 }],
        };
      }
      if (fen === fens[7]) {
        return {
          bestMove: uci,
          lines: [{ multipv: 1, depth: 10, scoreCp: 220, mate: null, pv: [uci], winProbStm: 75 }],
        };
      }
      return {
        bestMove: uci,
        lines: [{ multipv: 1, depth: 10, scoreCp: 0, mate: null, pv: [uci], winProbStm: 50 }],
      };
    };

    const moments = await mineGamesDeepAutopsy([buildGame(longPgn, 'w')], undefined, 'fast');
    const rr = moments.find((m) => m.lens === 'ROLE_REVERSAL');
    const quiet = moments.find((m) => m.lens === 'QUIET_IMPROVEMENT');

    expect(rr).toBeDefined();
    expect(rr!.timePressureTag).toBe('IMPULSE');
    expect(rr!.thinkSeconds).toBe(2);

    expect(quiet).toBeDefined();
    expect(quiet!.isQuietPosition).toBe(true);
    expect(quiet!.winDropPct).toBe(0);
    expect(quiet!.causalAnalysis?.hint1).toContain('No forced tactic');
    expect(quiet!.opponentLastMoveUci).toBeDefined();
  });

  it('does NOT emit bogus ROLE_REVERSAL when user merely misses an opponent gift (80% -> 50%)', async () => {
    const fens = getFensForPgn(TEST_PGN);
    // ply 7: Black gifts +30% (White 50 -> 80%). ply 8: White misses and returns to 50%.
    analyzeImpl = (fen) => {
      const legal = firstLegalUci(fen);
      if (fen === fens[8]) {
        const bestPunish = firstLegalUci(fen, 'd2d3');
        return {
          bestMove: bestPunish,
          lines: [{ multipv: 1, depth: 10, scoreCp: 240, mate: null, pv: [bestPunish], winProbStm: 80 }],
        };
      }
      return {
        bestMove: legal,
        lines: [{ multipv: 1, depth: 10, scoreCp: 0, mate: null, pv: [legal], winProbStm: 50 }],
      };
    };

    const moments = await mineGamesDeepAutopsy([buildGame()], undefined, 'fast');
    expect(moments.some((m) => m.lens === 'MISSED_PUNISHMENT')).toBe(true);
    expect(moments.some((m) => m.lens === 'ROLE_REVERSAL')).toBe(false);
  });

  it('supports custom [FEN "..."] setup PGNs without crashing', async () => {
    const fenPgn = `[FEN "r1bqk2r/pppp1ppp/2n2n2/2b1p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4"]
[SetUp "1"]

4. d3 d6 5. O-O O-O 6. c3 a6 7. Bb3 Ba7 1-0`;
    analyzeImpl = (fen) => {
      const legal = firstLegalUci(fen);
      return {
        bestMove: legal,
        lines: [{ multipv: 1, depth: 10, scoreCp: 20, mate: null, pv: [legal], winProbStm: 52 }],
      };
    };

    const moments = await mineGamesDeepAutopsy([buildGame(fenPgn, 'w')], undefined, 'fast');
    expect(moments.length).toBeGreaterThanOrEqual(1);
    expect(mockGameUpdates).toHaveLength(1);
    expect(mockGameUpdates[0].id).toBe('test-game-1');
    expect(mockGameUpdates[0].patch).toEqual(expect.objectContaining({ analyzed: true }));
  });

  it('extracts TIME_BLEED via surgical MultiPV=2 on OVERTHINK ply in time-trouble game', async () => {
    const pgn = `[TimeControl "600+0"]
[Termination "Time forfeit"]
1. e4 { [%clk 0:10:00] } 1... e5 { [%clk 0:10:00] }
2. Nf3 { [%clk 0:09:55] } 2... Nc6 { [%clk 0:09:55] }
3. Bc4 { [%clk 0:09:50] } 3... Bc5 { [%clk 0:09:50] }
4. O-O { [%clk 0:09:45] } 4... Nf6 { [%clk 0:09:45] }
5. d3 { [%clk 0:09:40] } 5... d6 { [%clk 0:09:40] }
6. c3 { [%clk 0:06:00] } 6... a6 { [%clk 0:09:30] }
7. Bb3 { [%clk 0:05:55] } 7... Ba7 { [%clk 0:09:20] } 0-1`;
    const fens = getFensForPgn(pgn);
    analyzeImpl = (fen, opts) => {
      const c = new Chess(fen);
      const legal = c.moves({ verbose: true }).map((m) => `${m.from}${m.to}`);
      if (opts?.multiPv === 2 && fen === fens[10]) {
        return {
          bestMove: legal[0],
          lines: [
            { multipv: 1, depth: 10, scoreCp: 20, mate: null, pv: [legal[0]], winProbStm: 52 },
            { multipv: 2, depth: 10, scoreCp: 10, mate: null, pv: [legal[1] ?? legal[0]], winProbStm: 50 },
          ],
        };
      }
      return {
        bestMove: legal[0],
        lines: [{ multipv: 1, depth: 10, scoreCp: 15, mate: null, pv: [legal[0]], winProbStm: 51 }],
      };
    };

    const g: GameRecord = { ...buildGame(pgn, 'w'), result: '0-1', termination: 'time_forfeit' };
    const moments = await mineGamesDeepAutopsy([g], undefined, 'fast');
    const tb = moments.find((m) => m.lens === 'TIME_BLEED');
    expect(tb).toBeDefined();
    expect(tb!.timePressureTag).toBe('OVERTHINK');
    expect(tb!.isQuietPosition).toBe(true);
    expect(mockAnalyzeCalls.filter((c) => c.opts?.multiPv === 2)).toHaveLength(1);
  });

  it('auto-extracts BLOWN_WIN sparring position when peak win prob >= 80% in non-won game', async () => {
    const pgn = `[TimeControl "600+5"]
1. e4 { [%clk 0:10:00] } 1... e5 { [%clk 0:10:00] }
2. Nf3 { [%clk 0:09:58] } 2... Nc6 { [%clk 0:09:58] }
3. Bc4 { [%clk 0:09:55] } 3... Bc5 { [%clk 0:09:55] }
4. O-O { [%clk 0:09:52] } 4... Nf6 { [%clk 0:09:52] }
5. d3 { [%clk 0:09:50] } 5... d6 { [%clk 0:09:50] }
6. c3 { [%clk 0:09:45] } 6... a6 { [%clk 0:09:45] }
7. Bb3 { [%clk 0:09:40] } 7... Ba7 { [%clk 0:09:40] }
8. h3 { [%clk 0:09:35] } 8... h6 { [%clk 0:09:35] } 0-1`;
    const fens = getFensForPgn(pgn);
    analyzeImpl = (fen) => {
      const legal = firstLegalUci(fen);
      if (fen === fens[12]) {
        return {
          bestMove: legal,
          lines: [{ multipv: 1, depth: 10, scoreCp: 320, mate: null, pv: [legal], winProbStm: 86 }],
        };
      }
      if (fen === fens[13]) {
        return {
          bestMove: legal,
          lines: [{ multipv: 1, depth: 10, scoreCp: 100, mate: null, pv: [legal], winProbStm: 65 }],
        };
      }
      if (fen === fens[14]) {
        return {
          bestMove: legal,
          lines: [{ multipv: 1, depth: 10, scoreCp: -100, mate: null, pv: [legal], winProbStm: 35 }],
        };
      }
      if (fen === fens[15]) {
        return {
          bestMove: legal,
          lines: [{ multipv: 1, depth: 10, scoreCp: 240, mate: null, pv: [legal], winProbStm: 82 }],
        };
      }
      return {
        bestMove: legal,
        lines: [{ multipv: 1, depth: 10, scoreCp: 0, mate: null, pv: [legal], winProbStm: 50 }],
      };
    };

    const g: GameRecord = { ...buildGame(pgn, 'w'), result: '0-1' };
    await mineGamesDeepAutopsy([g], undefined, 'fast');
    const blownWin = mockSparringMap.get(`spar-win-${g.id}`);
    expect(blownWin).toBeDefined();
    expect(blownWin!.kind).toBe('BLOWN_WIN');
    expect(blownWin!.goal).toBe('win');
    expect(blownWin!.startWinProb).toBe(86);
    expect(mockGameUpdates[0].patch.phaseBlunders?.opening).toBeGreaterThanOrEqual(1);
    expect(mockGameUpdates[0].patch.cascadeBlunders).toBeGreaterThanOrEqual(1);
  });
});
