import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import type { CorpusItem, GameRecord, MomentRecord, TacticalFingerprint } from '../../types';
import { normalizePositionFen } from '../openingLeaks';
import { extractUserGameGymPositions, resolveGymCandidatePool } from '../userGymPool';

const EMPTY_FP: TacticalFingerprint = {
  motifs: ['fork'],
  plyDepth: 3,
  moveRoleSeq: [],
  activePieces: [],
  geometryVectors: [],
  occupiedSquares: [],
};

const SAMPLE_PGN = `
[Event "Test"]
[White "Hero"]
[Black "Villain"]
[Result "1-0"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 4. c3 Nf6 5. d4 exd4 6. cxd4 Bb4+ 7. Bd2 Bxd2+ 8. Nbxd2 d5 9. exd5 Nxd5 10. Qb3 Nce7 11. O-O O-O 12. Rfe1 c6 13. Ne4 Rb8 14. Nc5 b6 15. Nd3 Be6 16. Nfe5 Qd6
`;

function makeGame(id: string, userColor: 'w' | 'b' = 'w'): GameRecord {
  return {
    id,
    source: 'pgn',
    pgn: SAMPLE_PGN,
    white: 'Hero',
    black: 'Villain',
    userColor,
    result: '1-0',
    playedAt: Date.now(),
    analyzed: true,
    structureHash: 'test-struct',
    summary: 'Test game',
  };
}

function getFenAtPly(pgn: string, targetPly: number): string {
  const full = new Chess();
  full.loadPgn(pgn);
  const hist = full.history({ verbose: true });
  const sim = new Chess();
  for (let i = 0; i < targetPly; i++) sim.move(hist[i]);
  return sim.fen();
}

describe('userGymPool', () => {
  it('extracts spoiler-free middlegame positions oriented to userColor and skips unsolved Review FENs', () => {
    const g1 = makeGame('g1', 'w');
    // Unsolved Review moment at ply 18 (White move 10) -> MUST be excluded from Gym
    const spoilerFen = getFenAtPly(SAMPLE_PGN, 18);
    // Solved Review moment at ply 16 (White move 9) -> MAY be included via solved moment source
    const solvedFen = getFenAtPly(SAMPLE_PGN, 16);

    const moments: MomentRecord[] = [
      {
        id: 'm-unsolved',
        gameId: 'g1',
        moveNumber: 10,
        fen: spoilerFen,
        lens: 'MISSED_PUNISHMENT',
        sideToPlay: 'w',
        userPlayedUci: 'd1b3',
        bestPvUci: ['d1b3', 'c6e7', 'e1e1'],
        winDropPct: 18,
        causalSummary: 'Missed tactic',
        diagnosticPrompt: '',
        diagnosticTargetSquares: [],
        solved: false,
        attempts: 0,
        due: Date.now(),
        depthLayer: 2,
        fingerprint: EMPTY_FP,
      },
      {
        id: 'm-solved',
        gameId: 'g1',
        moveNumber: 9,
        fen: solvedFen,
        lens: 'INITIATIVE_DROP',
        sideToPlay: 'w',
        userPlayedUci: 'e4d5',
        bestPvUci: ['e4d5', 'f6d5', 'd1b3'],
        winDropPct: 10,
        causalSummary: 'Solved tactic',
        diagnosticPrompt: '',
        diagnosticTargetSquares: [],
        solved: true,
        attempts: 1,
        due: Date.now(),
        depthLayer: 2,
        fingerprint: EMPTY_FP,
      },
    ];

    const pool = extractUserGameGymPositions([g1], moments);
    expect(pool.length).toBeGreaterThanOrEqual(4);

    // Zero unsolved Review spoilers
    const spoilerNorm = normalizePositionFen(spoilerFen);
    expect(pool.some((c) => normalizePositionFen(c.fen) === spoilerNorm)).toBe(false);

    // Solved moment included with bestPvUci
    expect(pool.some((c) => c.id === 'gym-moment-m-solved')).toBe(true);

    // Every sampled game position is White's turn with >= 4 moves and proper gameMeta
    for (const item of pool) {
      expect(new Chess(item.fen).turn()).toBe('w');
      expect(item.pvUci.length).toBeGreaterThanOrEqual(3);
      expect(item.gameMeta?.opponent).toBe('Villain');
      expect(item.gameMeta?.gameId).toBe('g1');
    }
  });

  it('deduplicates identical FENs across repeated games', () => {
    const g1 = makeGame('g1', 'b');
    const g2 = makeGame('g2', 'b');
    const singleCount = extractUserGameGymPositions([g1], []).length;
    const doubleCount = extractUserGameGymPositions([g1, g2], []).length;
    expect(doubleCount).toBe(singleCount);
    expect(singleCount).toBeGreaterThan(0);
  });

  it('resolves mix, my_games, and library pools cleanly', () => {
    const lib: CorpusItem[] = [
      {
        id: 'lib-1',
        fen: new Chess().fen(),
        pvUci: ['e2e4', 'e7e5', 'g1f3'],
        rating: 1200,
        motifs: ['fork'],
        title: 'Lib',
        fingerprint: EMPTY_FP,
        source: 'core',
      },
    ];
    const usr = extractUserGameGymPositions([makeGame('g1', 'w')], []);

    expect(
      resolveGymCandidatePool({ libraryPool: lib, userPool: usr, source: 'library', roundIdx: 0 })
    ).toEqual(lib);

    expect(
      resolveGymCandidatePool({ libraryPool: lib, userPool: usr, source: 'my_games', roundIdx: 1 })
    ).toEqual(usr);

    // mix: user game on round 0, 3; library on rounds 1, 2
    expect(
      resolveGymCandidatePool({ libraryPool: lib, userPool: usr, source: 'mix', roundIdx: 0 })
    ).toEqual(usr);
    expect(
      resolveGymCandidatePool({ libraryPool: lib, userPool: usr, source: 'mix', roundIdx: 1 })
    ).toEqual(lib);

    // Fallback cleanly to library when userPool is empty
    expect(
      resolveGymCandidatePool({ libraryPool: lib, userPool: [], source: 'my_games', roundIdx: 0 })
    ).toEqual(lib);
  });
});
