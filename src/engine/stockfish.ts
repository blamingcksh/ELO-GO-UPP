import type { Color } from '../types';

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

export function parseInfoLine(raw: string): EngineLine | null {
  if (!raw.startsWith('info ') || !raw.includes(' pv ')) return null;

  const tokens = raw.trim().split(/\s+/);
  if (tokens.includes('lowerbound') || tokens.includes('upperbound')) return null;
  let depth = 0;
  let multipv = 1;
  let scoreCp = 0;
  let mate: number | null = null;
  let wdl: [number, number, number] | undefined;
  let pv: string[] = [];

  for (let i = 1; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === 'depth' && i + 1 < tokens.length) {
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

  return { multipv, depth, scoreCp, mate, wdl, pv, winProbStm };
}

class StockfishEngine {
  private worker: Worker | null = null;
  private initPromise: Promise<void> | null = null;
  private state: EngineState = 'idle';
  private stateListeners = new Set<(state: EngineState, msg?: string) => void>();
  private queue: Promise<unknown> = Promise.resolve();
  private activeHandler: ((line: string) => void) | null = null;
  private activeReject: ((err: Error) => void) | null = null;
  private activeCleanup: (() => void) | null = null;
  private current960 = false;

  getState(): EngineState {
    return this.state;
  }

  onStateChange(cb: (state: EngineState, msg?: string) => void): () => void {
    this.stateListeners.add(cb);
    cb(this.state);
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  private setState(next: EngineState, msg?: string) {
    this.state = next;
    for (const cb of this.stateListeners) cb(next, msg);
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
              worker.postMessage('setoption name Hash value 32');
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
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private resetWorker(errorMsg?: string): void {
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
    if (errorMsg) {
      this.setState('error', errorMsg);
    } else {
      this.setState('idle');
    }
  }

  async setChess960(enabled: boolean): Promise<void> {
    await this.init();
    return this.enqueue(
      () =>
        new Promise<void>((resolve) => {
          if (!this.worker) return resolve();
          this.current960 = enabled;
          let settled = false;
          const timer = window.setTimeout(() => {
            if (!settled) {
              settled = true;
              this.activeHandler = null;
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

  async analyze(
    fen: string,
    opts: { depth?: number; multiPv?: number; movetime?: number; is960?: boolean; signal?: AbortSignal } = {}
  ): Promise<AnalysisResult> {
    if (opts.signal?.aborted) {
      throw new DOMException('Analysis aborted', 'AbortError');
    }
    await this.init();
    const depth = opts.depth ?? 12;
    const multiPv = opts.multiPv ?? 1;
    const movetime = opts.movetime;
    const want960 = opts.is960 ?? false;
    const signal = opts.signal;

    return this.enqueue(async () => {
      if (signal?.aborted) {
        throw new DOMException('Analysis aborted', 'AbortError');
      }
      if (!this.worker) {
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
        const linesByPv = new Map<number, EngineLine>();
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

        const safetyMs = (movetime ?? 8000) + 4000;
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
        }, safetyMs + 3000);

        this.activeHandler = (raw) => {
          if (raw.startsWith('info ')) {
            const parsed = parseInfoLine(raw);
            if (parsed) {
              const prev = linesByPv.get(parsed.multipv);
              if (
                !prev ||
                parsed.depth > prev.depth ||
                (parsed.depth === prev.depth && parsed.pv.length >= prev.pv.length)
              ) {
                linesByPv.set(parsed.multipv, parsed);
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
            const lines = Array.from(linesByPv.values()).sort((a, b) => a.multipv - b.multipv);
            resolve({ bestMove: bestMove || lines[0]?.pv[0] || '', lines });
          }
        };

        if (want960 !== this.current960) {
          worker.postMessage(`setoption name UCI_Chess960 value ${want960 ? 'true' : 'false'}`);
          worker.postMessage('ucinewgame');
          this.current960 = want960;
        }
        worker.postMessage(`setoption name MultiPV value ${multiPv}`);
        worker.postMessage(`position fen ${fen}`);
        worker.postMessage(buildGoCommand({ depth, movetime }));
      });
    });
  }

  async getBestMove(fen: string, depth = 11, is960 = false): Promise<string> {
    const res = await this.analyze(fen, { depth, multiPv: 1, is960 });
    return res.bestMove;
  }

  stop(): void {
    if (this.worker && this.state === 'analyzing') {
      this.worker.postMessage('stop');
    }
  }
}

export const stockfish = new StockfishEngine();
