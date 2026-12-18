import { describe, expect, it } from 'vitest';
import {
  buildReplayBranches,
  judgeBaitRefutationMove,
  judgeStandardPuzzleMove,
  judgeSteelmanMove,
  type EngineAnalyzer,
} from '../puzzleJudge';

function makeAnalyzer(
  fn: (fen: string) => { bestMove: string; winProbStm: number; pv?: string[] }
): EngineAnalyzer {
  return {
    analyze: async (fen: string) => {
      const out = fn(fen);
      return {
        bestMove: out.bestMove,
        lines: [
          {
            multipv: 1,
            depth: 10,
            scoreCp: 0,
            mate: null,
            pv: out.pv ?? (out.bestMove ? [out.bestMove] : []),
            winProbStm: out.winProbStm,
          },
        ],
      };
    },
  };
}

describe('puzzleJudge', () => {
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  it('accepts exact PV move and advances opponent reply on multi-move line', async () => {
    const res = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'e2',
      to: 'e4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5', 'g1f3'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 2,
      analyzer: makeAnalyzer(() => ({ bestMove: 'e2e4', winProbStm: 55 })),
    });

    expect(res.outcome).toBe('continue');
    if (res.outcome === 'continue') {
      expect(res.move.san).toBe('e4');
      expect(res.oppMove.san).toBe('e5');
      expect(res.nextPvStep).toBe(2);
      expect(res.nextPliesProved).toBe(1);
    }
  });

  it('accepts Stockfish-verified alternate move within 4.5% Win% and generates deviated reply', async () => {
    const afterD4 = 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1';
    const analyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', winProbStm: 55 };
      if (fen === afterD4) {
        // Black's winProbStm = 47 => White winProb = 53% (only 2% drop <= 4.5%)
        return { bestMove: 'd7d5', winProbStm: 47, pv: ['d7d5', 'c2c4', 'e7e6'] };
      }
      return { bestMove: '', winProbStm: 50 };
    });

    const res = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5', 'g1f3'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 2,
      analyzer,
    });

    expect(res.outcome).toBe('continue');
    if (res.outcome === 'continue') {
      expect(res.oppMove.san).toBe('d5');
      expect(res.nextActivePv).toEqual(['c2c4', 'e7e6']);
      expect(res.nextPvStep).toBe(0);
    }
  });

  it('rejects blunders (>4.5% drop) as wrong', async () => {
    const analyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', winProbStm: 55 };
      // Opponent winProbStm jumps to 65 => user winProb = 35% (20% drop)
      return { bestMove: 'e7e5', winProbStm: 65 };
    });

    const res = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'g2',
      to: 'g4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      analyzer,
    });

    expect(res).toMatchObject({
      outcome: 'wrong',
      moveSan: 'g4',
      move: expect.objectContaining({ from: 'g2', to: 'g4', san: 'g4' }),
    });
  });

  it('validates Steelman survival tolerance and rejects >13% drops', async () => {
    const analyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', winProbStm: 60 };
      return { bestMove: 'e7e5', winProbStm: 60 }; // user dropped 60 -> 40 = 20% > 13%
    });

    const wrong = await judgeSteelmanMove({
      fen: START_FEN,
      from: 'f2',
      to: 'f3',
      sideToPlay: 'w',
      bestPvUci: ['e2e4'],
      steelmanPliesDone: 0,
      analyzer,
    });
    expect(wrong).toMatchObject({
      outcome: 'wrong',
      moveSan: 'f3',
      dropPct: 20,
      move: expect.objectContaining({ from: 'f2', to: 'f3', san: 'f3' }),
    });
  });

  it('accepts engine-verified alternate Bait refutations', async () => {
    // Black to refute an unsound sacrifice; expected PV says c6e5, user plays another equally winning move
    const fen = 'r1bqk2r/ppp2ppp/2n2n2/2bpp3/2B1P3/2P2N2/PP1P1PPP/RNBQK2R b KQkq - 0 6';
    const analyzer = makeAnalyzer((f) => {
      if (f === fen) return { bestMove: 'c6e5', winProbStm: 78 };
      // White STM winProbStm = 23 => Black has 77% (1% diff <= 4.5%)
      return { bestMove: 'd2d4', winProbStm: 23, pv: ['d2d4'] };
    });

    const res = await judgeBaitRefutationMove({
      fen,
      from: 'd5',
      to: 'c4',
      expectedPv: ['c6e5'],
      step: 0,
      analyzer,
    });
    expect(res.outcome).toBe('solved');
  });

  it('honors custom toleranceWinPct on quiet moves and tracks Steelman PV deviation + userMovesSurvived', async () => {
    const afterD4 = 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1';
    const analyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', winProbStm: 55 };
      if (fen === afterD4) return { bestMove: 'd7d5', winProbStm: 51, pv: ['d7d5', 'c2c4'] }; // 6% drop
      return { bestMove: 'e7e5', winProbStm: 50 };
    });

    // Strict 4.5% rejects a 6% drop, quiet 7.5% accepts it
    const strictRes = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      toleranceWinPct: 4.5,
      analyzer,
    });
    expect(strictRes.outcome).toBe('wrong');

    const quietRes = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      toleranceWinPct: 7.5,
      analyzer,
    });
    expect(quietRes.outcome).toBe('solved');

    // Steelman: when onOriginalPv is false, even matching bestPvUci[steelmanPliesDone] doesn't bypass >13% blunder check
    const steelmanAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', winProbStm: 65 };
      return { bestMove: 'e7e5', winProbStm: 60 }; // 65 -> 40 = 25% drop > 13%
    });
    const deviatedBlunder = await judgeSteelmanMove({
      fen: START_FEN,
      from: 'f2',
      to: 'f3',
      sideToPlay: 'w',
      bestPvUci: ['f2f3'],
      steelmanPliesDone: 0,
      onOriginalPv: false,
      analyzer: steelmanAnalyzer,
    });
    expect(deviatedBlunder).toMatchObject({
      outcome: 'wrong',
      moveSan: 'f3',
      dropPct: 25,
      move: expect.objectContaining({ from: 'f2', to: 'f3', san: 'f3' }),
    });
  });

  it('builds replay branches for main line, deviated timeout, deviated solve, and Steelman continuation', async () => {
    // 0 moves played + failed -> Engine best at step 1
    expect(
      buildReplayBranches({
        bestPvUci: ['e2e4', 'e7e5', 'g1f3', 'b8c6'],
        playedLineUci: [],
        continuationPvUci: [],
        failed: true,
      })
    ).toEqual({
      hasDeviation: false,
      bestPvUci: ['e2e4', 'e7e5', 'g1f3', 'b8c6'],
      bestInitialStep: 1,
      yourPvUci: [],
      yourInitialStep: 0,
    });

    // Main line Move 1 played + opp reply, then timed out -> jumps right to missed ply 2
    expect(
      buildReplayBranches({
        bestPvUci: ['e2e4', 'e7e5', 'g1f3', 'b8c6'],
        playedLineUci: ['e2e4', 'e7e5'],
        continuationPvUci: ['g1f3', 'b8c6'],
        failed: true,
      })
    ).toEqual({
      hasDeviation: false,
      bestPvUci: ['e2e4', 'e7e5', 'g1f3', 'b8c6'],
      bestInitialStep: 2,
      yourPvUci: [],
      yourInitialStep: 0,
    });

    // Deviated onto d4 d5 then timed out before c4 -> hasDeviation=true, starts at step 2 with arrow to c4
    expect(
      buildReplayBranches({
        bestPvUci: ['e2e4', 'e7e5', 'g1f3'],
        playedLineUci: ['d2d4', 'd7d5'],
        continuationPvUci: ['c2c4', 'e7e6'],
        failed: true,
      })
    ).toEqual({
      hasDeviation: true,
      bestPvUci: ['e2e4', 'e7e5', 'g1f3'],
      bestInitialStep: 1,
      yourPvUci: ['d2d4', 'd7d5', 'c2c4', 'e7e6'],
      yourInitialStep: 2,
    });

    // Deviated and solved -> starts at end of yourPvUci
    expect(
      buildReplayBranches({
        bestPvUci: ['e2e4', 'e7e5'],
        playedLineUci: ['d2d4'],
        continuationPvUci: [],
        failed: false,
      })
    ).toEqual({
      hasDeviation: true,
      bestPvUci: ['e2e4', 'e7e5'],
      bestInitialStep: 2,
      yourPvUci: ['d2d4'],
      yourInitialStep: 1,
    });

    // judgeSteelmanMove surfaces nextContinuationPv on continue
    const steelAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', winProbStm: 55 };
      return { bestMove: 'd7d5', winProbStm: 45, pv: ['d7d5', 'c2c4', 'd5c4'] };
    });
    const cont = await judgeSteelmanMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      bestPvUci: ['e2e4', 'e7e5'],
      steelmanPliesDone: 0,
      analyzer: steelAnalyzer,
    });
    expect(cont.outcome).toBe('continue');
    if (cont.outcome === 'continue') {
      expect(cont.nextContinuationPv).toEqual(['c2c4', 'd5c4']);
    }
  });
});
