import { Chess, type Square } from 'chess.js';
import { db } from '../db/database';
import type {
  AutopsyLens,
  Color,
  GameRecord,
  MaiaMomentTag,
  MiningMode,
  MomentRecord,
  PrecomputedBranchMap,
  PrecomputedLine,
  SparringPositionRecord,
  StructureDepthRecord,
} from '../types';
import {
  computeGameClockSummary,
  computePlyClockMetrics,
  type PlyClockMetric,
} from './clockParser';
import { extractFingerprint } from './isomorphism';
import { classifyMaiaMomentInsight, normalizeEloForMaia } from './maiaAdapter';
import { maiaEngine } from './maiaEngine';
import { computeGameOpeningReport } from './openingAccuracy';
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
import { normalizeEngineFen, toPrecomputedLines } from './positionCache';
import {
  getPoolConcurrency,
  stockfish,
  winProbForColor,
  type AnalysisResult,
  type PoolAnalyzeHandle,
} from './stockfish';

export interface MineProgress {
  gameIndex: number;
  totalGames: number;
  ply: number;
  totalPlies: number;
  status: string;
}

export interface MiningPreset {
  label: string;
  scanDepth: number;
  scanMovetime: number;
  refineDepth: number;
  refineMovetime: number;
  refineMultiPv: number;
  branchDepth: number;
  branchMovetime: number;
  branchMultiPv: number;
  steelmanDepth: number;
  steelmanMovetime: number;
  steelmanMultiPv: number;
  maxPvPlies: number;
}

export const ANALYSIS_VERSION = 2;

export const MINING_PRESETS: Record<MiningMode, MiningPreset> = {
  fast: {
    label: 'Fast',
    scanDepth: 13,
    scanMovetime: 450,
    refineDepth: 16,
    refineMovetime: 1800,
    refineMultiPv: 5,
    branchDepth: 14,
    branchMovetime: 700,
    branchMultiPv: 3,
    steelmanDepth: 15,
    steelmanMovetime: 1200,
    steelmanMultiPv: 4,
    maxPvPlies: 8,
  },
  deep: {
    label: 'Deep',
    scanDepth: 16,
    scanMovetime: 1200,
    refineDepth: 19,
    refineMovetime: 3500,
    refineMultiPv: 5,
    branchDepth: 16,
    branchMovetime: 1200,
    branchMultiPv: 3,
    steelmanDepth: 17,
    steelmanMovetime: 2000,
    steelmanMultiPv: 5,
    maxPvPlies: 10,
  },
};

function canUseParallelPool(): boolean {
  return typeof stockfish.runParallelChunks === 'function';
}

async function runAnalyzeChunks<T>(
  chunks: Array<(slot: PoolAnalyzeHandle) => Promise<T>>,
  signal?: AbortSignal
): Promise<T[]> {
  if (chunks.length === 0) return [];
  if (canUseParallelPool()) {
    return stockfish.runParallelChunks(chunks, signal);
  }
  const fallbackSlot: PoolAnalyzeHandle = {
    analyze: (fen, opts) => stockfish.analyze(fen, opts),
  };
  const out: T[] = [];
  for (const chunk of chunks) {
    if (signal?.aborted) {
      throw new DOMException('Scan cancelled', 'AbortError');
    }
    out.push(await chunk(fallbackSlot));
  }
  return out;
}

function splitIntoChunks<T>(items: T[], maxChunks: number): T[][] {
  if (items.length === 0) return [];
  const count = Math.max(1, Math.min(maxChunks, items.length));
  const chunks: T[][] = [];
  const baseSize = Math.floor(items.length / count);
  let remainder = items.length % count;
  let offset = 0;
  for (let i = 0; i < count; i++) {
    const size = baseSize + (remainder > 0 ? 1 : 0);
    if (remainder > 0) remainder--;
    chunks.push(items.slice(offset, offset + size));
    offset += size;
  }
  return chunks.filter((c) => c.length > 0);
}

/**
 * Collects unique ply+2 branch FENs for PV #1 and up to 3 acceptable alternate first moves.
 */
export function collectBranchFens(
  rootFen: string,
  precomputedLines: PrecomputedLine[],
  isSteelman = false
): string[] {
  if (precomputedLines.length === 0) return [];
  const topWin = precomputedLines[0].winProbStm;
  const maxGap = isSteelman ? 10 : 4.0;
  const candidates = precomputedLines
    .filter((l, idx) => idx === 0 || (l.pv.length >= 2 && topWin - l.winProbStm <= maxGap))
    .slice(0, 4);

  const seen = new Set<string>();
  const rootNorm = normalizeEngineFen(rootFen);
  const branchFens: string[] = [];

  for (const line of candidates) {
    if (line.pv.length < 2) continue;
    try {
      const sim = new Chess(rootFen);
      const mv1 = applyUciMove(sim, line.pv[0]);
      if (!mv1 || sim.isGameOver()) continue;
      const mv2 = applyUciMove(sim, line.pv[1]);
      if (!mv2 || sim.isGameOver()) continue;
      const nextFen = sim.fen();
      const norm = normalizeEngineFen(nextFen);
      if (norm === rootNorm || seen.has(norm)) continue;
      seen.add(norm);
      branchFens.push(nextFen);
    } catch {
      // ignore invalid PV lines
    }
  }

  return branchFens;
}

/**
 * Deeply dissects a single position (MultiPV root + optional ply+2 variation branch tree).
 */
export async function dissectPositionDeep(
  fen: string,
  opts: {
    mode?: MiningMode;
    isSteelman?: boolean;
    signal?: AbortSignal;
    slot?: PoolAnalyzeHandle;
  } = {}
): Promise<{
  depth: number;
  bestPvUci: string[];
  precomputedLines: PrecomputedLine[];
  precomputedBranches: PrecomputedBranchMap;
}> {
  const mode = opts.mode ?? 'fast';
  const preset = MINING_PRESETS[mode];
  const isSteelman = Boolean(opts.isSteelman);
  const slot: PoolAnalyzeHandle = opts.slot ?? {
    analyze: (f, o) => stockfish.analyze(f, o),
  };

  const rootRes = await slot.analyze(fen, {
    depth: isSteelman ? preset.steelmanDepth : preset.refineDepth,
    multiPv: isSteelman ? preset.steelmanMultiPv : preset.refineMultiPv,
    movetime: isSteelman ? preset.steelmanMovetime : preset.refineMovetime,
    signal: opts.signal,
  });

  const precomputedLines = toPrecomputedLines(rootRes.lines, preset.maxPvPlies);
  const bestPvUci = precomputedLines[0]?.pv.slice(0, preset.maxPvPlies) ?? [];
  const depth = precomputedLines[0]?.depth ?? (isSteelman ? preset.steelmanDepth : preset.refineDepth);
  const branchFens = collectBranchFens(fen, precomputedLines, isSteelman);
  const precomputedBranches: PrecomputedBranchMap = {};

  if (branchFens.length > 0 && !opts.signal?.aborted) {
    for (const bf of branchFens) {
      if (opts.signal?.aborted) {
        throw new DOMException('Scan cancelled', 'AbortError');
      }
      const br = await slot.analyze(bf, {
        depth: preset.branchDepth,
        multiPv: preset.branchMultiPv,
        movetime: preset.branchMovetime,
        signal: opts.signal,
      });
      const brLines = toPrecomputedLines(br.lines, preset.maxPvPlies);
      if (brLines.length > 0) {
        precomputedBranches[normalizeEngineFen(bf)] = {
          depth: brLines[0].depth,
          lines: brLines,
        };
      }
    }
  }

  return { depth, bestPvUci, precomputedLines, precomputedBranches };
}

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

interface CandidateDraft {
  id: string;
  ply: number;
  moveNumber: number;
  lens: AutopsyLens;
  fen: string;
  fenBefore?: string;
  sideToPlay: Color;
  userPlayedUci: string;
  playedMoveSan?: string;
  opponentLastMoveUci?: string;
  steelmanReplyUci?: string;
  winBeforeUser: number;
  winAfterUser: number;
  winDropPct: number;
  isStalemateBlunder?: boolean;
  isFallback?: boolean;
  isQuietPosition?: boolean;
  causalSummary: string;
  scanEval: AnalysisResult;
  clockFields: Partial<MomentRecord>;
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
  const poolWidth = canUseParallelPool() ? getPoolConcurrency() : 1;
  const maiaAvailable =
    typeof maiaEngine?.isReady === 'function' && maiaEngine.isReady();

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

    // --- PASS 1: Parallel Reverse-Chunk Full-Game Sweep ---
    // Always sweep from ply 0 so plyWinProbs & Opening Report cover Moves 1–12.
    const plyIndices: number[] = [];
    for (let p = 0; p <= history.length; p++) {
      plyIndices.push(p);
    }

    const totalSweepPlies = Math.max(1, plyIndices.length);
    let completedSweepPlies = 0;
    const sweepChunks = splitIntoChunks(plyIndices, poolWidth);

    await runAnalyzeChunks(
      sweepChunks.map((chunk) => async (slot) => {
        // Scan backwards within each contiguous chunk for maximum TT reuse (ply+1 -> ply)
        for (let i = chunk.length - 1; i >= 0; i--) {
          if (signal?.aborted) {
            throw new DOMException('Scan cancelled', 'AbortError');
          }
          const plyIdx = chunk[i];
          const res = await slot.analyze(fens[plyIdx], {
            depth: preset.scanDepth,
            multiPv: 1,
            movetime: preset.scanMovetime,
            signal,
          });
          evalCache.set(plyIdx, res);
          completedSweepPlies++;
          onProgress?.({
            gameIndex: gIdx + 1,
            totalGames: games.length,
            ply: completedSweepPlies,
            totalPlies: totalSweepPlies,
            status: `Pass 1/2 · ${preset.label}${poolWidth > 1 ? ` (${poolWidth}×)` : ''} · Game ${gIdx + 1}/${games.length} · ${completedSweepPlies}/${totalSweepPlies}`,
          });
        }
      }),
      signal
    );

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

    const drafts: CandidateDraft[] = [];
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

    let biggestFallback: CandidateDraft | null = null;

    for (let ply = startPly; ply < history.length; ply++) {
      if (signal?.aborted) {
        throw new DOMException('Scan cancelled', 'AbortError');
      }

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
      const userDelta = winAfterUser - winBeforeUser;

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
          drafts.push({
            id: `${game.id}-rr-${ply}`,
            ply,
            moveNumber,
            lens: 'ROLE_REVERSAL',
            fen: fenAfter,
            fenBefore,
            sideToPlay: oppositeColor(game.userColor),
            userPlayedUci: playedUci,
            playedMoveSan: history[ply].san,
            winBeforeUser,
            winAfterUser,
            winDropPct: Math.round(drop),
            causalSummary: `You played ${history[ply].san} (mistake). Play their side and punish it.`,
            scanEval: afterEval,
            clockFields: clockFieldsForPly(ply),
          });
        } else if (
          drop >= 15 &&
          winBeforeUser >= 75 &&
          winAfterUser === 50 &&
          new Chess(fenAfter).isDraw() &&
          beforeEval.bestMove &&
          beforeEval.lines[0]?.pv.length
        ) {
          drafts.push({
            id: `${game.id}-init-${ply}`,
            ply,
            moveNumber,
            lens: 'INITIATIVE_DROP',
            fen: fenBefore,
            sideToPlay: game.userColor,
            userPlayedUci: playedUci,
            playedMoveSan: history[ply].san,
            opponentLastMoveUci: prevOppUci,
            winBeforeUser,
            winAfterUser,
            winDropPct: Math.round(drop),
            isStalemateBlunder: true,
            causalSummary: `${history[ply].san} allowed a draw from a won position. Find the winning move.`,
            scanEval: beforeEval,
            clockFields: clockFieldsForPly(ply),
          });
        } else {
          const physBefore = computeBoardPhysics(fenBefore, game.userColor);
          const bestFirst = beforeEval.bestMove;
          if (
            (winBeforeUser >= 54 || physBefore.kingRingPressure >= 1) &&
            drop >= 7 &&
            bestFirst &&
            bestFirst !== playedUci &&
            !missedPunishmentPlies.has(ply)
          ) {
            drafts.push({
              id: `${game.id}-init-${ply}`,
              ply,
              moveNumber,
              lens: 'INITIATIVE_DROP',
              fen: fenBefore,
              sideToPlay: game.userColor,
              userPlayedUci: playedUci,
              playedMoveSan: history[ply].san,
              opponentLastMoveUci: prevOppUci,
              winBeforeUser,
              winAfterUser,
              winDropPct: Math.round(drop),
              causalSummary: `${history[ply].san} was too slow. Find the sharper move to keep attacking.`,
              scanEval: beforeEval,
              clockFields: clockFieldsForPly(ply),
            });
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
                  const pv = beforeEval.lines[0].pv.slice(0, 4);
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
                      analysisDepth: beforeEval.lines[0].depth,
                      precomputedLines: toPrecomputedLines(beforeEval.lines, preset.maxPvPlies),
                      ...clockFieldsForPly(ply),
                    },
                  };
                }
              }
            }
          }
        }

        if ((afterEval.lines[0]?.pv.length ?? 0) > 0 && (!biggestFallback || drop > biggestFallback.winDropPct)) {
          biggestFallback = {
            id: `${game.id}-fb-${ply}`,
            ply,
            moveNumber,
            lens: 'ROLE_REVERSAL',
            fen: fenAfter,
            fenBefore,
            sideToPlay: oppositeColor(game.userColor),
            userPlayedUci: playedUci,
            playedMoveSan: history[ply].san,
            winBeforeUser,
            winAfterUser,
            winDropPct: Math.max(5, Math.round(drop)),
            isFallback: true,
            causalSummary: `Key moment on move ${moveNumber}. Find the best move.`,
            scanEval: afterEval,
            clockFields: clockFieldsForPly(ply),
          };
        }
      } else {
        const oppGift = userDelta;
        if (oppGift >= 13 && ply + 1 < history.length) {
          const userNextUci = ucis[ply + 1];
          const userNextEval = await getEval(ply + 2);
          const winAfterUserReply =
            resolveUserWinProb(fens[ply + 2], userNextEval, game.userColor) ?? winAfterUser;

          if (winAfterUser - winAfterUserReply >= 8 && afterEval.lines[0]) {
            missedPunishmentPlies.add(ply + 1);
            const userMoveNumber = Math.floor((ply + 1) / 2) + 1;
            drafts.push({
              id: `${game.id}-mp-${ply}`,
              ply: ply + 1,
              moveNumber: userMoveNumber,
              lens: 'MISSED_PUNISHMENT',
              fen: fenAfter,
              sideToPlay: game.userColor,
              userPlayedUci: userNextUci,
              playedMoveSan: history[ply + 1].san,
              opponentLastMoveUci: playedUci,
              winBeforeUser: winAfterUser,
              winAfterUser: winAfterUserReply,
              winDropPct: Math.round(oppGift),
              causalSummary: `They messed up with ${history[ply].san}, and you played ${history[ply + 1].san}. Find the winning move.`,
              scanEval: afterEval,
              clockFields: clockFieldsForPly(ply + 1),
            });
          }

          if (oppGift >= 14 && beforeEval.bestMove && beforeEval.bestMove !== playedUci) {
            const steelSan = uciToSan(fenBefore, beforeEval.bestMove);
            const steelChess = new Chess(fenBefore);
            if (applyUciMove(steelChess, beforeEval.bestMove)) {
              const steelFen = steelChess.fen();
              const userReplyMoveNumber = Math.floor((ply + 1) / 2) + 1;
              drafts.push({
                id: `${game.id}-sm-${ply}`,
                ply: ply + 1,
                moveNumber: userReplyMoveNumber,
                lens: 'STEELMAN_DUEL',
                fen: steelFen,
                sideToPlay: game.userColor,
                userPlayedUci: '',
                steelmanReplyUci: beforeEval.bestMove,
                winBeforeUser,
                winAfterUser,
                winDropPct: Math.round(oppGift),
                causalSummary: `They messed up with ${history[ply].san}. What if they played ${steelSan} instead? Survive 3 moves.`,
                scanEval: beforeEval,
                clockFields: {},
              });
            }
          }
        }
      }
    }

    // --- PASS 2: Parallel Deep MultiPV=5 Dissection + Phantom-Blunder Re-Verification ---
    const gameMoments: MomentRecord[] = [];
    const normElo = normalizeEloForMaia(game.userElo, game.source);
    const maiaPromises = new Map<string, Promise<MomentRecord['maiaInsight'] | undefined>>();

    const totalDrafts = drafts.length;
    let completedDrafts = 0;

    if (drafts.length > 0) {
      const draftChunks = splitIntoChunks(drafts, poolWidth);
      const refinedArrays = await runAnalyzeChunks(
        draftChunks.map((chunk) => async (slot) => {
          const built: MomentRecord[] = [];
          for (const d of chunk) {
            if (signal?.aborted) {
              throw new DOMException('Scan cancelled', 'AbortError');
            }
            const isSteelman = d.lens === 'STEELMAN_DUEL';
            const deep = await slot.analyze(d.fen, {
              depth: isSteelman ? preset.steelmanDepth : preset.refineDepth,
              multiPv: isSteelman ? preset.steelmanMultiPv : preset.refineMultiPv,
              movetime: isSteelman ? preset.steelmanMovetime : preset.refineMovetime,
              signal,
            });
            completedDrafts++;
            onProgress?.({
              gameIndex: gIdx + 1,
              totalGames: games.length,
              ply: completedDrafts,
              totalPlies: Math.max(1, totalDrafts),
              status: `Pass 2/2 · MultiPV ${isSteelman ? preset.steelmanMultiPv : preset.refineMultiPv} d${isSteelman ? preset.steelmanDepth : preset.refineDepth} · Game ${gIdx + 1}/${games.length} · ${completedDrafts}/${totalDrafts}`,
            });

            const deepLines = toPrecomputedLines(deep.lines, preset.maxPvPlies);
            const fallbackPv = d.scanEval.lines[0]?.pv.slice(0, preset.maxPvPlies) ?? [];
            const pv = deepLines[0]?.pv.slice(0, preset.maxPvPlies) ?? fallbackPv;
            if (pv.length === 0) continue;

            // Phantom-blunder re-verification on ROLE_REVERSAL
            let verifiedDrop = d.winDropPct;
            if (d.lens === 'ROLE_REVERSAL' && deep.lines[0]) {
              const turnAfter = new Chess(d.fen).turn() as Color;
              const deepWinAfterUser = winProbForColor(deep.lines[0], turnAfter, game.userColor);
              const deepDrop = d.winBeforeUser - deepWinAfterUser;
              if (deepDrop < 9 || deepWinAfterUser > 52) {
                continue;
              }
              verifiedDrop = Math.round(deepDrop);
            }

            // Never emit contradictory puzzles where deep best move equals what the user played
            if (
              (d.lens === 'MISSED_PUNISHMENT' || d.lens === 'INITIATIVE_DROP') &&
              pv[0] === d.userPlayedUci
            ) {
              continue;
            }

            const causal = analyzeCausalDiff(
              d.fen,
              d.lens === 'ROLE_REVERSAL' || d.lens === 'STEELMAN_DUEL' ? null : d.userPlayedUci,
              pv
            );
            const diag = buildDiagnostic(d.fen);
            const moment: MomentRecord = {
              id: d.id,
              gameId: game.id,
              moveNumber: d.moveNumber,
              fen: d.fen,
              ...(d.fenBefore ? { fenBefore: d.fenBefore } : {}),
              lens: d.lens,
              sideToPlay: d.sideToPlay,
              userPlayedUci: d.userPlayedUci,
              ...(d.playedMoveSan ? { playedMoveSan: d.playedMoveSan } : {}),
              ...(d.opponentLastMoveUci ? { opponentLastMoveUci: d.opponentLastMoveUci } : {}),
              ...(d.steelmanReplyUci ? { steelmanReplyUci: d.steelmanReplyUci } : {}),
              bestPvUci: pv,
              winDropPct: verifiedDrop,
              causalSummary: d.causalSummary,
              causalAnalysis: causal,
              diagnosticPrompt: diag.prompt,
              diagnosticTargetSquares: diag.squares,
              solved: false,
              attempts: 0,
              due: Date.now(),
              depthLayer: depthRec.depthLayer,
              fingerprint: extractFingerprint(d.fen, pv),
              analysisDepth: deep.lines[0]?.depth ?? (isSteelman ? preset.steelmanDepth : preset.refineDepth),
              ...(deepLines.length > 0 ? { precomputedLines: deepLines } : {}),
              ...d.clockFields,
            };

            // Kick off Maia-2 co-analysis in parallel on its dedicated ONNX worker
            if (maiaAvailable) {
              const p = (async () => {
                try {
                  const activePred = await maiaEngine.predict(moment.fen, normElo, normElo);
                  const playedPred =
                    moment.lens === 'ROLE_REVERSAL' && moment.fenBefore
                      ? await maiaEngine.predict(moment.fenBefore, normElo, normElo)
                      : null;
                  if (!activePred) return undefined;
                  return classifyMaiaMomentInsight({
                    elo: normElo,
                    bestUci: pv[0] ?? '',
                    playedUci:
                      moment.lens === 'STEELMAN_DUEL' || !moment.userPlayedUci
                        ? undefined
                        : moment.userPlayedUci,
                    activeMoves: activePred.moves,
                    playedContextMoves: playedPred?.moves,
                    topEngineLines: deepLines,
                  });
                } catch {
                  return undefined;
                }
              })();
              maiaPromises.set(moment.id, p);
            }

            built.push(moment);
          }
          return built;
        }),
        signal
      );

      for (const arr of refinedArrays) {
        gameMoments.push(...arr);
      }
    }

    // Surgical MultiPV=2 check ONLY on up to 2 OVERTHINK plies in games that later hit time trouble
    if (hadLateTimeTrouble && clockSummary.overthinkPlies.length > 0 && !signal?.aborted) {
      const candidates = clockSummary.overthinkPlies
        .filter((p) => p >= startPly && p < history.length)
        .slice(0, 2);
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
            const pv = multi.lines[0].pv.slice(0, 4);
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
                analysisDepth: multi.lines[0].depth,
                precomputedLines: toPrecomputedLines(multi.lines, preset.maxPvPlies),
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

    // Wait for Maia-2 insights before diversity selection so human-relevance weighting applies
    if (maiaPromises.size > 0) {
      await Promise.all(
        gameMoments.map(async (m) => {
          const p = maiaPromises.get(m.id);
          if (!p) return;
          const insight = await p;
          if (insight) m.maiaInsight = insight;
        })
      );
    }

    // Guarantee at least 1 moment per game (dissect fallback deeply too!)
    if (gameMoments.length === 0 && biggestFallback) {
      const deepFb = await dissectPositionDeep(biggestFallback.fen, { mode, signal }).catch(
        (err) => {
          if (err instanceof DOMException && err.name === 'AbortError') throw err;
          return null;
        }
      );
      const pv =
        deepFb?.bestPvUci && deepFb.bestPvUci.length > 0
          ? deepFb.bestPvUci
          : (biggestFallback.scanEval.lines[0]?.pv.slice(0, preset.maxPvPlies) ?? []);
      if (pv.length > 0) {
        const causal = analyzeCausalDiff(biggestFallback.fen, biggestFallback.userPlayedUci, pv);
        const diag = buildDiagnostic(biggestFallback.fen);
        gameMoments.push({
          id: biggestFallback.id,
          gameId: game.id,
          moveNumber: biggestFallback.moveNumber,
          fen: biggestFallback.fen,
          ...(biggestFallback.fenBefore ? { fenBefore: biggestFallback.fenBefore } : {}),
          lens: biggestFallback.lens,
          sideToPlay: biggestFallback.sideToPlay,
          userPlayedUci: biggestFallback.userPlayedUci,
          ...(biggestFallback.playedMoveSan ? { playedMoveSan: biggestFallback.playedMoveSan } : {}),
          bestPvUci: pv,
          winDropPct: biggestFallback.winDropPct,
          causalSummary: biggestFallback.causalSummary,
          causalAnalysis: causal,
          diagnosticPrompt: diag.prompt,
          diagnosticTargetSquares: diag.squares,
          solved: false,
          attempts: 0,
          due: Date.now(),
          depthLayer: depthRec.depthLayer,
          fingerprint: extractFingerprint(biggestFallback.fen, pv),
          analysisDepth: deepFb?.depth ?? biggestFallback.scanEval.lines[0]?.depth,
          ...(deepFb?.precomputedLines.length ? { precomputedLines: deepFb.precomputedLines } : {}),
          ...(deepFb && Object.keys(deepFb.precomputedBranches).length > 0
            ? { precomputedBranches: deepFb.precomputedBranches }
            : {}),
          ...biggestFallback.clockFields,
        });
      }
    }

    // Prioritize diverse lenses, Fractal Depth, and Maia practical relevance, plus up to 1 quiet decoy per game
    const tacticalLimit = quietCandidate && gameMoments.length >= 1 ? 3 : 4;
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

    // Precompute ply+2 variation branch tree on selected moments only (saves huge scan time!)
    const branchJobs: Array<{ moment: MomentRecord; branchFen: string }> = [];
    for (const m of selected) {
      if (m.precomputedBranches && Object.keys(m.precomputedBranches).length > 0) continue;
      if (!m.precomputedLines || m.precomputedLines.length === 0) continue;
      const bFens = collectBranchFens(m.fen, m.precomputedLines, m.lens === 'STEELMAN_DUEL');
      for (const bf of bFens) {
        branchJobs.push({ moment: m, branchFen: bf });
      }
    }
    if (branchJobs.length > 0 && !signal?.aborted) {
      const jobChunks = splitIntoChunks(branchJobs, poolWidth);
      let doneBranches = 0;
      await runAnalyzeChunks(
        jobChunks.map((chunk) => async (slot) => {
          for (const job of chunk) {
            if (signal?.aborted) {
              throw new DOMException('Scan cancelled', 'AbortError');
            }
            try {
              const br = await slot.analyze(job.branchFen, {
                depth: preset.branchDepth,
                multiPv: preset.branchMultiPv,
                movetime: preset.branchMovetime,
                signal,
              });
              const brLines = toPrecomputedLines(br.lines, preset.maxPvPlies);
              if (brLines.length > 0) {
                if (!job.moment.precomputedBranches) {
                  job.moment.precomputedBranches = {};
                }
                job.moment.precomputedBranches[normalizeEngineFen(job.branchFen)] = {
                  depth: brLines[0].depth,
                  lines: brLines,
                };
              }
            } catch (err) {
              if (err instanceof DOMException && err.name === 'AbortError') throw err;
            }
            doneBranches++;
            onProgress?.({
              gameIndex: gIdx + 1,
              totalGames: games.length,
              ply: doneBranches,
              totalPlies: branchJobs.length,
              status: `Pass 2/2 · Branch trees · Game ${gIdx + 1}/${games.length} · ${doneBranches}/${branchJobs.length}`,
            });
          }
        }),
        signal
      );
    }

    // Preserve solved/attempts/failureMode from previous scan before replacing moments for this game
    const prevById = new Map<string, MomentRecord>();
    const prevByFallback = new Map<string, MomentRecord>();
    const prevByNorm = new Map<string, MomentRecord>();
    if (typeof db.moments.where === 'function') {
      const query = db.moments.where('gameId').equals(game.id);
      if (typeof query.toArray === 'function') {
        const prevList = await query.toArray();
        for (const prev of prevList) {
          prevById.set(prev.id, prev);
          prevByFallback.set(`${prev.lens}|${prev.moveNumber}|${prev.fen}`, prev);
          prevByNorm.set(`${prev.lens}|${normalizeEngineFen(prev.fen)}`, prev);
        }
      }
      await query.delete();
    }

    for (const m of selected) {
      const prev =
        prevById.get(m.id) ??
        prevByFallback.get(`${m.lens}|${m.moveNumber}|${m.fen}`) ??
        prevByNorm.get(`${m.lens}|${normalizeEngineFen(m.fen)}`);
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

    const plyWinProbs: number[] = [];
    for (let p = 0; p <= history.length; p++) {
      const ev = evalCache.get(p);
      const wProb = ev ? resolveUserWinProb(fens[p], ev, 'w') : null;
      plyWinProbs.push(Math.round((wProb ?? 50) * 100) / 100);
    }

    const startFenParts = fens[0].trim().split(/\s+/);
    const isStandardMove1Start =
      startFenParts[0] === 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR' &&
      startFenParts[5] === '1';
    const openingReport = isStandardMove1Start
      ? computeGameOpeningReport(plyWinProbs, game.userColor, 12)
      : null;

    await db.games.update(game.id, {
      analyzed: true,
      analysisDepth: preset.refineDepth,
      analysisVersion: ANALYSIS_VERSION,
      ...(peakWinPly >= 0 ? { peakWinProb: Math.round(peakWinProb) } : {}),
      ...(minWinProb < 100 ? { minWinProb: Math.round(minWinProb) } : {}),
      ...(clockSummary.move15ClockPct !== null ? { move15ClockPct: clockSummary.move15ClockPct } : {}),
      blunderCount,
      cascadeBlunders,
      phaseBlunders,
      plyWinProbs,
      ...(openingReport ? { openingReport } : {}),
    });
  }

  return allExtracted;
}

function maiaPriorityBoost(tag?: MaiaMomentTag): number {
  if (tag === 'COMMON_TRAP') return 6;
  if (tag === 'FINDABLE_TACTIC') return 4;
  if (tag === 'ENGINE_ONLY') return -6;
  return 0;
}

function lensPriorityBoost(lens: AutopsyLens, depthLayer: 1 | 2 | 3 | 4): number {
  if (lens === 'QUIET_IMPROVEMENT' || lens === 'TIME_BLEED') return 0;
  if (depthLayer === 1) {
    return lens === 'ROLE_REVERSAL' ? 12 : lens === 'MISSED_PUNISHMENT' ? 8 : 0;
  }
  if (depthLayer === 2) {
    return lens === 'INITIATIVE_DROP' ? 12 : lens === 'MISSED_PUNISHMENT' ? 8 : 2;
  }
  return lens === 'STEELMAN_DUEL' ? 15 : lens === 'INITIATIVE_DROP' ? 10 : 0;
}

function pickDiverseTopMoments(
  moments: MomentRecord[],
  limit: number,
  depthLayer: 1 | 2 | 3 | 4
): MomentRecord[] {
  const score = (m: MomentRecord) =>
    m.winDropPct + lensPriorityBoost(m.lens, depthLayer) + maiaPriorityBoost(m.maiaInsight?.tag);

  const sorted = [...moments].sort((a, b) => score(b) - score(a));
  const picked: MomentRecord[] = [];
  const usedLenses = new Set<AutopsyLens>();

  for (const m of sorted) {
    if (picked.length >= limit) break;
    if (!usedLenses.has(m.lens)) {
      picked.push(m);
      usedLenses.add(m.lens);
    }
  }
  for (const m of sorted) {
    if (picked.length >= limit) break;
    if (!picked.some((p) => p.id === m.id)) {
      picked.push(m);
    }
  }
  return picked;
}
