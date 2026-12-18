import { Chess, type Move } from 'chess.js';
import type { Key } from 'chessground/types';
import type { Color } from '../types';
import { applyUciMove, moveToUci } from './physics';
import { stockfish, winProbForColor, type AnalysisResult } from './stockfish';

export interface EngineAnalyzer {
  analyze: (
    fen: string,
    opts?: { depth?: number; multiPv?: number; movetime?: number }
  ) => Promise<AnalysisResult>;
}

export type StandardJudgeResult =
  | { outcome: 'illegal' }
  | { outcome: 'wrong'; moveSan: string }
  | {
      outcome: 'solved';
      move: Move;
      nextFen: string;
      lastMove: [Key, Key];
      inCheck: boolean;
      oppMove?: Move;
      oppLastMove?: [Key, Key];
      oppInCheck?: boolean;
    }
  | {
      outcome: 'continue';
      move: Move;
      nextFen: string;
      lastMove: [Key, Key];
      inCheck: boolean;
      oppMove: Move;
      oppLastMove: [Key, Key];
      oppInCheck: boolean;
      nextActivePv: string[];
      nextPvStep: number;
      nextPliesProved: number;
    };

export async function judgeStandardPuzzleMove(params: {
  fen: string;
  from: string;
  to: string;
  promotion?: string;
  sideToPlay: Color;
  activePv: string[];
  pvStep: number;
  pliesProved: number;
  targetUserPlies: number;
  analyzer?: EngineAnalyzer;
}): Promise<StandardJudgeResult> {
  const {
    fen,
    from,
    to,
    promotion,
    sideToPlay,
    activePv,
    pvStep,
    pliesProved,
    targetUserPlies,
    analyzer = stockfish,
  } = params;

  const chess = new Chess(fen);
  let mv: Move | null = null;
  try {
    mv = chess.move(promotion ? { from, to, promotion } : { from, to });
  } catch {
    mv = null;
  }
  if (!mv) return { outcome: 'illegal' };

  const uci = moveToUci(mv);
  const fenAfterUser = chess.fen();
  const expectedUci = activePv[pvStep];
  let accepted = uci === expectedUci;
  let deviatedBranch = false;

  if (!accepted && expectedUci) {
    const bestEval = await analyzer.analyze(fen, { depth: 9, multiPv: 1, movetime: 90 });
    const playedEval = await analyzer.analyze(fenAfterUser, { depth: 9, multiPv: 1, movetime: 90 });
    if (bestEval.lines[0] && playedEval.lines[0]) {
      const wBest = winProbForColor(bestEval.lines[0], sideToPlay, sideToPlay);
      const wPlayed = winProbForColor(playedEval.lines[0], chess.turn() as Color, sideToPlay);
      if (wBest - wPlayed <= 4.5) {
        accepted = true;
        deviatedBranch = true;
      }
    }
  }

  if (!accepted) {
    return { outcome: 'wrong', moveSan: mv.san };
  }

  const lastMove: [Key, Key] = [from as Key, to as Key];
  const inCheck = chess.inCheck();
  const nextProved = pliesProved + 1;

  if (
    chess.isCheckmate() ||
    nextProved >= targetUserPlies ||
    (!deviatedBranch && pvStep + 1 >= activePv.length)
  ) {
    return {
      outcome: 'solved',
      move: mv,
      nextFen: fenAfterUser,
      lastMove,
      inCheck,
    };
  }

  let oppUci = !deviatedBranch ? activePv[pvStep + 1] : '';
  let nextBranchPv: string[] | null = null;
  if (!oppUci) {
    const replyRes = await analyzer.analyze(fenAfterUser, { depth: 10, multiPv: 1, movetime: 110 });
    oppUci = replyRes.bestMove;
    nextBranchPv = (replyRes.lines[0]?.pv ?? []).slice(1);
  }

  const oppMv = oppUci ? applyUciMove(chess, oppUci) : null;
  if (oppUci && oppMv) {
    const oppLastMove: [Key, Key] = [oppUci.slice(0, 2) as Key, oppUci.slice(2, 4) as Key];
    const oppInCheck = chess.inCheck();
    if (chess.isGameOver() || (nextBranchPv !== null && nextBranchPv.length === 0)) {
      return {
        outcome: 'solved',
        move: mv,
        nextFen: chess.fen(),
        lastMove,
        inCheck,
        oppMove: oppMv,
        oppLastMove,
        oppInCheck,
      };
    }

    return {
      outcome: 'continue',
      move: mv,
      nextFen: chess.fen(),
      lastMove,
      inCheck,
      oppMove: oppMv,
      oppLastMove,
      oppInCheck,
      nextActivePv: nextBranchPv ?? activePv,
      nextPvStep: nextBranchPv !== null ? 0 : pvStep + 2,
      nextPliesProved: nextProved,
    };
  }

  return {
    outcome: 'solved',
    move: mv,
    nextFen: fenAfterUser,
    lastMove,
    inCheck,
  };
}

export type SteelmanJudgeResult =
  | { outcome: 'illegal' }
  | { outcome: 'wrong'; moveSan: string; dropPct: number }
  | {
      outcome: 'solved';
      move: Move;
      nextFen: string;
      lastMove: [Key, Key];
      inCheck: boolean;
      oppMove?: Move;
      oppLastMove?: [Key, Key];
      oppInCheck?: boolean;
    }
  | {
      outcome: 'continue';
      move: Move;
      nextFen: string;
      lastMove: [Key, Key];
      inCheck: boolean;
      oppMove: Move;
      oppLastMove: [Key, Key];
      oppInCheck: boolean;
      nextSteelmanPlies: number;
    };

export async function judgeSteelmanMove(params: {
  fen: string;
  from: string;
  to: string;
  promotion?: string;
  sideToPlay: Color;
  bestPvUci: string[];
  steelmanPliesDone: number;
  analyzer?: EngineAnalyzer;
}): Promise<SteelmanJudgeResult> {
  const {
    fen,
    from,
    to,
    promotion,
    sideToPlay,
    bestPvUci,
    steelmanPliesDone,
    analyzer = stockfish,
  } = params;

  const chess = new Chess(fen);
  let mv: Move | null = null;
  try {
    mv = chess.move(promotion ? { from, to, promotion } : { from, to });
  } catch {
    mv = null;
  }
  if (!mv) return { outcome: 'illegal' };

  const uci = moveToUci(mv);
  const fenAfterUser = chess.fen();

  const beforeRes = await analyzer.analyze(fen, { depth: 9, multiPv: 1, movetime: 90 });
  const afterRes = await analyzer.analyze(fenAfterUser, { depth: 9, multiPv: 1, movetime: 90 });
  const winBefore = beforeRes.lines[0]
    ? winProbForColor(beforeRes.lines[0], sideToPlay, sideToPlay)
    : 50;
  const winAfter = afterRes.lines[0]
    ? winProbForColor(afterRes.lines[0], chess.turn() as Color, sideToPlay)
    : 50;

  if (winBefore - winAfter > 13 && uci !== bestPvUci[steelmanPliesDone]) {
    return {
      outcome: 'wrong',
      moveSan: mv.san,
      dropPct: Math.round(winBefore - winAfter),
    };
  }

  const lastMove: [Key, Key] = [from as Key, to as Key];
  const inCheck = chess.inCheck();
  const nextPlies = steelmanPliesDone + 1;

  if (chess.isGameOver() || nextPlies >= 5) {
    return {
      outcome: 'solved',
      move: mv,
      nextFen: fenAfterUser,
      lastMove,
      inCheck,
    };
  }

  const replyUci = afterRes.bestMove;
  const replyMv = replyUci ? applyUciMove(chess, replyUci) : null;
  if (replyUci && replyMv) {
    return {
      outcome: 'continue',
      move: mv,
      nextFen: chess.fen(),
      lastMove,
      inCheck,
      oppMove: replyMv,
      oppLastMove: [replyUci.slice(0, 2) as Key, replyUci.slice(2, 4) as Key],
      oppInCheck: chess.inCheck(),
      nextSteelmanPlies: nextPlies + 1,
    };
  }

  return {
    outcome: 'solved',
    move: mv,
    nextFen: fenAfterUser,
    lastMove,
    inCheck,
  };
}

export type BaitJudgeResult =
  | { outcome: 'illegal' }
  | { outcome: 'wrong'; moveSan: string }
  | {
      outcome: 'solved';
      move: Move;
      nextFen: string;
      lastMove: [Key, Key];
      inCheck: boolean;
      oppMove?: Move;
      oppLastMove?: [Key, Key];
      oppInCheck?: boolean;
    }
  | {
      outcome: 'continue';
      move: Move;
      nextFen: string;
      lastMove: [Key, Key];
      inCheck: boolean;
      oppMove: Move;
      oppLastMove: [Key, Key];
      oppInCheck: boolean;
      nextExpectedPv: string[];
      nextStep: number;
    };

export async function judgeBaitRefutationMove(params: {
  fen: string;
  from: string;
  to: string;
  promotion?: string;
  expectedPv: string[];
  step: number;
  analyzer?: EngineAnalyzer;
}): Promise<BaitJudgeResult> {
  const { fen, from, to, promotion, expectedPv, step, analyzer = stockfish } = params;

  const chess = new Chess(fen);
  const sideToPlay = chess.turn() as Color;
  let mv: Move | null = null;
  try {
    mv = chess.move(promotion ? { from, to, promotion } : { from, to });
  } catch {
    mv = null;
  }
  if (!mv) return { outcome: 'illegal' };

  const uci = moveToUci(mv);
  const expected = expectedPv[step];
  let accepted = uci === expected;
  let deviated = false;

  if (!accepted) {
    try {
      const bestEval = await analyzer.analyze(fen, { depth: 9, multiPv: 1, movetime: 90 });
      const playedEval = await analyzer.analyze(chess.fen(), { depth: 9, multiPv: 1, movetime: 90 });
      if (bestEval.lines[0] && playedEval.lines[0]) {
        const wBest = winProbForColor(bestEval.lines[0], sideToPlay, sideToPlay);
        const wPlayed = winProbForColor(playedEval.lines[0], chess.turn() as Color, sideToPlay);
        if (wBest - wPlayed <= 4.5) {
          accepted = true;
          deviated = true;
        }
      }
    } catch {
      // If engine fails, fall back strictly to expected PV check
    }
  }

  if (!accepted) {
    return { outcome: 'wrong', moveSan: mv.san };
  }

  const lastMove: [Key, Key] = [from as Key, to as Key];
  const inCheck = chess.inCheck();

  if (step + 1 >= expectedPv.length || chess.isGameOver()) {
    return {
      outcome: 'solved',
      move: mv,
      nextFen: chess.fen(),
      lastMove,
      inCheck,
    };
  }

  if (deviated) {
    const replyRes = await analyzer.analyze(chess.fen(), { depth: 9, multiPv: 1, movetime: 90 });
    const oppUci = replyRes.bestMove;
    const oppMv = oppUci ? applyUciMove(chess, oppUci) : null;
    if (oppUci && oppMv) {
      const nextPv = (replyRes.lines[0]?.pv ?? []).slice(1);
      const oppLastMove: [Key, Key] = [oppUci.slice(0, 2) as Key, oppUci.slice(2, 4) as Key];
      const oppInCheck = chess.inCheck();
      if (chess.isGameOver() || nextPv.length === 0) {
        return {
          outcome: 'solved',
          move: mv,
          nextFen: chess.fen(),
          lastMove,
          inCheck,
          oppMove: oppMv,
          oppLastMove,
          oppInCheck,
        };
      }
      return {
        outcome: 'continue',
        move: mv,
        nextFen: chess.fen(),
        lastMove,
        inCheck,
        oppMove: oppMv,
        oppLastMove,
        oppInCheck,
        nextExpectedPv: nextPv,
        nextStep: 0,
      };
    }
    return {
      outcome: 'solved',
      move: mv,
      nextFen: chess.fen(),
      lastMove,
      inCheck,
    };
  }

  const oppUci = expectedPv[step + 1];
  const oppMv = oppUci ? applyUciMove(chess, oppUci) : null;
  if (oppUci && oppMv) {
    const oppLastMove: [Key, Key] = [oppUci.slice(0, 2) as Key, oppUci.slice(2, 4) as Key];
    const oppInCheck = chess.inCheck();
    if (step + 2 >= expectedPv.length || chess.isGameOver()) {
      return {
        outcome: 'solved',
        move: mv,
        nextFen: chess.fen(),
        lastMove,
        inCheck,
        oppMove: oppMv,
        oppLastMove,
        oppInCheck,
      };
    }
    return {
      outcome: 'continue',
      move: mv,
      nextFen: chess.fen(),
      lastMove,
      inCheck,
      oppMove: oppMv,
      oppLastMove,
      oppInCheck,
      nextExpectedPv: expectedPv,
      nextStep: step + 2,
    };
  }

  return {
    outcome: 'solved',
    move: mv,
    nextFen: chess.fen(),
    lastMove,
    inCheck,
  };
}
