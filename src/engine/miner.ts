import { Chess, type Square } from 'chess.js';
import { db } from '../db/database';
import type {
  AutopsyLens,
  Color,
  GameRecord,
  MiningMode,
  MomentRecord,
  SparringPositionRecord,
  StructureDepthRecord,
} from '../types';
import {
  computeGameClockSummary,
  computePlyClockMetrics,
  type PlyClockMetric,
} from './clockParser';
import { extractFingerprint } from './isomorphism';
import {
  analyzeCausalDiff,
  applyUciMove,
  classifyStructureLabel,
  computeBoardPhysics,
  createChessFromPgnStart,
  moveToUci,
  oppositeColor,
  uciToSan,
} from './physics';
import { stockfish, winProbForColor, type AnalysisResult } from './stockfish';

export interface MineProgress {
  gameIndex: number;
  totalGames: number;
  ply: number;
  totalPlies: number;
  status: string;
}

export const MINING_PRESETS: Record<
  MiningMode,
  {
    label: string;
    scanDepth: number;
    scanMovetime: number;
    refineDepth: number;
    refineMovetime: number;
    steelmanDepth: number;
    steelmanMovetime: number;
  }
> = {
  fast: {
    label: 'Fast',
    scanDepth: 10,
    scanMovetime: 140,
    refineDepth: 12,
    refineMovetime: 260,
    steelmanDepth: 12,
    steelmanMovetime: 240,
  },
  deep: {
    label: 'Deep',
    scanDepth: 13,
    scanMovetime: 420,
    refineDepth: 16,
    refineMovetime: 850,
    steelmanDepth: 14,
    steelmanMovetime: 600,
  },
};

async function bumpStructureDepth(
  structureHash: string,
  sampleFen: string,
  alreadyAnalyzed: boolean
): Promise<StructureDepthRecord> {
  const existing = await db.structureDepth.get(structureHash);
  if (alreadyAnalyzed && existing) {
    return existing;
  }
  const visits = existing ? (alreadyAnalyzed ? existing.visits : existing.visits + 1) : 1;
  const depthLayer = Math.min(4, Math.max(1, visits)) as 1 | 2 | 3 | 4;
  const record: StructureDepthRecord = {
    structureHash,
    label: existing?.label ?? classifyStructureLabel(sampleFen),
    visits,
    depthLayer,
    lastSeen: Date.now(),
  };
  await db.structureDepth.put(record);
  return record;
}

function buildDiagnostic(fen: string): { prompt: string; squares: Square[] } {
  const chess = new Chess(fen);
  const stm = chess.turn() as Color;
  const phys = computeBoardPhysics(fen, stm);

  if (phys.overloadedSquares.length > 0) {
    return {
      prompt: 'Tap the piece stuck defending two things.',
      squares: phys.overloadedSquares,
    };
  }
  if (phys.enemyHangingSquares.length > 0) {
    return {
      prompt: 'Tap a loose or under-defended piece first.',
      squares: phys.enemyHangingSquares,
    };
  }
  return {
    prompt: '',
    squares: [],
  };
}

function resolveUserWinProb(
  fen: string,
  evalRes: AnalysisResult,
  userColor: Color
): number | null {
  if (evalRes.lines[0]) {
    const turn = new Chess(fen).turn() as Color;
    return winProbForColor(evalRes.lines[0], turn, userColor);
  }
  const c = new Chess(fen);
  if (c.isCheckmate()) {
    return c.turn() === userColor ? 0.1 : 99.9;
  }
  if (c.isDraw()) {
    return 50;
  }
  return null;
}

export async function mineGamesDeepAutopsy(
  games: GameRecord[],
  onProgress?: (p: MineProgress) => void,
  mode: MiningMode = 'fast',
  signal?: AbortSignal
): Promise<MomentRecord[]> {
  if (signal?.aborted) {
    throw new DOMException('Scan cancelled', 'AbortError');
  }
  await stockfish.init();
  await stockfish.setChess960(false);
  const preset = MINING_PRESETS[mode];

  const allExtracted: MomentRecord[] = [];

  for (let gIdx = 0; gIdx < games.length; gIdx++) {
    if (signal?.aborted) {
      throw new DOMException('Scan cancelled', 'AbortError');
    }
    const game = games[gIdx];
    const chess = new Chess();
    chess.loadPgn(game.pgn);
    const history = chess.history({ verbose: true });
    if (history.length < 6) continue;

    // Replay positions (supports custom [FEN "..."] setups as well as standard starting positions)
    const sim = createChessFromPgnStart(game.pgn);
    const fens: string[] = [sim.fen()];
    const ucis: string[] = [];
    for (const mv of history) {
      ucis.push(moveToUci(mv));
      sim.move(mv);
      fens.push(sim.fen());
    }

    const midFen = fens[Math.min(fens.length - 1, 12)];
    const depthRec = await bumpStructureDepth(game.structureHash, midFen, game.analyzed);

    const startPly = Math.min(6, Math.max(0, history.length - 6));
    const evalCache = new Map<number, AnalysisResult>();

    const getEval = async (plyIdx: number): Promise<AnalysisResult> => {
      if (signal?.aborted) {
        throw new DOMException('Scan cancelled', 'AbortError');
      }
      const cached = evalCache.get(plyIdx);
      if (cached) return cached;
      const res = await stockfish.analyze(fens[plyIdx], {
        depth: preset.scanDepth,
        multiPv: 1,
        movetime: preset.scanMovetime,
        signal,
      });
      evalCache.set(plyIdx, res);
      return res;
    };

    const plyClocks = computePlyClockMetrics(game.pgn);
    const clockSummary = computeGameClockSummary(game.pgn, game.userColor);
    const clockFieldsForPly = (targetPly: number): Partial<MomentRecord> => {
      const m: PlyClockMetric | undefined = plyClocks[targetPly];
      if (!m) return {};
      return {
        ...(m.thinkSeconds !== null ? { thinkSeconds: m.thinkSeconds } : {}),
        ...(m.clockRemainingSec !== null ? { clockRemainingSec: m.clockRemainingSec } : {}),
        ...(m.timePressureTag ? { timePressureTag: m.timePressureTag } : {}),
      };
    };

    const userOutcome =
      game.result === '1-0'
        ? game.userColor === 'w'
          ? 'win'
          : 'loss'
        : game.result === '0-1'
          ? game.userColor === 'b'
            ? 'win'
            : 'loss'
          : game.result === '1/2-1/2'
            ? 'draw'
            : 'unknown';

    const gameMoments: MomentRecord[] = [];
    const missedPunishmentPlies = new Set<number>();
    let quietCandidate: { moment: MomentRecord; balanceScore: number } | null = null;
    const phaseBlunders = { opening: 0, middlegame: 0, endgame: 0 };
    let blunderCount = 0;
    let cascadeBlunders = 0;
    let lastBlunderPly = -999;
    let peakWinProb = 0;
    let peakWinPly = -1;
    let peakWinFen = '';
    let minWinProb = 100;
    let collapseCandidate: { ply: number; fen: string; startWin: number } | null = null;
    const userWinHistory: Array<{ ply: number; win: number; fen: string }> = [];
    let hadLateTimeTrouble = game.termination === 'time_forfeit';

    let biggestFallback: {
      ply: number;
      swing: number;
      lens: AutopsyLens;
      fen: string;
      playedUci: string;
      pv: string[];
      steelman?: string;
    } | null = null;

    for (let ply = startPly; ply < history.length; ply++) {
      if (signal?.aborted) {
        throw new DOMException('Scan cancelled', 'AbortError');
      }
      onProgress?.({
        gameIndex: gIdx + 1,
        totalGames: games.length,
        ply: ply + 1,
        totalPlies: history.length,
        status: `${preset.label} scan · Game ${gIdx + 1}/${games.length} · Move ${Math.floor(ply / 2) + 1}`,
      });

      const fenBefore = fens[ply];
      const fenAfter = fens[ply + 1];
      const turnBefore = new Chess(fenBefore).turn() as Color;
      const playedUci = ucis[ply];
      const prevOppUci = ply > 0 ? ucis[ply - 1] : undefined;

      const beforeEval = await getEval(ply);
      const afterEval = await getEval(ply + 1);

      const winBeforeUser = resolveUserWinProb(fenBefore, beforeEval, game.userColor);
      const winAfterUser = resolveUserWinProb(fenAfter, afterEval, game.userColor);
      if (winBeforeUser === null || winAfterUser === null) continue;
      const userDelta = winAfterUser - winBeforeUser; // negative = bad for user

      const moveNumber = Math.floor(ply / 2) + 1;

      if (turnBefore === game.userColor) {
        if (ply >= 24 && plyClocks[ply]?.timePressureTag === 'TIME_TROUBLE') {
          hadLateTimeTrouble = true;
        }
        if (ply >= 10) {
          userWinHistory.push({ ply, win: winBeforeUser, fen: fenBefore });
          if (winBeforeUser > peakWinProb && !new Chess(fenBefore).isGameOver()) {
            peakWinProb = winBeforeUser;
            peakWinPly = ply;
            peakWinFen = fenBefore;
          }
          if (winAfterUser < minWinProb) {
            minWinProb = winAfterUser;
          }
          // Detect rapid collapse from holdable (28..48%) down to <=14% within 4 plies
          if (!collapseCandidate && winAfterUser <= 14) {
            const recentHoldable = [...userWinHistory]
              .reverse()
              .find((h) => ply - h.ply <= 4 && h.win >= 28 && h.win <= 48);
            if (recentHoldable) {
              collapseCandidate = {
                ply: recentHoldable.ply,
                fen: recentHoldable.fen,
                startWin: recentHoldable.win,
              };
            }
          }
        }

        const drop = -userDelta;
        if (drop >= 12 && (!missedPunishmentPlies.has(ply) || winAfterUser <= 45)) {
          blunderCount++;
          if (moveNumber <= 12) phaseBlunders.opening++;
          else if (moveNumber <= 30) phaseBlunders.middlegame++;
          else phaseBlunders.endgame++;
          if (ply - lastBlunderPly <= 6) {
            cascadeBlunders++;
          }
          lastBlunderPly = ply;
        }

        const canEmitRoleReversal =
          drop >= 12 &&
          winAfterUser <= 45 &&
          !missedPunishmentPlies.has(ply) &&
          (afterEval.lines[0]?.pv.length ?? 0) > 0 &&
          Boolean(afterEval.bestMove);

        if (canEmitRoleReversal) {
          // Lens 1: ROLE_REVERSAL — flip board to punish user's own blunder
          const deep = await stockfish.analyze(fenAfter, {
            depth: preset.refineDepth,
            multiPv: 1,
            movetime: preset.refineMovetime,
            signal,
          });
          const pv = deep.lines[0]?.pv.slice(0, 5) ?? afterEval.lines[0].pv.slice(0, 5);
          if (pv.length > 0) {
            const causal = analyzeCausalDiff(fenAfter, null, pv);
            const diag = buildDiagnostic(fenAfter);
            gameMoments.push({
              id: `${game.id}-rr-${ply}`,
              gameId: game.id,
              moveNumber,
              fen: fenAfter,
              lens: 'ROLE_REVERSAL',
              sideToPlay: oppositeColor(game.userColor),
              userPlayedUci: playedUci,
              playedMoveSan: history[ply].san,
              bestPvUci: pv,
              winDropPct: Math.round(drop),
              causalSummary: `You played ${history[ply].san} (mistake). Play their side and punish it.`,
              causalAnalysis: causal,
              diagnosticPrompt: diag.prompt,
              diagnosticTargetSquares: diag.squares,
              solved: false,
              attempts: 0,
              due: Date.now(),
              depthLayer: depthRec.depthLayer,
              fingerprint: extractFingerprint(fenAfter, pv),
              ...clockFieldsForPly(ply),
            });
          }
        } else if (
          drop >= 15 &&
          winBeforeUser >= 75 &&
          winAfterUser === 50 &&
          new Chess(fenAfter).isDraw() &&
          beforeEval.bestMove &&
          beforeEval.lines[0]?.pv.length
        ) {
          // Terminal stalemate blunder from a won position — let user find the winning move from fenBefore
          const deep = await stockfish.analyze(fenBefore, {
            depth: preset.refineDepth,
            multiPv: 1,
            movetime: preset.refineMovetime,
            signal,
          });
          const pv = deep.lines[0]?.pv.slice(0, 5) ?? beforeEval.lines[0].pv.slice(0, 5);
          if (pv.length > 0 && pv[0] !== playedUci) {
            const causal = analyzeCausalDiff(fenBefore, playedUci, pv);
            const diag = buildDiagnostic(fenBefore);
            gameMoments.push({
              id: `${game.id}-init-${ply}`,
              gameId: game.id,
              moveNumber,
              fen: fenBefore,
              lens: 'INITIATIVE_DROP',
              sideToPlay: game.userColor,
              userPlayedUci: playedUci,
              playedMoveSan: history[ply].san,
              opponentLastMoveUci: prevOppUci,
              bestPvUci: pv,
              winDropPct: Math.round(drop),
              causalSummary: `${history[ply].san} allowed a draw from a won position. Find the winning move.`,
              causalAnalysis: causal,
              diagnosticPrompt: diag.prompt,
              diagnosticTargetSquares: diag.squares,
              solved: false,
              attempts: 0,
              due: Date.now(),
              depthLayer: depthRec.depthLayer,
              fingerprint: extractFingerprint(fenBefore, pv),
              ...clockFieldsForPly(ply),
            });
          }
        } else {
          // Check Lens 4: INITIATIVE_DROP
          const physBefore = computeBoardPhysics(fenBefore, game.userColor);
          const bestFirst = beforeEval.bestMove;
          if (
            (winBeforeUser >= 54 || physBefore.kingRingPressure >= 1) &&
            drop >= 7 &&
            bestFirst &&
            bestFirst !== playedUci &&
            !missedPunishmentPlies.has(ply)
          ) {
            const deep = await stockfish.analyze(fenBefore, {
              depth: preset.refineDepth,
              multiPv: 1,
              movetime: preset.refineMovetime,
              signal,
            });
            const pv = deep.lines[0]?.pv.slice(0, 5) ?? beforeEval.lines[0]?.pv.slice(0, 5) ?? [];
            if (pv.length > 0 && pv[0] !== playedUci) {
              const causal = analyzeCausalDiff(fenBefore, playedUci, pv);
              const diag = buildDiagnostic(fenBefore);
              gameMoments.push({
                id: `${game.id}-init-${ply}`,
                gameId: game.id,
                moveNumber,
                fen: fenBefore,
                lens: 'INITIATIVE_DROP',
                sideToPlay: game.userColor,
                userPlayedUci: playedUci,
                playedMoveSan: history[ply].san,
                opponentLastMoveUci: prevOppUci,
                bestPvUci: pv,
                winDropPct: Math.round(drop),
                causalSummary: `${history[ply].san} was too slow. Find the sharper move to keep attacking.`,
                causalAnalysis: causal,
                diagnosticPrompt: diag.prompt,
                diagnosticTargetSquares: diag.squares,
                solved: false,
                attempts: 0,
                due: Date.now(),
                depthLayer: depthRec.depthLayer,
                fingerprint: extractFingerprint(fenBefore, pv),
                ...clockFieldsForPly(ply),
              });
            }
          } else if (
            ply >= 10 &&
            winBeforeUser >= 38 &&
            winBeforeUser <= 62 &&
            Math.abs(userDelta) <= 4.5 &&
            beforeEval.bestMove &&
            (beforeEval.lines[0]?.pv.length ?? 0) > 0
          ) {
            const quietChess = new Chess(fenBefore);
            if (!quietChess.inCheck()) {
              const bestMv = applyUciMove(quietChess, beforeEval.bestMove);
              if (bestMv && !bestMv.captured && !bestMv.promotion && !quietChess.inCheck()) {
                const balanceScore = Math.abs(winBeforeUser - 50) + (ply >= 12 && ply <= 36 ? 0 : 10);
                if (!quietCandidate || balanceScore < quietCandidate.balanceScore) {
                  const pv = beforeEval.lines[0].pv.slice(0, 3);
                  quietCandidate = {
                    balanceScore,
                    moment: {
                      id: `${game.id}-quiet-${ply}`,
                      gameId: game.id,
                      moveNumber,
                      fen: fenBefore,
                      lens: 'QUIET_IMPROVEMENT',
                      sideToPlay: game.userColor,
                      userPlayedUci: playedUci,
                      playedMoveSan: history[ply].san,
                      opponentLastMoveUci: prevOppUci,
                      bestPvUci: pv,
                      winDropPct: 0,
                      isQuietPosition: true,
                      causalSummary: 'Quiet position — no tactic here. Find a solid improving move.',
                      causalAnalysis: analyzeCausalDiff(fenBefore, null, pv, { isQuiet: true }),
                      diagnosticPrompt: '',
                      diagnosticTargetSquares: [],
                      solved: false,
                      attempts: 0,
                      due: Date.now(),
                      depthLayer: depthRec.depthLayer,
                      fingerprint: extractFingerprint(fenBefore, pv),
                      ...clockFieldsForPly(ply),
                    },
                  };
                }
              }
            }
          }
        }

        if ((afterEval.lines[0]?.pv.length ?? 0) > 0 && (!biggestFallback || drop > biggestFallback.swing)) {
          biggestFallback = {
            ply,
            swing: drop,
            lens: 'ROLE_REVERSAL',
            fen: fenAfter,
            playedUci,
            pv: afterEval.lines[0].pv.slice(0, 4),
          };
        }
      } else {
        // Opponent moved
        const oppGift = userDelta; // positive = opponent blundered in user's favor
        if (oppGift >= 13 && ply + 1 < history.length) {
          const userNextUci = ucis[ply + 1];
          const userNextEval = await getEval(ply + 2);
          const winAfterUserReply =
            resolveUserWinProb(fens[ply + 2], userNextEval, game.userColor) ?? winAfterUser;

          if (winAfterUser - winAfterUserReply >= 8 && afterEval.lines[0]) {
            // Lens 2: MISSED_PUNISHMENT
            const deep = await stockfish.analyze(fenAfter, {
              depth: preset.refineDepth,
              multiPv: 1,
              movetime: preset.refineMovetime,
              signal,
            });
            const pv = deep.lines[0]?.pv.slice(0, 5) ?? afterEval.lines[0].pv.slice(0, 5);
            if (pv.length > 0 && pv[0] !== userNextUci) {
              missedPunishmentPlies.add(ply + 1);
              const userMoveNumber = Math.floor((ply + 1) / 2) + 1;
              const causal = analyzeCausalDiff(fenAfter, userNextUci, pv);
              const diag = buildDiagnostic(fenAfter);
              gameMoments.push({
                id: `${game.id}-mp-${ply}`,
                gameId: game.id,
                moveNumber: userMoveNumber,
                fen: fenAfter,
                lens: 'MISSED_PUNISHMENT',
                sideToPlay: game.userColor,
                userPlayedUci: userNextUci,
                playedMoveSan: history[ply + 1].san,
                opponentLastMoveUci: playedUci,
                bestPvUci: pv,
                winDropPct: Math.round(oppGift),
                causalSummary: `They messed up with ${history[ply].san}, and you played ${history[ply + 1].san}. Find the winning move.`,
                causalAnalysis: causal,
                diagnosticPrompt: diag.prompt,
                diagnosticTargetSquares: diag.squares,
                solved: false,
                attempts: 0,
                due: Date.now(),
                depthLayer: depthRec.depthLayer,
                fingerprint: extractFingerprint(fenAfter, pv),
                ...clockFieldsForPly(ply + 1),
              });
            }
          }

          // Lens 3: STEELMAN_DUEL — independent of whether user caught the blunder!
          if (oppGift >= 14 && beforeEval.bestMove && beforeEval.bestMove !== playedUci) {
            const steelSan = uciToSan(fenBefore, beforeEval.bestMove);
            const steelChess = new Chess(fenBefore);
            if (applyUciMove(steelChess, beforeEval.bestMove)) {
              const steelFen = steelChess.fen();
              const deep = await stockfish.analyze(steelFen, {
                depth: preset.steelmanDepth,
                multiPv: 1,
                movetime: preset.steelmanMovetime,
                signal,
              });
              const pv = deep.lines[0]?.pv.slice(0, 6) ?? [];
              if (pv.length > 0) {
                const userReplyMoveNumber = Math.floor((ply + 1) / 2) + 1;
                const causal = analyzeCausalDiff(steelFen, null, pv);
                const diag = buildDiagnostic(steelFen);
                gameMoments.push({
                  id: `${game.id}-sm-${ply}`,
                  gameId: game.id,
                  moveNumber: userReplyMoveNumber,
                  fen: steelFen,
                  lens: 'STEELMAN_DUEL',
                  sideToPlay: game.userColor,
                  userPlayedUci: '',
                  bestPvUci: pv,
                  steelmanReplyUci: beforeEval.bestMove,
                  winDropPct: Math.round(oppGift),
                  causalSummary: `They messed up with ${history[ply].san}. What if they played ${steelSan} instead? Survive 3 moves.`,
                  causalAnalysis: causal,
                  diagnosticPrompt: diag.prompt,
                  diagnosticTargetSquares: diag.squares,
                  solved: false,
                  attempts: 0,
                  due: Date.now(),
                  depthLayer: depthRec.depthLayer,
                  fingerprint: extractFingerprint(steelFen, pv),
                });
              }
            }
          }
        }
      }
    }

    // Surgical MultiPV=2 check ONLY on up to 2 OVERTHINK plies in games that later hit time trouble
    if (hadLateTimeTrouble && clockSummary.overthinkPlies.length > 0 && !signal?.aborted) {
      const candidates = clockSummary.overthinkPlies.filter((p) => p >= startPly && p < history.length).slice(0, 2);
      for (const p of candidates) {
        if (signal?.aborted) throw new DOMException('Scan cancelled', 'AbortError');
        try {
          const multi = await stockfish.analyze(fens[p], {
            depth: preset.scanDepth,
            multiPv: 2,
            movetime: preset.refineMovetime,
            signal,
          });
          if (multi.lines.length >= 2) {
            const gap = Math.abs(multi.lines[0].winProbStm - multi.lines[1].winProbStm);
            const pv = multi.lines[0].pv.slice(0, 3);
            if (gap <= 4.5 && pv.length > 0) {
              const thinkSec = Math.round(plyClocks[p]?.thinkSeconds ?? 0);
              const moveNum = Math.floor(p / 2) + 1;
              gameMoments.push({
                id: `${game.id}-tb-${p}`,
                gameId: game.id,
                moveNumber: moveNum,
                fen: fens[p],
                lens: 'TIME_BLEED',
                sideToPlay: game.userColor,
                userPlayedUci: ucis[p],
                playedMoveSan: history[p].san,
                opponentLastMoveUci: p > 0 ? ucis[p - 1] : undefined,
                bestPvUci: pv,
                winDropPct: 0,
                isQuietPosition: true,
                causalSummary: `You spent ${thinkSec}s on Move ${moveNum} when several moves were equal — draining clock you needed later. Pick a clean move fast.`,
                causalAnalysis: {
                  hint1: 'Low-stakes position — avoid burning >20% of your clock here.',
                  hint2: 'Pick any solid, safe developing or consolidating move quickly.',
                  causalBreakdown: [
                    `Top 2 engine moves were within ${gap.toFixed(1)}% win chance of each other`,
                    `Spending ${thinkSec}s here left you short on time later in the game`,
                  ],
                },
                diagnosticPrompt: '',
                diagnosticTargetSquares: [],
                solved: false,
                attempts: 0,
                due: Date.now(),
                depthLayer: depthRec.depthLayer,
                fingerprint: extractFingerprint(fens[p], pv),
                ...clockFieldsForPly(p),
              });
              break;
            }
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') throw err;
        }
      }
    }

    // Guarantee at least 1 moment per game, and cap at 4 highest-leverage per game (12 total across 3 games)
    if (gameMoments.length === 0 && biggestFallback && biggestFallback.pv.length > 0) {
      const causal = analyzeCausalDiff(biggestFallback.fen, biggestFallback.playedUci, biggestFallback.pv);
      const diag = buildDiagnostic(biggestFallback.fen);
      gameMoments.push({
        id: `${game.id}-fb-${biggestFallback.ply}`,
        gameId: game.id,
        moveNumber: Math.floor(biggestFallback.ply / 2) + 1,
        fen: biggestFallback.fen,
        lens: biggestFallback.lens,
        sideToPlay: oppositeColor(game.userColor),
        userPlayedUci: biggestFallback.playedUci,
        bestPvUci: biggestFallback.pv,
        winDropPct: Math.max(5, Math.round(biggestFallback.swing)),
        causalSummary: `Key moment on move ${Math.floor(biggestFallback.ply / 2) + 1}. Find the best move.`,
        causalAnalysis: causal,
        diagnosticPrompt: diag.prompt,
        diagnosticTargetSquares: diag.squares,
        solved: false,
        attempts: 0,
        due: Date.now(),
        depthLayer: depthRec.depthLayer,
        fingerprint: extractFingerprint(biggestFallback.fen, biggestFallback.pv),
        ...clockFieldsForPly(biggestFallback.ply),
      });
    }

    // Prioritize diverse lenses and Fractal Depth priority, plus up to 1 quiet decoy per game
    const tacticalLimit = quietCandidate && gameMoments.length >= 1 ? 3 : 4;
    // Ensure up to 1 TIME_BLEED moment survives diversity selection when found
    const timeBleedMoment = gameMoments.find((m) => m.lens === 'TIME_BLEED');
    const selected = pickDiverseTopMoments(
      gameMoments.filter((m) => m.lens !== 'TIME_BLEED'),
      tacticalLimit,
      depthRec.depthLayer
    );
    if (timeBleedMoment && selected.length < 4) {
      selected.push(timeBleedMoment);
    } else if (timeBleedMoment && selected.length >= 4) {
      selected[selected.length - 1] = timeBleedMoment;
    }
    if (quietCandidate && selected.length >= 1 && selected.length < 4) {
      selected.push(quietCandidate.moment);
    }

    // Preserve solved/attempts/failureMode from previous scan before replacing moments for this game
    const prevById = new Map<string, MomentRecord>();
    const prevByFallback = new Map<string, MomentRecord>();
    if (typeof db.moments.where === 'function') {
      const query = db.moments.where('gameId').equals(game.id);
      if (typeof query.toArray === 'function') {
        const prevList = await query.toArray();
        for (const prev of prevList) {
          prevById.set(prev.id, prev);
          prevByFallback.set(`${prev.lens}|${prev.moveNumber}|${prev.fen}`, prev);
        }
      }
      await query.delete();
    }

    for (const m of selected) {
      const prev =
        prevById.get(m.id) ?? prevByFallback.get(`${m.lens}|${m.moveNumber}|${m.fen}`);
      const merged: MomentRecord = prev
        ? {
            ...m,
            solved: prev.solved,
            attempts: prev.attempts,
            due: prev.due,
            ...(prev.failureMode ? { failureMode: prev.failureMode } : {}),
          }
        : m;
      await db.moments.put(merged);
      allExtracted.push(merged);
    }

    // Auto-extract BLOWN_WIN & SURVIVAL sparring positions for Live-Clock Conversion Arena
    if (typeof db.sparringPositions?.put === 'function') {
      const opponent = game.userColor === 'w' ? game.black : game.white;
      const defaultBaseSec = clockSummary.baseSec ?? 600;
      const defaultIncSec = clockSummary.incSec ?? 5;
      const sparCandidates: SparringPositionRecord[] = [];

      if (
        peakWinProb >= 80 &&
        peakWinPly >= 12 &&
        peakWinFen &&
        (userOutcome === 'draw' || userOutcome === 'loss')
      ) {
        const rawClock = plyClocks[peakWinPly]?.clockRemainingSec;
        const initialClockSec =
          rawClock !== null && rawClock !== undefined
            ? Math.max(45, Math.min(180, Math.round(rawClock)))
            : Math.max(60, Math.min(120, Math.round(defaultBaseSec * 0.2)));
        sparCandidates.push({
          id: `spar-win-${game.id}`,
          kind: 'BLOWN_WIN',
          gameId: game.id,
          title: `Convert vs ${opponent}`,
          subtitle: `Reached ${Math.round(peakWinProb)}% win chance on Move ${Math.floor(peakWinPly / 2) + 1} (${game.result})`,
          fen: peakWinFen,
          userColor: game.userColor,
          initialClockSec,
          incrementSec: Math.max(3, defaultIncSec),
          startWinProb: Math.round(peakWinProb),
          targetElo: game.oppElo ?? game.userElo,
          goal: 'win',
          moveNumber: Math.floor(peakWinPly / 2) + 1,
          attempts: 0,
          solvedCount: 0,
          createdAt: Date.now(),
        });
      }

      if (collapseCandidate && collapseCandidate.fen) {
        const rawClock = plyClocks[collapseCandidate.ply]?.clockRemainingSec;
        const initialClockSec =
          rawClock !== null && rawClock !== undefined
            ? Math.max(45, Math.min(150, Math.round(rawClock)))
            : 75;
        sparCandidates.push({
          id: `spar-surv-${game.id}`,
          kind: 'SURVIVAL',
          gameId: game.id,
          title: `Hold vs ${opponent}`,
          subtitle: `Collapsed from ${Math.round(collapseCandidate.startWin)}% on Move ${Math.floor(collapseCandidate.ply / 2) + 1}`,
          fen: collapseCandidate.fen,
          userColor: game.userColor,
          initialClockSec,
          incrementSec: Math.max(3, defaultIncSec),
          startWinProb: Math.round(collapseCandidate.startWin),
          targetElo: game.oppElo ?? game.userElo,
          goal: 'hold',
          moveNumber: Math.floor(collapseCandidate.ply / 2) + 1,
          attempts: 0,
          solvedCount: 0,
          createdAt: Date.now(),
        });
      }

      for (const rec of sparCandidates) {
        const existing =
          typeof db.sparringPositions.get === 'function'
            ? await db.sparringPositions.get(rec.id)
            : undefined;
        await db.sparringPositions.put(
          existing
            ? {
                ...rec,
                attempts: existing.attempts,
                solvedCount: existing.solvedCount,
                lastPlayedAt: existing.lastPlayedAt,
              }
            : rec
        );
      }
    }

    await db.games.update(game.id, {
      analyzed: true,
      ...(peakWinPly >= 0 ? { peakWinProb: Math.round(peakWinProb) } : {}),
      ...(minWinProb < 100 ? { minWinProb: Math.round(minWinProb) } : {}),
      ...(clockSummary.move15ClockPct !== null ? { move15ClockPct: clockSummary.move15ClockPct } : {}),
      blunderCount,
      cascadeBlunders,
      phaseBlunders,
    });
  }

  return allExtracted;
}

function lensPriorityBoost(lens: AutopsyLens, depthLayer: 1 | 2 | 3 | 4): number {
  if (lens === 'QUIET_IMPROVEMENT' || lens === 'TIME_BLEED') return 0;
  if (depthLayer === 1) {
    return lens === 'ROLE_REVERSAL' ? 12 : lens === 'MISSED_PUNISHMENT' ? 8 : 0;
  }
  if (depthLayer === 2) {
    return lens === 'INITIATIVE_DROP' ? 12 : lens === 'MISSED_PUNISHMENT' ? 8 : 2;
  }
  // L3–L4: Steelman and quiet attack prophylaxis take priority
  return lens === 'STEELMAN_DUEL' ? 15 : lens === 'INITIATIVE_DROP' ? 10 : 0;
}

function pickDiverseTopMoments(
  moments: MomentRecord[],
  limit: number,
  depthLayer: 1 | 2 | 3 | 4
): MomentRecord[] {
  const sorted = [...moments].sort(
    (a, b) =>
      b.winDropPct +
      lensPriorityBoost(b.lens, depthLayer) -
      (a.winDropPct + lensPriorityBoost(a.lens, depthLayer))
  );
  const picked: MomentRecord[] = [];
  const usedLenses = new Set<AutopsyLens>();

  // First pass: at most 1 per lens for maximum training diversity
  for (const m of sorted) {
    if (picked.length >= limit) break;
    if (!usedLenses.has(m.lens)) {
      picked.push(m);
      usedLenses.add(m.lens);
    }
  }
  // Second pass: fill remaining slots by Fractal-weighted Win% impact
  for (const m of sorted) {
    if (picked.length >= limit) break;
    if (!picked.some((p) => p.id === m.id)) {
      picked.push(m);
    }
  }
  return picked;
}
