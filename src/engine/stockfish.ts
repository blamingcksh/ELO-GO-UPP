import type { Color, EngineWorkersPref } from '../types';
import {
  getCachedAnalysis,
  makeCacheKey,
  putCachedAnalysis,
} from './positionCache';

export interface EngineLine {
  multipv: number;
  depth: number;
  scoreCp: number;
  mate: number | null;
  wdl?: [number, number, number];
  pv: string[];
  /** Win probability [0..100] from the side-to-move's POV */
  winProbStm: number;
}

export interface AnalysisResult {
  bestMove: string;
  lines: EngineLine[];
}

export interface AnalyzeOpts {
  depth?: number;
  multiPv?: number;
  movetime?: number;
  is960?: boolean;
  signal?: AbortSignal;
  onProgress?: (lines: EngineLine[], depth: number) => void;
  bypassCache?: boolean;
}

export interface PoolAnalyzeHandle {
  analyze: (fen: string, opts?: AnalyzeOpts) => Promise<AnalysisResult>;
}

export type EngineState = 'idle' | 'booting' | 'ready' | 'analyzing' | 'error';

/**
 * Builds the UCI `go` command honoring both depth and movetime budgets when set.
 */
export function buildGoCommand(opts: { depth?: number; movetime?: number }): string {
  const hasDepth = typeof opts.depth === 'number' && opts.depth > 0;
  const hasMovetime = typeof opts.movetime === 'number' && opts.movetime > 0;
  if (hasDepth && hasMovetime) {
    return `go depth ${opts.depth} movetime ${opts.movetime}`;
  }
  if (hasMovetime) {
    return `go movetime ${opts.movetime}`;
  }
  return `go depth ${hasDepth ? opts.depth : 12}`;
}

/**
 * Standard Lichess logistic Win% curve from centipawns (STM POV).
 */
export function cpToWinProb(cp: number): number {
  const clamped = Math.max(-4000, Math.min(4000, cp));
  return 100 / (1 + Math.exp(-0.00368208 * clamped));
}

export function mateToWinProb(mate: number): number {
  if (mate > 0) return 99.9;
  if (mate < 0) return 0.1;
  return 50;
}

/**
 * Converts a side-to-move line evaluation into `targetColor`'s Win% [0..100].
 * Stockfish ALWAYS reports score/WDL from the POV of `fenTurn` (side to move).
 */
export function winProbForColor(
  line: Pick<EngineLine, 'winProbStm'>,
  fenTurn: Color,
  targetColor: Color
): number {
  return fenTurn === targetColor ? line.winProbStm : 100 - line.winProbStm;
}

/**
 * Converts a side-to-move centipawn score into `targetColor`'s centipawn POV.
 */
export function scoreCpForColor(
  line: Pick<EngineLine, 'scoreCp' | 'mate'>,
  fenTurn: Color,
  targetColor: Color
): number {
  const stmCp =
    line.mate !== null ? (line.mate > 0 ? 10000 - line.mate * 10 : -10000 - line.mate * 10) : line.scoreCp;
  return fenTurn === targetColor ? stmCp : -stmCp;
}

interface DetailedInfoLine {
  line: EngineLine;
  bound: 'exact' | 'lower' | 'upper';
}

function parseInfoLineDetailed(raw: string): DetailedInfoLine | null {
  if (!raw.startsWith('info ') || !raw.includes(' pv ')) return null;

  const tokens = raw.trim().split(/\s+/);
  let bound: 'exact' | 'lower' | 'upper' = 'exact';
  let depth = 0;
  let multipv = 1;
  let scoreCp = 0;
  let mate: number | null = null;
  let wdl: [number, number, number] | undefined;
  let pv: string[] = [];

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === 'lowerbound') {
      bound = 'lower';
    } else if (tok === 'upperbound') {
      bound = 'upper';
    } else if (tok === 'depth' && i + 1 < tokens.length) {
      depth = parseInt(tokens[++i], 10) || 0;
    } else if (tok === 'multipv' && i + 1 < tokens.length) {
      multipv = parseInt(tokens[++i], 10) || 1;
    } else if (tok === 'score' && i + 2 < tokens.length) {
      const kind = tokens[++i];
      const val = parseInt(tokens[++i], 10) || 0;
      if (kind === 'cp') {
        scoreCp = val;
        mate = null;
      } else if (kind === 'mate') {
        mate = val;
        scoreCp = val > 0 ? 10000 : -10000;
      }
    } else if (tok === 'wdl' && i + 3 < tokens.length) {
      const w = parseInt(tokens[++i], 10) || 0;
      const d = parseInt(tokens[++i], 10) || 0;
      const l = parseInt(tokens[++i], 10) || 0;
      wdl = [w, d, l];
    } else if (tok === 'pv') {
      pv = tokens.slice(i + 1);
      break;
    }
  }

  if (pv.length === 0) return null;

  let winProbStm: number;
  if (mate !== null) {
    winProbStm = mateToWinProb(mate);
  } else if (wdl && wdl[0] + wdl[1] + wdl[2] > 0) {
    const total = wdl[0] + wdl[1] + wdl[2];
    winProbStm = ((wdl[0] + 0.5 * wdl[1]) / total) * 100;
  } else {
    winProbStm = cpToWinProb(scoreCp);
  }

  return {
    line: { multipv, depth, scoreCp, mate, wdl, pv, winProbStm },
    bound,
  };
}

export function parseInfoLine(raw: string): EngineLine | null {
  const detailed = parseInfoLineDetailed(raw);
  if (!detailed || detailed.bound !== 'exact') return null;
  return detailed.line;
}

function lineSortScore(line: EngineLine): number {
  if (line.mate !== null) {
    return line.mate > 0 ? 1_000_000 - line.mate * 100 : -1_000_000 - line.mate * 100;
  }
  return line.scoreCp;
}

function dedupeAndRankLines(lines: EngineLine[], limit: number): EngineLine[] {
  const seenMoves = new Set<string>();
  const unique: EngineLine[] = [];
  const sorted = [...lines].sort((a, b) => lineSortScore(b) - lineSortScore(a) || b.depth - a.depth);
  for (const line of sorted) {
    const first = line.pv[0];
    if (!first || seenMoves.has(first)) continue;
    seenMoves.add(first);
    unique.push({ ...line, multipv: unique.length + 1 });
    if (unique.length >= limit) break;
  }
  return unique;
}

/**
 * Selects a depth-consistent, duplicate-free MultiPV list from collected exact & bound info lines.
 */
export function selectConsistentMultiPvLines(
  exactByDepth: Map<number, Map<number, EngineLine>>,
  boundFallbackByPv: Map<number, EngineLine>,
  requestedMultiPv: number
): EngineLine[] {
  const limit = Math.max(1, requestedMultiPv);
  const depthsDesc = Array.from(exactByDepth.keys()).sort((a, b) => b - a);

  // 1. Prefer the highest depth that has a complete exact MultiPV snapshot
  for (const d of depthsDesc) {
    const byPv = exactByDepth.get(d);
    if (!byPv || byPv.size === 0) continue;
    if (byPv.size >= limit) {
      const sorted = Array.from(byPv.values()).sort((a, b) => a.multipv - b.multipv);
      const seen = new Set<string>();
      const out: EngineLine[] = [];
      for (const line of sorted) {
        const first = line.pv[0];
        if (!first || seen.has(first)) continue;
        seen.add(first);
        out.push({ ...line, multipv: out.length + 1 });
      }
      if (out.length > 0) return out.slice(0, limit);
    }
  }

  // 2. Otherwise take highest depth's exact lines and fill missing slots from lower depths without duplicating pv[0]
  if (depthsDesc.length > 0) {
    const merged: EngineLine[] = [];
    const seenMoves = new Set<string>();
    for (const d of depthsDesc) {
      const byPv = exactByDepth.get(d);
      if (!byPv) continue;
      const sorted = Array.from(byPv.values()).sort((a, b) => a.multipv - b.multipv);
      for (const line of sorted) {
        const first = line.pv[0];
        if (!first || seenMoves.has(first)) continue;
        seenMoves.add(first);
        merged.push(line);
        if (merged.length >= limit) break;
      }
      if (merged.length >= limit) break;
    }
    if (merged.length > 0) {
      return dedupeAndRankLines(merged, limit);
    }
  }

  // 3. Last-resort fallback: use bound lines so fast cutoffs never return empty lines: []
  if (boundFallbackByPv.size > 0) {
    return dedupeAndRankLines(Array.from(boundFallbackByPv.values()), limit);
  }

  return [];
}

export interface StockfishStrengthConfig {
  limitStrength: boolean;
  uciElo?: number;
  skillLevel: number;
}

/**
 * Maps a target sparring rating onto Stockfish 18's UCI_LimitStrength / UCI_Elo / Skill Level options.
 * Below 1320 (Stockfish's UCI_Elo floor), disables UCI_LimitStrength and maps linearly to Skill Level 0..6.
 */
export function computeStockfishStrengthConfig(targetElo?: number): StockfishStrengthConfig {
  if (typeof targetElo !== 'number' || !Number.isFinite(targetElo)) {
    return { limitStrength: false, skillLevel: 20 };
  }
  const elo = Math.round(targetElo);
  if (elo >= 1320) {
    return {
      limitStrength: true,
      uciElo: Math.min(3190, elo),
      skillLevel: 20,
    };
  }
  const clamped = Math.max(600, elo);
  const ratio = (clamped - 600) / (1319 - 600);
  const skillLevel = Math.max(0, Math.min(6, Math.round(ratio * 6)));
  return {
    limitStrength: false,
    skillLevel,
  };
}

class StockfishWorkerSlot {
  private worker: Worker | null = null;
  private initPromise: Promise<void> | null = null;
  private state: EngineState = 'idle';
  private queue: Promise<unknown> = Promise.resolve();
  private activeHandler: ((line: string) => void) | null = null;
  private activeReject: ((err: Error) => void) | null = null;
  private activeCleanup: (() => void) | null = null;
  private current960 = false;
  private limitedStrength = false;
  private lastUciElo: number | null = null;
  private lastSkillLevel = 20;
  private lastMultiPv = 1;
  private activeTasks = 0;

  constructor(
    private readonly hashMb: number,
    private readonly onStateChangeCb?: (state: EngineState, msg?: string) => void
  ) {}

  getState(): EngineState {
    return this.state;
  }

  isBusy(): boolean {
    return this.activeTasks > 0 || this.state === 'analyzing';
  }

  isAlive(): boolean {
    return this.worker !== null && this.state !== 'error';
  }

  private setState(next: EngineState, msg?: string) {
    this.state = next;
    this.onStateChangeCb?.(next, msg);
  }

  private ensureStandardStrength(worker: Worker): void {
    if (!this.limitedStrength && this.lastSkillLevel === 20 && this.lastUciElo === null) return;
    worker.postMessage('setoption name UCI_LimitStrength value false');
    worker.postMessage('setoption name Skill Level value 20');
    this.limitedStrength = false;
    this.lastUciElo = null;
    this.lastSkillLevel = 20;
  }

  async init(): Promise<void> {
    if (this.worker && this.state !== 'error' && this.initPromise) {
      return this.initPromise;
    }

    this.setState('booting');
    this.initPromise = new Promise<void>((resolve, reject) => {
      try {
        const workerUrl = new URL(
          `${import.meta.env.BASE_URL}stockfish/stockfish.js`,
          window.location.href
        ).href;
        const worker = new Worker(workerUrl, { type: 'classic' });
        this.worker = worker;

        let uciOk = false;
        const timeout = window.setTimeout(() => {
          this.setState('error', 'Stockfish WASM initialization timed out');
          reject(new Error('Stockfish WASM initialization timed out'));
        }, 20000);

        worker.onerror = (err) => {
          window.clearTimeout(timeout);
          const msg = err.message || 'Stockfish worker error';
          if (uciOk && this.state !== 'booting') {
            const rej = this.activeReject;
            const cln = this.activeCleanup;
            this.activeReject = null;
            this.activeCleanup = null;
            cln?.();
            this.resetWorker(msg);
            rej?.(new Error(msg));
            return;
          }
          this.setState('error', msg);
          reject(new Error(msg));
        };

        worker.onmessage = (ev: MessageEvent<unknown>) => {
          const line = typeof ev.data === 'string' ? ev.data : String(ev.data ?? '');
          if (!uciOk) {
            if (line === 'uciok') {
              uciOk = true;
              worker.postMessage('setoption name UCI_ShowWDL value true');
              worker.postMessage('setoption name Threads value 1');
              worker.postMessage(`setoption name Hash value ${this.hashMb}`);
              worker.postMessage('isready');
            }
            return;
          }

          if (line === 'readyok' && this.state === 'booting') {
            window.clearTimeout(timeout);
            this.setState('ready');
            resolve();
            return;
          }

          if (this.activeHandler) {
            this.activeHandler(line);
          }
        };

        worker.postMessage('uci');
      } catch (err) {
        this.setState('error', err instanceof Error ? err.message : String(err));
        reject(err);
      }
    });

    return this.initPromise;
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    this.activeTasks++;
    const run = this.queue.then(fn, fn).finally(() => {
      this.activeTasks = Math.max(0, this.activeTasks - 1);
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  resetWorker(errorMsg?: string): void {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore termination errors
      }
    }
    this.worker = null;
    this.initPromise = null;
    this.activeHandler = null;
    this.activeReject = null;
    this.activeCleanup = null;
    this.current960 = false;
    this.limitedStrength = false;
    this.lastUciElo = null;
    this.lastSkillLevel = 20;
    this.lastMultiPv = 1;
    if (errorMsg) {
      this.setState('error', errorMsg);
    } else {
      this.setState('idle');
    }
  }

  async ping(timeoutMs = 2000): Promise<boolean> {
    if (!this.worker || this.state === 'error' || this.state === 'idle') return false;
    return this.enqueue(
      () =>
        new Promise<boolean>((resolve) => {
          const worker = this.worker;
          if (!worker) return resolve(false);
          let settled = false;
          const timer = window.setTimeout(() => {
            if (!settled) {
              settled = true;
              this.activeHandler = null;
              this.resetWorker();
              this.init().catch(() => undefined);
              resolve(false);
            }
          }, timeoutMs);
          this.activeHandler = (line) => {
            if (line === 'readyok' && !settled) {
              settled = true;
              window.clearTimeout(timer);
              this.activeHandler = null;
              resolve(true);
            }
          };
          try {
            worker.postMessage('isready');
          } catch {
            if (!settled) {
              settled = true;
              window.clearTimeout(timer);
              this.activeHandler = null;
              this.resetWorker();
              resolve(false);
            }
          }
        })
    );
  }

  async setChess960(enabled: boolean): Promise<void> {
    await this.init();
    return this.enqueue(
      () =>
        new Promise<void>((resolve) => {
          if (!this.worker) return resolve();
          if (enabled === this.current960) return resolve();
          this.current960 = enabled;
          let settled = false;
          const timer = window.setTimeout(() => {
            if (!settled) {
              settled = true;
              this.activeHandler = null;
              this.resetWorker('Worker timed out switching mode');
              resolve();
            }
          }, 5000);
          this.activeHandler = (line) => {
            if (line === 'readyok' && !settled) {
              settled = true;
              window.clearTimeout(timer);
              this.activeHandler = null;
              resolve();
            }
          };
          this.worker.postMessage(`setoption name UCI_Chess960 value ${enabled ? 'true' : 'false'}`);
          this.worker.postMessage('ucinewgame');
          this.worker.postMessage('isready');
        })
    );
  }

  async analyze(fen: string, opts: AnalyzeOpts = {}): Promise<AnalysisResult> {
    if (opts.signal?.aborted) {
      throw new DOMException('Analysis aborted', 'AbortError');
    }
    await this.init();
    const depth = opts.depth ?? 14;
    const multiPv = Math.max(1, opts.multiPv ?? 1);
    const movetime = opts.movetime;
    const want960 = opts.is960 ?? false;
    const signal = opts.signal;
    const onProgress = opts.onProgress;

    return this.enqueue(async () => {
      if (signal?.aborted) {
        throw new DOMException('Analysis aborted', 'AbortError');
      }
      if (!this.worker || this.state === 'error') {
        await this.init();
      }
      return new Promise<AnalysisResult>((resolve, reject) => {
        if (signal?.aborted) {
          reject(new DOMException('Analysis aborted', 'AbortError'));
          return;
        }
        const worker = this.worker;
        if (!worker) {
          reject(new Error('Stockfish worker unavailable'));
          return;
        }

        this.setState('analyzing');
        const exactByDepth = new Map<number, Map<number, EngineLine>>();
        const boundFallbackByPv = new Map<number, EngineLine>();
        let lastEmittedDepth = 0;
        let settled = false;
        let aborted = false;

        const cleanup = () => {
          window.clearTimeout(safetyTimer);
          window.clearTimeout(hardTimer);
          if (abortFallbackTimer !== null) window.clearTimeout(abortFallbackTimer);
          if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
          }
          if (this.activeCleanup === cleanup) this.activeCleanup = null;
          if (this.activeReject === reject) this.activeReject = null;
        };

        let abortFallbackTimer: number | null = null;
        this.activeCleanup = cleanup;
        this.activeReject = reject;

        const onAbort = () => {
          if (settled || aborted) return;
          aborted = true;
          try {
            worker.postMessage('stop');
          } catch {
            // ignore
          }
          abortFallbackTimer = window.setTimeout(() => {
            if (!settled) {
              settled = true;
              cleanup();
              this.resetWorker();
              reject(new DOMException('Analysis aborted', 'AbortError'));
            }
          }, 600);
        };

        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }

        const safetyMs = (movetime ?? 8000) + 4500;
        const safetyTimer = window.setTimeout(() => {
          if (!settled) {
            try {
              worker.postMessage('stop');
            } catch {
              // ignore
            }
          }
        }, safetyMs);

        const hardTimer = window.setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            const errMsg = 'Stockfish worker stopped responding';
            this.resetWorker(errMsg);
            reject(new Error(errMsg));
          }
        }, safetyMs + 2000);

        this.activeHandler = (raw) => {
          if (raw.startsWith('info ')) {
            const parsed = parseInfoLineDetailed(raw);
            if (parsed) {
              const { line, bound } = parsed;
              if (bound === 'exact') {
                let byPv = exactByDepth.get(line.depth);
                if (!byPv) {
                  byPv = new Map<number, EngineLine>();
                  exactByDepth.set(line.depth, byPv);
                }
                const prev = byPv.get(line.multipv);
                if (!prev || line.pv.length >= prev.pv.length) {
                  byPv.set(line.multipv, line);
                }
                if (
                  onProgress &&
                  !aborted &&
                  line.depth >= 6 &&
                  line.depth > lastEmittedDepth &&
                  byPv.size >= multiPv
                ) {
                  lastEmittedDepth = line.depth;
                  const snap = selectConsistentMultiPvLines(exactByDepth, boundFallbackByPv, multiPv);
                  if (snap.length > 0) {
                    onProgress(snap, line.depth);
                  }
                }
              } else {
                const prev = boundFallbackByPv.get(line.multipv);
                if (!prev || line.depth > prev.depth || (line.depth === prev.depth && line.pv.length >= prev.pv.length)) {
                  boundFallbackByPv.set(line.multipv, line);
                }
              }
            }
          } else if (raw.startsWith('bestmove ')) {
            if (settled) return;
            settled = true;
            cleanup();
            this.activeHandler = null;
            this.setState('ready');
            if (aborted || signal?.aborted) {
              reject(new DOMException('Analysis aborted', 'AbortError'));
              return;
            }
            const parts = raw.trim().split(/\s+/);
            const bestMove = parts[1] && parts[1] !== '(none)' ? parts[1] : '';
            const lines = selectConsistentMultiPvLines(exactByDepth, boundFallbackByPv, multiPv);
            const result: AnalysisResult = {
              bestMove: bestMove || lines[0]?.pv[0] || '',
              lines,
            };
            putCachedAnalysis(fen, result, { is960: want960, requestedMultiPv: multiPv });
            resolve(result);
          }
        };

        if (want960 !== this.current960) {
          worker.postMessage(`setoption name UCI_Chess960 value ${want960 ? 'true' : 'false'}`);
          worker.postMessage('ucinewgame');
          this.current960 = want960;
        }
        this.ensureStandardStrength(worker);
        if (multiPv !== this.lastMultiPv) {
          worker.postMessage(`setoption name MultiPV value ${multiPv}`);
          this.lastMultiPv = multiPv;
        }
        worker.postMessage(`position fen ${fen}`);
        worker.postMessage(buildGoCommand({ depth, movetime }));
      });
    });
  }

  async getSparringMove(
    fen: string,
    opts: { targetElo?: number; movetime?: number; depth?: number; is960?: boolean; signal?: AbortSignal } = {}
  ): Promise<string> {
    if (opts.signal?.aborted) {
      throw new DOMException('Analysis aborted', 'AbortError');
    }
    await this.init();
    const movetime = opts.movetime ?? 250;
    const depth = opts.depth !== undefined ? Math.min(10, opts.depth) : undefined;
    const want960 = opts.is960 ?? false;
    const signal = opts.signal;
    const strength = computeStockfishStrengthConfig(opts.targetElo);

    return this.enqueue(async () => {
      if (signal?.aborted) {
        throw new DOMException('Analysis aborted', 'AbortError');
      }
      if (!this.worker || this.state === 'error') {
        await this.init();
      }
      return new Promise<string>((resolve, reject) => {
        const worker = this.worker;
        if (!worker) {
          reject(new Error('Stockfish worker unavailable'));
          return;
        }
        this.setState('analyzing');
        let settled = false;
        let aborted = false;

        const cleanup = () => {
          window.clearTimeout(safetyTimer);
          window.clearTimeout(hardTimer);
          if (abortFallbackTimer !== null) window.clearTimeout(abortFallbackTimer);
          if (signal && onAbort) signal.removeEventListener('abort', onAbort);
          if (this.activeCleanup === cleanup) this.activeCleanup = null;
          if (this.activeReject === reject) this.activeReject = null;
        };

        let abortFallbackTimer: number | null = null;
        this.activeCleanup = cleanup;
        this.activeReject = reject;

        const onAbort = () => {
          if (settled || aborted) return;
          aborted = true;
          try {
            worker.postMessage('stop');
          } catch {
            // ignore
          }
          abortFallbackTimer = window.setTimeout(() => {
            if (!settled) {
              settled = true;
              cleanup();
              this.resetWorker();
              reject(new DOMException('Analysis aborted', 'AbortError'));
            }
          }, 600);
        };

        if (signal) signal.addEventListener('abort', onAbort, { once: true });

        const safetyMs = Math.max(movetime, 1000) + 1500;
        const safetyTimer = window.setTimeout(() => {
          if (!settled) {
            try {
              worker.postMessage('stop');
            } catch {
              // ignore
            }
          }
        }, safetyMs);

        const hardTimer = window.setTimeout(() => {
          if (!settled) {
            settled = true;
            cleanup();
            const errMsg = 'Stockfish sparring worker stopped responding';
            this.resetWorker(errMsg);
            reject(new Error(errMsg));
          }
        }, safetyMs + 1500);

        this.activeHandler = (raw) => {
          if (raw.startsWith('bestmove ')) {
            if (settled) return;
            settled = true;
            cleanup();
            this.activeHandler = null;
            this.setState('ready');
            if (aborted || signal?.aborted) {
              reject(new DOMException('Analysis aborted', 'AbortError'));
              return;
            }
            const parts = raw.trim().split(/\s+/);
            const bestMove = parts[1] && parts[1] !== '(none)' ? parts[1] : '';
            resolve(bestMove);
          }
        };

        if (want960 !== this.current960) {
          worker.postMessage(`setoption name UCI_Chess960 value ${want960 ? 'true' : 'false'}`);
          worker.postMessage('ucinewgame');
          this.current960 = want960;
        }
        if (strength.limitStrength && strength.uciElo !== undefined) {
          if (!this.limitedStrength || this.lastUciElo !== strength.uciElo || this.lastSkillLevel !== 20) {
            worker.postMessage('setoption name UCI_LimitStrength value true');
            worker.postMessage(`setoption name UCI_Elo value ${strength.uciElo}`);
            worker.postMessage('setoption name Skill Level value 20');
            this.limitedStrength = true;
            this.lastUciElo = strength.uciElo;
            this.lastSkillLevel = 20;
          }
        } else if (typeof opts.targetElo === 'number') {
          if (this.lastUciElo !== null || this.lastSkillLevel !== strength.skillLevel) {
            worker.postMessage('setoption name UCI_LimitStrength value false');
            worker.postMessage(`setoption name Skill Level value ${strength.skillLevel}`);
            this.limitedStrength = strength.skillLevel < 20;
            this.lastUciElo = null;
            this.lastSkillLevel = strength.skillLevel;
          }
        } else {
          this.ensureStandardStrength(worker);
        }
        if (this.lastMultiPv !== 1) {
          worker.postMessage('setoption name MultiPV value 1');
          this.lastMultiPv = 1;
        }
        worker.postMessage(`position fen ${fen}`);
        worker.postMessage(buildGoCommand({ depth, movetime }));
      });
    });
  }

  stop(): void {
    if (this.worker && this.state === 'analyzing') {
      this.worker.postMessage('stop');
    }
  }
}

const WORKERS_PREF_KEY = 'elo_go_upp_sf_workers';

function readWorkerPref(): EngineWorkersPref {
  try {
    const raw = localStorage.getItem(WORKERS_PREF_KEY);
    if (raw === '2' || raw === '3' || raw === '4' || raw === '6') {
      return Number(raw) as EngineWorkersPref;
    }
    return 'auto';
  } catch {
    return 'auto';
  }
}

function writeWorkerPref(pref: EngineWorkersPref): void {
  try {
    localStorage.setItem(WORKERS_PREF_KEY, String(pref));
  } catch {
    // ignore storage errors
  }
}

export function isConstrainedMobileDevice(ua?: string, maxTouchPoints?: number): boolean {
  const agent = ua ?? (typeof navigator !== 'undefined' ? navigator.userAgent : '');
  const touch =
    maxTouchPoints ?? (typeof navigator !== 'undefined' ? navigator.maxTouchPoints : 0);
  if (/iPhone|iPad|iPod|Android/i.test(agent)) return true;
  // iPadOS Safari reports a desktop Macintosh UA with multi-touch support
  if (/Macintosh/i.test(agent) && touch > 1) return true;
  return false;
}

export interface PoolWorkerConfig {
  poolWorkers: number;
  poolHashMb: number;
  interactiveHashMb: number;
  idleTimeoutMs: number;
}

export function resolvePoolWorkerConfig(params: {
  pref?: EngineWorkersPref;
  hardwareConcurrency?: number;
  isMobile?: boolean;
}): PoolWorkerConfig {
  const pref = params.pref ?? 'auto';
  const isMobile = params.isMobile ?? isConstrainedMobileDevice();
  const hw = params.hardwareConcurrency ?? (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 4);

  const poolWorkers =
    typeof pref === 'number'
      ? pref
      : isMobile
        ? 3
        : Math.min(4, Math.max(2, Math.floor((hw || 4) * 0.75)));

  const interactiveHashMb = isMobile ? 32 : 64;
  const poolHashMb = isMobile || poolWorkers >= 3 ? 16 : 32;
  const idleTimeoutMs = isMobile ? 20_000 : 60_000;

  return { poolWorkers, poolHashMb, interactiveHashMb, idleTimeoutMs };
}

export function getPoolConcurrency(): number {
  return resolvePoolWorkerConfig({ pref: stockfish.getWorkerCountPref() }).poolWorkers;
}

class StockfishEngine {
  private interactive: StockfishWorkerSlot;
  private poolWorkers: StockfishWorkerSlot[] = [];
  private poolHashMb = 16;
  private workerPref: EngineWorkersPref = readWorkerPref();
  private activePoolOps = 0;
  private idleTimer: number | null = null;
  private stateListeners = new Set<(state: EngineState, msg?: string) => void>();
  private inFlight = new Map<string, Promise<AnalysisResult>>();
  private visibilityBound = false;

  constructor() {
    const cfg = resolvePoolWorkerConfig({ pref: this.workerPref });
    this.poolHashMb = cfg.poolHashMb;
    this.interactive = new StockfishWorkerSlot(cfg.interactiveHashMb, (next, msg) => {
      for (const cb of this.stateListeners) cb(next, msg);
    });
    this.bindVisibilityRecovery();
  }

  getWorkerCountPref(): EngineWorkersPref {
    return this.workerPref;
  }

  setWorkerCountPref(pref: EngineWorkersPref): void {
    this.workerPref = pref;
    writeWorkerPref(pref);
    const cfg = resolvePoolWorkerConfig({ pref });
    if (this.activePoolOps === 0 && this.poolWorkers.length > 0) {
      if (cfg.poolHashMb !== this.poolHashMb) {
        for (const slot of this.poolWorkers) slot.resetWorker();
        this.poolWorkers = [];
      } else if (this.poolWorkers.length > cfg.poolWorkers) {
        const extra = this.poolWorkers.splice(cfg.poolWorkers);
        for (const slot of extra) slot.resetWorker();
      }
    }
    this.poolHashMb = cfg.poolHashMb;
  }

  private bindVisibilityRecovery(): void {
    if (this.visibilityBound || typeof document === 'undefined') return;
    this.visibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.interactive.isAlive() && this.interactive.getState() === 'ready') {
        this.ping().catch(() => undefined);
      }
    });
  }

  getState(): EngineState {
    return this.interactive.getState();
  }

  onStateChange(cb: (state: EngineState, msg?: string) => void): () => void {
    this.stateListeners.add(cb);
    cb(this.interactive.getState());
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  async init(): Promise<void> {
    return this.interactive.init();
  }

  async ping(timeoutMs = 2000): Promise<boolean> {
    return this.interactive.ping(timeoutMs);
  }

  async setChess960(enabled: boolean): Promise<void> {
    return this.interactive.setChess960(enabled);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleShutdown(): void {
    this.clearIdleTimer();
    if (this.activePoolOps > 0 || this.poolWorkers.length === 0 || typeof window === 'undefined') {
      return;
    }
    const { idleTimeoutMs } = resolvePoolWorkerConfig({ pref: this.workerPref });
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = null;
      if (this.activePoolOps > 0) return;
      for (const slot of this.poolWorkers) {
        slot.resetWorker();
      }
      this.poolWorkers = [];
    }, idleTimeoutMs);
  }

  private ensurePoolSize(count: number): StockfishWorkerSlot[] {
    this.clearIdleTimer();
    const cfg = resolvePoolWorkerConfig({ pref: this.workerPref });
    const target = Math.min(cfg.poolWorkers, Math.max(1, count));
    if (this.activePoolOps === 0 && cfg.poolHashMb !== this.poolHashMb && this.poolWorkers.length > 0) {
      for (const slot of this.poolWorkers) slot.resetWorker();
      this.poolWorkers = [];
    }
    this.poolHashMb = cfg.poolHashMb;
    while (this.poolWorkers.length < target) {
      this.poolWorkers.push(new StockfishWorkerSlot(cfg.poolHashMb));
    }
    return this.poolWorkers.slice(0, target);
  }

  private makeHandle(slot: StockfishWorkerSlot): PoolAnalyzeHandle {
    return {
      analyze: async (fen: string, opts: AnalyzeOpts = {}) => {
        const depth = opts.depth ?? 13;
        const multiPv = Math.max(1, opts.multiPv ?? 1);
        const is960 = opts.is960 ?? false;
        if (!opts.bypassCache && !opts.onProgress) {
          const cached = getCachedAnalysis(fen, { minDepth: depth, minMultiPv: multiPv, is960 });
          if (cached) return cached;
        }
        return slot.analyze(fen, opts);
      },
    };
  }

  async analyze(fen: string, opts: AnalyzeOpts = {}): Promise<AnalysisResult> {
    if (opts.signal?.aborted) {
      throw new DOMException('Analysis aborted', 'AbortError');
    }

    const depth = opts.depth ?? 14;
    const multiPv = Math.max(1, opts.multiPv ?? 1);
    const want960 = opts.is960 ?? false;

    if (!opts.bypassCache && !opts.onProgress) {
      const cached = getCachedAnalysis(fen, {
        minDepth: depth,
        minMultiPv: multiPv,
        is960: want960,
      });
      if (cached) return cached;
    }

    const dedupKey =
      !opts.bypassCache && !opts.onProgress && !opts.signal
        ? `${makeCacheKey(fen, want960)}|d=${depth}|pv=${multiPv}`
        : null;

    if (dedupKey) {
      const existing = this.inFlight.get(dedupKey);
      if (existing) return existing;
    }

    const promise = this.interactive.analyze(fen, { ...opts, depth, multiPv, is960: want960 });
    if (dedupKey) {
      this.inFlight.set(dedupKey, promise);
      promise.finally(() => {
        if (this.inFlight.get(dedupKey) === promise) {
          this.inFlight.delete(dedupKey);
        }
      });
    }
    return promise;
  }

  /**
   * Executes contiguous chunks of work in parallel across lazy background Stockfish workers.
   * Each chunk runs on its own assigned worker to preserve transposition table warmth.
   */
  async runParallelChunks<T>(
    chunks: Array<(slot: PoolAnalyzeHandle) => Promise<T>>,
    signal?: AbortSignal
  ): Promise<T[]> {
    if (chunks.length === 0) return [];
    if (signal?.aborted) {
      throw new DOMException('Analysis aborted', 'AbortError');
    }

    const slots = this.ensurePoolSize(chunks.length);
    this.activePoolOps++;

    try {
      const results = new Array<T>(chunks.length);
      let nextIdx = 0;

      const runWorkerLoop = async (slot: StockfishWorkerSlot) => {
        const handle = this.makeHandle(slot);
        while (true) {
          if (signal?.aborted) {
            throw new DOMException('Analysis aborted', 'AbortError');
          }
          const idx = nextIdx++;
          if (idx >= chunks.length) break;
          results[idx] = await chunks[idx](handle);
        }
      };

      await Promise.all(slots.map((slot) => runWorkerLoop(slot)));
      return results;
    } finally {
      this.activePoolOps = Math.max(0, this.activePoolOps - 1);
      this.scheduleIdleShutdown();
    }
  }

  /**
   * Low-priority background pre-analysis into `positionCache` using a pool worker
   * so opening a board warms its MultiPV variations without stalling interactive UI moves.
   */
  async warmPosition(fen: string, opts: AnalyzeOpts = {}): Promise<AnalysisResult | null> {
    if (opts.signal?.aborted) return null;
    const depth = opts.depth ?? 15;
    const multiPv = Math.max(1, opts.multiPv ?? 4);
    const is960 = opts.is960 ?? false;

    const cached = getCachedAnalysis(fen, { minDepth: depth, minMultiPv: multiPv, is960 });
    if (cached) return cached;

    try {
      const [res] = await this.runParallelChunks(
        [(slot) => slot.analyze(fen, { ...opts, depth, multiPv, is960 })],
        opts.signal
      );
      return res ?? null;
    } catch {
      return null;
    }
  }

  async getSparringMove(
    fen: string,
    opts: { targetElo?: number; movetime?: number; depth?: number; is960?: boolean; signal?: AbortSignal } = {}
  ): Promise<string> {
    return this.interactive.getSparringMove(fen, opts);
  }

  async getBestMove(fen: string, depth = 12, is960 = false): Promise<string> {
    const res = await this.analyze(fen, { depth, multiPv: 1, is960 });
    return res.bestMove;
  }

  stop(): void {
    this.interactive.stop();
  }
}

export const stockfish = new StockfishEngine();
