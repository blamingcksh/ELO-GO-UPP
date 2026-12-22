import { Chess, type Move } from 'chess.js';
import type { Key } from 'chessground/types';
import type { Color, PrecomputedBranchMap, PrecomputedLine } from '../types';
import { applyUciMove, moveToUci } from './physics';
import {
  fromPrecomputedLines,
  getCachedAnalysis,
  normalizeEngineFen,
} from './positionCache';
import {
  scoreCpForColor,
  stockfish,
  winProbForColor,
  type AnalysisResult,
  type EngineLine,
} from './stockfish';

export interface PuzzleEvalBaseline {
  winProb: number;
  scoreCp: number;
  forcedMate: number | null;
}

export type RejectReason = 'blunder' | 'missed_mate' | 'neutral' | 'softer_win';

export function formatNudgeFeedback(
  moveLabel: string,
  reason: Exclude<RejectReason, 'blunder'>
): string {
  if (reason === 'missed_mate') {
    return `${moveLabel} keeps an edge, but you missed a forced checkmate — try again (free nudge)`;
  }
  if (reason === 'neutral') {
    return `${moveLabel} is safe/neutral, not winning — find the sharper move (free nudge)`;
  }
  return `${moveLabel} is playable, but there's a stronger move — try again (free nudge)`;
}

export function formatRejectReasonDetail(reason?: RejectReason): string | undefined {
  if (reason === 'missed_mate') return 'Misses a forced checkmate.';
  if (reason === 'neutral') return 'Lets them back to equal — find the winning move.';
  if (reason === 'softer_win') return 'Gives up too much of your advantage — find the sharper move.';
  return undefined;
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}

function extractEvalMetrics(
  line: EngineLine,
  fenTurn: Color,
  sideToPlay: Color
): PuzzleEvalBaseline {
  const winProb = winProbForColor(line, fenTurn, sideToPlay);
  const forcedMate =
    line.mate !== null ? (fenTurn === sideToPlay ? line.mate : -line.mate) : null;

  let scoreCp = scoreCpForColor(line, fenTurn, sideToPlay);
  if (line.mate === null && line.scoreCp === 0 && Math.abs(line.winProbStm - 50) > 2) {
    const clampedWin = Math.max(0.5, Math.min(99.5, winProb));
    scoreCp = Math.round(-Math.log(100 / clampedWin - 1) / 0.00368208);
  }

  return { winProb, scoreCp, forcedMate };
}

function lookupKnownLines(params: {
  fen: string;
  startFen?: string;
  precomputedLines?: PrecomputedLine[];
  precomputedBranches?: PrecomputedBranchMap;
  useGlobalCache: boolean;
  minCacheDepth?: number;
  minCacheMultiPv?: number;
}): EngineLine[] | null {
  const {
    fen,
    startFen,
    precomputedLines,
    precomputedBranches,
    useGlobalCache,
    minCacheDepth = 14,
    minCacheMultiPv = 3,
  } = params;
  const normFen = normalizeEngineFen(fen);

  if (
    precomputedLines &&
    precomputedLines.length > 0 &&
    (!startFen || normalizeEngineFen(startFen) === normFen)
  ) {
    return fromPrecomputedLines(precomputedLines);
  }

  if (precomputedBranches) {
    const br = precomputedBranches[normFen];
    if (br && br.lines.length > 0) {
      return fromPrecomputedLines(br.lines);
    }
  }

  if (useGlobalCache) {
    const cached = getCachedAnalysis(fen, {
      minDepth: minCacheDepth,
      minMultiPv: minCacheMultiPv,
    });
    if (cached && cached.lines.length > 0) {
      return cached.lines;
    }
  }

  return null;
}

export interface EngineAnalyzer {
  analyze: (
    fen: string,
    opts?: { depth?: number; multiPv?: number; movetime?: number; signal?: AbortSignal }
  ) => Promise<AnalysisResult>;
}

export type StandardJudgeResult =
  | { outcome: 'illegal' }
  | { outcome: 'engine_error'; message: string }
  | {
      outcome: 'wrong';
      moveSan: string;
      move: Move;
      reason?: RejectReason;
      baseline?: PuzzleEvalBaseline;
    }
  | {
      outcome: 'playable';
      moveSan: string;
      move: Move;
      reason: Exclude<RejectReason, 'blunder'>;
      baseline?: PuzzleEvalBaseline;
    }
  | {
      outcome: 'solved';
      move: Move;
      nextFen: string;
      lastMove: [Key, Key];
      inCheck: boolean;
      oppMove?: Move;
      oppLastMove?: [Key, Key];
      oppInCheck?: boolean;
      baseline?: PuzzleEvalBaseline;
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
      baseline?: PuzzleEvalBaseline;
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
  toleranceWinPct?: number;
  startFen?: string;
  baseline?: PuzzleEvalBaseline;
  isQuiet?: boolean;
  canNudge?: boolean;
  precomputedLines?: PrecomputedLine[];
  precomputedBranches?: PrecomputedBranchMap;
  signal?: AbortSignal;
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
    toleranceWinPct = 2.5,
    startFen,
    baseline,
    isQuiet = false,
    canNudge = false,
    precomputedLines,
    precomputedBranches,
    signal,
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
  let resolvedBaseline: PuzzleEvalBaseline | undefined = baseline;
  let cachedPlayedEval: AnalysisResult | null = null;
  let precomputedOppUci: string | undefined;
  let precomputedNextPv: string[] | null = null;
  let rejectReason: RejectReason | undefined = undefined;

  if (!accepted && expectedUci) {
    if (chess.isCheckmate()) {
      accepted = true;
      deviatedBranch = true;
    } else {
      const useGlobalCache = analyzer === stockfish;
      const knownLines = lookupKnownLines({
        fen,
        startFen,
        precomputedLines,
        precomputedBranches,
        useGlobalCache,
        minCacheDepth: 14,
        minCacheMultiPv: 3,
      });

      const matchedLine = knownLines?.find((l) => l.pv[0] === uci);
      let bestMetrics: PuzzleEvalBaseline | null = null;
      let playedMetrics: PuzzleEvalBaseline | null = null;

      if (knownLines && knownLines[0] && matchedLine) {
        // 0ms Instant Precomputed / Cache Fast Path — exact same search depth for both lines!
        bestMetrics = extractEvalMetrics(knownLines[0], sideToPlay, sideToPlay);
        playedMetrics = extractEvalMetrics(matchedLine, sideToPlay, sideToPlay);
        if (!resolvedBaseline && (pliesProved === 0 || !startFen || normalizeEngineFen(startFen) === normalizeEngineFen(fen))) {
          resolvedBaseline = bestMetrics;
        }
        precomputedOppUci = matchedLine.pv[1];
        precomputedNextPv = matchedLine.pv.slice(2);
      } else {
        // Matched-Horizon Fallback Path
        try {
          let bestLine = knownLines?.[0] && knownLines[0].depth >= 14 ? knownLines[0] : undefined;
          if (!bestLine) {
            const bestEval = await analyzer.analyze(fen, {
              depth: 15,
              multiPv: 1,
              movetime: 2500,
              signal,
            });
            bestLine = bestEval.lines[0];
          }

          if (!bestLine) {
            return { outcome: 'engine_error', message: 'Engine busy — try again' };
          }

          const bestDepth = bestLine.depth >= 8 ? bestLine.depth : 15;
          const playedEval = await analyzer.analyze(fenAfterUser, {
            depth: Math.max(12, bestDepth - 1),
            multiPv: 1,
            movetime: 2500,
            signal,
          });
          cachedPlayedEval = playedEval;

          if (!playedEval.lines[0]) {
            return { outcome: 'engine_error', message: 'Engine busy — try again' };
          }

          bestMetrics = extractEvalMetrics(bestLine, sideToPlay, sideToPlay);
          playedMetrics = extractEvalMetrics(
            playedEval.lines[0],
            chess.turn() as Color,
            sideToPlay
          );

          if (!resolvedBaseline) {
            if (pliesProved === 0 || !startFen || normalizeEngineFen(startFen) === normalizeEngineFen(fen)) {
              resolvedBaseline = bestMetrics;
            } else {
              const startKnown = lookupKnownLines({
                fen: startFen,
                startFen,
                precomputedLines,
                precomputedBranches,
                useGlobalCache,
                minCacheDepth: 14,
                minCacheMultiPv: 1,
              });
              if (startKnown?.[0]) {
                const startTurn = new Chess(startFen).turn() as Color;
                resolvedBaseline = extractEvalMetrics(startKnown[0], startTurn, sideToPlay);
              } else {
                const startEval = await analyzer.analyze(startFen, {
                  depth: bestDepth,
                  multiPv: 1,
                  movetime: 2000,
                  signal,
                });
                if (startEval.lines[0]) {
                  const startTurn = new Chess(startFen).turn() as Color;
                  resolvedBaseline = extractEvalMetrics(startEval.lines[0], startTurn, sideToPlay);
                }
              }
            }
          }
        } catch (err) {
          if (isAbortError(err)) throw err;
          return { outcome: 'engine_error', message: 'Engine busy — try again' };
        }
      }

      if (bestMetrics && playedMetrics) {
        if (isQuiet) {
          const winDrop = bestMetrics.winProb - playedMetrics.winProb;
          const cpLoss = bestMetrics.scoreCp - playedMetrics.scoreCp;
          if (winDrop <= toleranceWinPct && cpLoss <= 120) {
            accepted = true;
            deviatedBranch = true;
          } else {
            rejectReason =
              playedMetrics.forcedMate !== null && playedMetrics.forcedMate < 0
                ? 'blunder'
                : playedMetrics.winProb >= 46 && playedMetrics.scoreCp >= -45
                  ? 'softer_win'
                  : 'blunder';
          }
        } else {
          const refWin = Math.max(
            bestMetrics.winProb,
            resolvedBaseline?.winProb ?? bestMetrics.winProb
          );
          const refCp = Math.max(
            bestMetrics.scoreCp,
            resolvedBaseline?.scoreCp ?? bestMetrics.scoreCp
          );
          const bestShortMate =
            bestMetrics.forcedMate !== null &&
            bestMetrics.forcedMate > 0 &&
            (bestMetrics.forcedMate <= 3 || (bestMetrics.forcedMate <= 4 && playedMetrics.scoreCp < 700));
          const baseShortMate =
            resolvedBaseline?.forcedMate !== null &&
            resolvedBaseline?.forcedMate !== undefined &&
            resolvedBaseline.forcedMate > 0 &&
            (resolvedBaseline.forcedMate <= 3 ||
              (resolvedBaseline.forcedMate <= 4 && playedMetrics.scoreCp < 700));
          const hasShortMate = bestShortMate || baseShortMate;
          const playedHasMate =
            playedMetrics.forcedMate !== null && playedMetrics.forcedMate > 0;
          const missedMate = hasShortMate && !playedHasMate;

          const winDropMove = bestMetrics.winProb - playedMetrics.winProb;
          const winDropTotal = resolvedBaseline
            ? resolvedBaseline.winProb - playedMetrics.winProb
            : winDropMove;
          const maxTotalWinDrop = Math.max(toleranceWinPct + 0.5, 3.0);

          const crushingMove =
            !missedMate && bestMetrics.scoreCp >= 650 && playedMetrics.scoreCp >= 500;
          const crushingTotal =
            !missedMate &&
            (resolvedBaseline?.scoreCp ?? bestMetrics.scoreCp) >= 650 &&
            playedMetrics.scoreCp >= 500;

          const winOkMove = crushingMove || winDropMove <= toleranceWinPct;
          const winOkTotal = crushingTotal || winDropTotal <= maxTotalWinDrop;
          const cpOkMove = crushingMove || bestMetrics.scoreCp - playedMetrics.scoreCp <= 90;
          const cpOkTotal =
            !resolvedBaseline ||
            crushingTotal ||
            resolvedBaseline.scoreCp - playedMetrics.scoreCp <= 110;

          const startedWinning = refCp >= 150 || refWin >= 65;
          const staysWinning =
            !startedWinning || (playedMetrics.scoreCp >= 120 && playedMetrics.winProb >= 62);

          if (
            !missedMate &&
            winOkMove &&
            winOkTotal &&
            cpOkMove &&
            cpOkTotal &&
            staysWinning
          ) {
            accepted = true;
            deviatedBranch = true;
          } else if (playedMetrics.forcedMate !== null && playedMetrics.forcedMate < 0) {
            rejectReason = 'blunder';
          } else if (missedMate) {
            rejectReason = 'missed_mate';
          } else if (bestMetrics.winProb < 50 || bestMetrics.scoreCp < 0) {
            // In defensive/equal positions, only call it a blunder when it drops substantially
            rejectReason =
              winDropMove > toleranceWinPct + 6 ||
              bestMetrics.scoreCp - playedMetrics.scoreCp > 150
                ? 'blunder'
                : 'softer_win';
          } else if (playedMetrics.winProb < 46 || playedMetrics.scoreCp < -45) {
            rejectReason = 'blunder';
          } else if (startedWinning && !staysWinning) {
            rejectReason = 'neutral';
          } else {
            rejectReason = 'softer_win';
          }
        }
      }
    }
  }

  if (!accepted) {
    if (canNudge && rejectReason && rejectReason !== 'blunder') {
      return {
        outcome: 'playable',
        moveSan: mv.san,
        move: mv,
        reason: rejectReason,
        baseline: resolvedBaseline,
      };
    }
    return {
      outcome: 'wrong',
      moveSan: mv.san,
      move: mv,
      ...(rejectReason ? { reason: rejectReason } : {}),
      ...(resolvedBaseline ? { baseline: resolvedBaseline } : {}),
    };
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
      ...(resolvedBaseline ? { baseline: resolvedBaseline } : {}),
    };
  }

  let oppUci = !deviatedBranch ? activePv[pvStep + 1] : (precomputedOppUci ?? '');
  let nextBranchPv: string[] | null = deviatedBranch ? precomputedNextPv : null;
  if (!oppUci) {
    try {
      const replyRes =
        deviatedBranch && cachedPlayedEval?.bestMove
          ? cachedPlayedEval
          : await analyzer.analyze(fenAfterUser, {
              depth: 14,
              multiPv: 1,
              movetime: 1800,
              signal,
            });
      oppUci = replyRes.bestMove;
      nextBranchPv = (replyRes.lines[0]?.pv ?? []).slice(1);
    } catch (err) {
      if (isAbortError(err)) throw err;
      return {
        outcome: 'solved',
        move: mv,
        nextFen: fenAfterUser,
        lastMove,
        inCheck,
        ...(resolvedBaseline ? { baseline: resolvedBaseline } : {}),
      };
    }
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
        ...(resolvedBaseline ? { baseline: resolvedBaseline } : {}),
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
      ...(resolvedBaseline ? { baseline: resolvedBaseline } : {}),
    };
  }

  return {
    outcome: 'solved',
    move: mv,
    nextFen: fenAfterUser,
    lastMove,
    inCheck,
    ...(resolvedBaseline ? { baseline: resolvedBaseline } : {}),
  };
}

export type SteelmanJudgeResult =
  | { outcome: 'illegal' }
  | { outcome: 'engine_error'; message: string }
  | { outcome: 'wrong'; moveSan: string; move: Move; dropPct: number }
  | {
      outcome: 'solved';
      move: Move;
      nextFen: string;
      lastMove: [Key, Key];
      inCheck: boolean;
      oppMove?: Move;
      oppLastMove?: [Key, Key];
      oppInCheck?: boolean;
      nextOnOriginalPv: boolean;
      userMovesSurvived: number;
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
      nextOnOriginalPv: boolean;
      userMovesSurvived: number;
      nextContinuationPv: string[];
    };

export async function judgeSteelmanMove(params: {
  fen: string;
  from: string;
  to: string;
  promotion?: string;
  sideToPlay: Color;
  bestPvUci: string[];
  steelmanPliesDone: number;
  onOriginalPv?: boolean;
  startFen?: string;
  precomputedLines?: PrecomputedLine[];
  precomputedBranches?: PrecomputedBranchMap;
  signal?: AbortSignal;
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
    onOriginalPv = true,
    startFen,
    precomputedLines,
    precomputedBranches,
    signal,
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
  const useGlobalCache = analyzer === stockfish;

  const knownLines = lookupKnownLines({
    fen,
    startFen,
    precomputedLines,
    precomputedBranches,
    useGlobalCache,
    minCacheDepth: 13,
    minCacheMultiPv: 3,
  });
  const matchedLine = knownLines?.find((l) => l.pv[0] === uci);

  let winBefore: number;
  let winAfter: number;
  let replyUci = '';
  let nextContinuationPv: string[] = [];

  if (knownLines?.[0] && matchedLine) {
    // 0ms Instant Precomputed Path
    winBefore = winProbForColor(knownLines[0], sideToPlay, sideToPlay);
    winAfter = winProbForColor(matchedLine, sideToPlay, sideToPlay);
    replyUci = matchedLine.pv[1] ?? '';
    nextContinuationPv = matchedLine.pv.slice(2);
  } else {
    try {
      let beforeLine = knownLines?.[0] && knownLines[0].depth >= 13 ? knownLines[0] : undefined;
      if (!beforeLine) {
        const beforeRes = await analyzer.analyze(fen, {
          depth: 14,
          multiPv: 1,
          movetime: 1800,
          signal,
        });
        beforeLine = beforeRes.lines[0];
      }
      if (!beforeLine) {
        return { outcome: 'engine_error', message: 'Engine busy — try again' };
      }

      const afterRes = await analyzer.analyze(fenAfterUser, {
        depth: Math.max(12, beforeLine.depth - 1),
        multiPv: 1,
        movetime: 1800,
        signal,
      });
      if (!afterRes.lines[0]) {
        return { outcome: 'engine_error', message: 'Engine busy — try again' };
      }

      winBefore = winProbForColor(beforeLine, sideToPlay, sideToPlay);
      winAfter = winProbForColor(afterRes.lines[0], chess.turn() as Color, sideToPlay);
      replyUci = afterRes.bestMove;
      nextContinuationPv = (afterRes.lines[0].pv ?? []).slice(1);
    } catch (err) {
      if (isAbortError(err)) throw err;
      return { outcome: 'engine_error', message: 'Engine busy — try again' };
    }
  }

  const matchedOriginalPv = onOriginalPv && uci === bestPvUci[steelmanPliesDone];

  if (winBefore - winAfter > 13 && !matchedOriginalPv) {
    return {
      outcome: 'wrong',
      moveSan: mv.san,
      move: mv,
      dropPct: Math.round(winBefore - winAfter),
    };
  }

  const lastMove: [Key, Key] = [from as Key, to as Key];
  const inCheck = chess.inCheck();
  const nextPlies = steelmanPliesDone + 1;
  const userMovesSurvived = Math.floor(steelmanPliesDone / 2) + 1;

  if (chess.isGameOver() || nextPlies >= 5) {
    return {
      outcome: 'solved',
      move: mv,
      nextFen: fenAfterUser,
      lastMove,
      inCheck,
      nextOnOriginalPv: matchedOriginalPv,
      userMovesSurvived,
    };
  }

  if (!replyUci) {
    try {
      const replyRes = await analyzer.analyze(fenAfterUser, {
        depth: 14,
        multiPv: 1,
        movetime: 1500,
        signal,
      });
      replyUci = replyRes.bestMove;
      nextContinuationPv = (replyRes.lines[0]?.pv ?? []).slice(1);
    } catch (err) {
      if (isAbortError(err)) throw err;
      replyUci = '';
    }
  }

  const replyMv = replyUci ? applyUciMove(chess, replyUci) : null;
  if (replyUci && replyMv) {
    const nextOnOriginalPv = matchedOriginalPv && replyUci === bestPvUci[steelmanPliesDone + 1];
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
      nextOnOriginalPv,
      userMovesSurvived,
      nextContinuationPv,
    };
  }

  return {
    outcome: 'solved',
    move: mv,
    nextFen: fenAfterUser,
    lastMove,
    inCheck,
    nextOnOriginalPv: matchedOriginalPv,
    userMovesSurvived,
  };
}

export type BaitJudgeResult =
  | { outcome: 'illegal' }
  | { outcome: 'engine_error'; message: string }
  | { outcome: 'wrong'; moveSan: string; move: Move }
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
  signal?: AbortSignal;
  analyzer?: EngineAnalyzer;
}): Promise<BaitJudgeResult> {
  const { fen, from, to, promotion, expectedPv, step, signal, analyzer = stockfish } = params;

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
  const fenAfterUser = chess.fen();
  const expected = expectedPv[step];
  let accepted = uci === expected;
  let deviated = false;
  let savedPlayedEval: AnalysisResult | null = null;
  let precomputedOppUci: string | undefined;
  let precomputedNextPv: string[] | null = null;

  if (!accepted) {
    const useGlobalCache = analyzer === stockfish;
    const knownLines = lookupKnownLines({
      fen,
      useGlobalCache,
      minCacheDepth: 13,
      minCacheMultiPv: 3,
    });
    const matchedLine = knownLines?.find((l) => l.pv[0] === uci);

    if (knownLines?.[0] && matchedLine) {
      const wBest = winProbForColor(knownLines[0], sideToPlay, sideToPlay);
      const wPlayed = winProbForColor(matchedLine, sideToPlay, sideToPlay);
      if (wBest - wPlayed <= 4.5) {
        accepted = true;
        deviated = true;
        precomputedOppUci = matchedLine.pv[1];
        precomputedNextPv = matchedLine.pv.slice(2);
      }
    } else {
      try {
        let bestLine = knownLines?.[0] && knownLines[0].depth >= 13 ? knownLines[0] : undefined;
        if (!bestLine) {
          const bestEval = await analyzer.analyze(fen, {
            depth: 14,
            multiPv: 1,
            movetime: 1800,
            signal,
          });
          bestLine = bestEval.lines[0];
        }
        if (!bestLine) {
          return { outcome: 'engine_error', message: 'Engine busy — try again' };
        }

        const playedEval = await analyzer.analyze(fenAfterUser, {
          depth: Math.max(12, bestLine.depth - 1),
          multiPv: 1,
          movetime: 1800,
          signal,
        });
        savedPlayedEval = playedEval;

        if (!playedEval.lines[0]) {
          return { outcome: 'engine_error', message: 'Engine busy — try again' };
        }

        const wBest = winProbForColor(bestLine, sideToPlay, sideToPlay);
        const wPlayed = winProbForColor(playedEval.lines[0], chess.turn() as Color, sideToPlay);
        if (wBest - wPlayed <= 4.5) {
          accepted = true;
          deviated = true;
        }
      } catch (err) {
        if (isAbortError(err)) throw err;
        return { outcome: 'engine_error', message: 'Engine busy — try again' };
      }
    }
  }

  if (!accepted) {
    return { outcome: 'wrong', moveSan: mv.san, move: mv };
  }

  const lastMove: [Key, Key] = [from as Key, to as Key];
  const inCheck = chess.inCheck();

  if (step + 1 >= expectedPv.length || chess.isGameOver()) {
    return {
      outcome: 'solved',
      move: mv,
      nextFen: fenAfterUser,
      lastMove,
      inCheck,
    };
  }

  if (deviated) {
    // Reuse precomputed PV or savedPlayedEval — never run a duplicate 3rd search on fenAfterUser!
    let oppUci = precomputedOppUci ?? savedPlayedEval?.bestMove ?? '';
    let nextPv = precomputedNextPv ?? (savedPlayedEval?.lines[0]?.pv ?? []).slice(1);
    if (!oppUci) {
      try {
        const replyRes = await analyzer.analyze(fenAfterUser, {
          depth: 13,
          multiPv: 1,
          movetime: 1500,
          signal,
        });
        oppUci = replyRes.bestMove;
        nextPv = (replyRes.lines[0]?.pv ?? []).slice(1);
      } catch (err) {
        if (isAbortError(err)) throw err;
        oppUci = '';
      }
    }
    const oppMv = oppUci ? applyUciMove(chess, oppUci) : null;
    if (oppUci && oppMv) {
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
      nextFen: fenAfterUser,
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
    nextFen: fenAfterUser,
    lastMove,
    inCheck,
  };
}

export interface ReplayBranchPlan {
  hasDeviation: boolean;
  bestPvUci: string[];
  bestInitialStep: number;
  yourPvUci: string[];
  yourInitialStep: number;
}

export function buildReplayBranches(params: {
  bestPvUci: string[];
  playedLineUci: string[];
  continuationPvUci: string[];
  failed: boolean;
}): ReplayBranchPlan {
  const { bestPvUci, playedLineUci, continuationPvUci, failed } = params;
  const hasDeviation =
    playedLineUci.length > 0 && playedLineUci.some((uci, idx) => uci !== bestPvUci[idx]);
  const yourPvUci = hasDeviation ? [...playedLineUci, ...continuationPvUci] : [];

  const yourInitialStep = !hasDeviation
    ? 0
    : failed
      ? Math.min(playedLineUci.length, Math.max(0, yourPvUci.length))
      : yourPvUci.length;

  const bestInitialStep = failed
    ? !hasDeviation && playedLineUci.length > 0
      ? Math.min(playedLineUci.length, Math.max(1, bestPvUci.length))
      : Math.min(1, bestPvUci.length)
    : bestPvUci.length;

  return {
    hasDeviation,
    bestPvUci,
    bestInitialStep,
    yourPvUci,
    yourInitialStep,
  };
}
