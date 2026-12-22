import { describe, expect, it } from 'vitest';
import {
  buildReplayBranches,
  judgeBaitRefutationMove,
  judgeStandardPuzzleMove,
  judgeSteelmanMove,
  type EngineAnalyzer,
} from '../puzzleJudge';

function makeAnalyzer(
  fn: (fen: string) => {
    bestMove: string;
    winProbStm: number;
    scoreCp?: number;
    mate?: number | null;
    pv?: string[];
  }
): EngineAnalyzer {
  return {
    analyze: async (fen: string) => {
      const out = fn(fen);
      return {
        bestMove: out.bestMove,
        lines: [
          {
            multipv: 1,
            depth: 11,
            scoreCp: out.scoreCp ?? 0,
            mate: out.mate ?? null,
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

  it('rejects neutral moves in winning positions with one free nudge, never nudges blunders, and catches cumulative bleed and missed mates', async () => {
    const afterD4 = 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1';

    // 1. Neutral move (+220 cp -> +40 cp): 1 free nudge ('playable'), then strike ('wrong')
    const neutralAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', scoreCp: 220, winProbStm: 70 };
      return { bestMove: 'd7d5', scoreCp: -40, winProbStm: 46, pv: ['d7d5'] };
    });

    const nudgeRes = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      canNudge: true,
      analyzer: neutralAnalyzer,
    });
    expect(nudgeRes).toMatchObject({
      outcome: 'playable',
      moveSan: 'd4',
      reason: 'neutral',
    });

    const secondTry = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      canNudge: false,
      analyzer: neutralAnalyzer,
    });
    expect(secondTry).toMatchObject({
      outcome: 'wrong',
      moveSan: 'd4',
      reason: 'neutral',
    });

    // 2. Blunder (+220 cp -> -300 cp) NEVER gets a free nudge
    const blunderAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', scoreCp: 220, winProbStm: 70 };
      return { bestMove: 'd7d5', scoreCp: 300, winProbStm: 75, pv: ['d7d5'] };
    });
    const blunderRes = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'g2',
      to: 'g4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      canNudge: true,
      analyzer: blunderAnalyzer,
    });
    expect(blunderRes).toMatchObject({
      outcome: 'wrong',
      moveSan: 'g4',
      reason: 'blunder',
    });

    // 3. Cumulative bleed across 2 moves: move 1 loses 2%, move 2 loses 2% locally (within 2.5%),
    //    but total drop from baseline is 4% (> 3.0% whole-line cap) -> rejected
    const move2Fen = 'rnbqkbnr/ppp1pppp/8/3p4/3P4/8/PPP1PPPP/RNBQKBNR w KQkq - 0 2';
    const bleedAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', scoreCp: 205, winProbStm: 68 };
      if (fen === afterD4) return { bestMove: 'd7d5', scoreCp: -180, winProbStm: 34, pv: ['d7d5', 'c2c4'] };
      if (fen === move2Fen) return { bestMove: 'c2c4', scoreCp: 180, winProbStm: 66 };
      return { bestMove: 'e7e6', scoreCp: -150, winProbStm: 36, pv: ['e7e6'] };
    });
    const step1 = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5', 'g1f3'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 2,
      startFen: START_FEN,
      analyzer: bleedAnalyzer,
    });
    expect(step1.outcome).toBe('continue');
    if (step1.outcome === 'continue') {
      const step2 = await judgeStandardPuzzleMove({
        fen: step1.nextFen,
        from: 'a2',
        to: 'a3',
        sideToPlay: 'w',
        activePv: step1.nextActivePv,
        pvStep: step1.nextPvStep,
        pliesProved: step1.nextPliesProved,
        targetUserPlies: 2,
        startFen: START_FEN,
        baseline: step1.baseline,
        canNudge: false,
        analyzer: bleedAnalyzer,
      });
      expect(step2).toMatchObject({ outcome: 'wrong', moveSan: 'a3' });
    }

    // 4. Forced mate in 2 -> missing mate gives 'missed_mate'; finding another mate solves
    const mateMissedAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', scoreCp: 10000, mate: 2, winProbStm: 99.9 };
      return { bestMove: 'd7d5', scoreCp: -420, mate: null, winProbStm: 18, pv: ['d7d5'] };
    });
    const missedMateRes = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      canNudge: true,
      analyzer: mateMissedAnalyzer,
    });
    expect(missedMateRes).toMatchObject({
      outcome: 'playable',
      moveSan: 'd4',
      reason: 'missed_mate',
    });

    const mateFoundAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', scoreCp: 10000, mate: 2, winProbStm: 99.9 };
      return { bestMove: 'd7d5', scoreCp: -10000, mate: -2, winProbStm: 0.1, pv: ['d7d5'] };
    });
    const mateFoundRes = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      analyzer: mateFoundAnalyzer,
    });
    expect(mateFoundRes.outcome).toBe('solved');

    // 5. Quiet improvement mode remains fair for solid equal moves
    const quietAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', scoreCp: 35, winProbStm: 53 };
      return { bestMove: 'd7d5', scoreCp: -10, winProbStm: 51, pv: ['d7d5'] };
    });
    const quietRes = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      toleranceWinPct: 5.5,
      isQuiet: true,
      analyzer: quietAnalyzer,
    });
    expect(quietRes.outcome).toBe('solved');
  });

  it('grades alternate moves in 0ms from precomputedLines and precomputedBranches without calling Stockfish', async () => {
    let calls = 0;
    const spyAnalyzer: EngineAnalyzer = {
      analyze: async () => {
        calls++;
        throw new Error('Should not be called on precomputed hit');
      },
    };

    const res = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5', 'g1f3'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 2,
      startFen: START_FEN,
      precomputedLines: [
        { uci: 'e2e4', pv: ['e2e4', 'e7e5', 'g1f3'], scoreCp: 30, mate: null, winProbStm: 54, depth: 17 },
        { uci: 'd2d4', pv: ['d2d4', 'd7d5', 'c2c4', 'e7e6'], scoreCp: 22, mate: null, winProbStm: 53, depth: 17 },
      ],
      analyzer: spyAnalyzer,
    });

    expect(calls).toBe(0);
    expect(res.outcome).toBe('continue');
    if (res.outcome === 'continue') {
      expect(res.oppMove.san).toBe('d5');
      expect(res.nextActivePv).toEqual(['c2c4', 'e7e6']);
    }
  });

  it('returns engine_error instead of wrong when engine fails or returns empty lines', async () => {
    const failingAnalyzer: EngineAnalyzer = {
      analyze: async () => {
        throw new Error('Worker crashed');
      },
    };
    const emptyAnalyzer: EngineAnalyzer = {
      analyze: async () => ({ bestMove: '', lines: [] }),
    };

    const stdFail = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      analyzer: failingAnalyzer,
    });
    expect(stdFail.outcome).toBe('engine_error');

    const steelEmpty = await judgeSteelmanMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      bestPvUci: ['e2e4'],
      steelmanPliesDone: 0,
      analyzer: emptyAnalyzer,
    });
    expect(steelEmpty.outcome).toBe('engine_error');

    const baitEmpty = await judgeBaitRefutationMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      expectedPv: ['e2e4', 'e7e5'],
      step: 0,
      analyzer: emptyAnalyzer,
    });
    expect(baitEmpty.outcome).toBe('engine_error');
  });

  it('reuses playedEval in judgeBaitRefutationMove instead of making a duplicate 3rd call', async () => {
    const afterD4 = 'rnbqkbnr/pppppppp/8/8/3P4/8/PPP1PPPP/RNBQKBNR b KQkq - 0 1';
    const seenFens: string[] = [];
    const analyzer: EngineAnalyzer = {
      analyze: async (fen) => {
        seenFens.push(fen);
        if (fen === START_FEN) {
          return {
            bestMove: 'e2e4',
            lines: [{ multipv: 1, depth: 14, scoreCp: 40, mate: null, pv: ['e2e4', 'e7e5'], winProbStm: 55 }],
          };
        }
        return {
          bestMove: 'd7d5',
          lines: [{ multipv: 1, depth: 13, scoreCp: -30, mate: null, pv: ['d7d5', 'c2c4', 'e7e6'], winProbStm: 46 }],
        };
      },
    };

    const res = await judgeBaitRefutationMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      expectedPv: ['e2e4', 'e7e5', 'g1f3'],
      step: 0,
      analyzer,
    });

    expect(res.outcome).toBe('continue');
    expect(seenFens).toEqual([START_FEN, afterD4]);
  });

  it('accepts crushing moves despite minor WDL fluctuation and nudges softer defensive moves', async () => {
    const crushingAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', scoreCp: 720, winProbStm: 97 };
      return { bestMove: 'd7d5', scoreCp: -560, winProbStm: 7, pv: ['d7d5'] };
    });
    const crushRes = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      toleranceWinPct: 2.5,
      analyzer: crushingAnalyzer,
    });
    expect(crushRes.outcome).toBe('solved');

    const defenseAnalyzer = makeAnalyzer((fen) => {
      if (fen === START_FEN) return { bestMove: 'e2e4', scoreCp: -100, winProbStm: 40 };
      return { bestMove: 'd7d5', scoreCp: 190, winProbStm: 65, pv: ['d7d5'] };
    });
    const defRes = await judgeStandardPuzzleMove({
      fen: START_FEN,
      from: 'd2',
      to: 'd4',
      sideToPlay: 'w',
      activePv: ['e2e4', 'e7e5'],
      pvStep: 0,
      pliesProved: 0,
      targetUserPlies: 1,
      canNudge: true,
      analyzer: defenseAnalyzer,
    });
    expect(defRes.outcome).toBe('playable');
  });
});
