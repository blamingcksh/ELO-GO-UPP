import { MAIA_CACHE_NAME, MAIA_DEFAULT_MODEL_URL } from './maiaAdapter';
import { lookupMaiaOpeningBook, sampleOpeningBookMove } from './maiaOpeningBook';
import { normalizeEngineFen } from './positionCache';

const MAX_MAIA_CACHE_ENTRIES = 1500;
const maiaPredictionCache = new Map<string, MaiaPrediction>();

export function clearMaiaCache(): void {
  maiaPredictionCache.clear();
}

export type MaiaEngineState = 'not_installed' | 'downloading' | 'loading' | 'ready' | 'error';

export interface MaiaMoveProb {
  uci: string;
  prob: number;
}

export interface MaiaPrediction {
  moves: MaiaMoveProb[];
  winProb: number;
  sideToMoveWinProb: number;
}

export interface MaiaStatus {
  state: MaiaEngineState;
  progressPct: number;
  errorMsg: string | null;
  enabled: boolean;
  cached: boolean;
}

const ENABLED_KEY = 'elo_go_upp_maia_enabled';

type StatusListener = (status: MaiaStatus) => void;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: number;
}

function readEnabledPref(): boolean {
  try {
    const raw = localStorage.getItem(ENABLED_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

function writeEnabledPref(enabled: boolean): void {
  try {
    localStorage.setItem(ENABLED_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage errors
  }
}

function getOrtBaseUrl(): string {
  const base = import.meta.env?.BASE_URL ?? '/';
  return new URL(`${base}ort/`, window.location.href).href;
}

class MaiaEngine {
  private worker: Worker | null = null;
  private state: MaiaEngineState = 'not_installed';
  private progressPct = 0;
  private errorMsg: string | null = null;
  private enabled = readEnabledPref();
  private cached = false;
  private listeners = new Set<StatusListener>();
  private pending = new Map<number, PendingCall>();
  private nextId = 1;
  private initPromise: Promise<boolean> | null = null;
  private checkedCache = false;

  getStatus(): MaiaStatus {
    return {
      state: this.state,
      progressPct: this.progressPct,
      errorMsg: this.errorMsg,
      enabled: this.enabled,
      cached: this.cached,
    };
  }

  isReady(): boolean {
    return this.enabled && this.state === 'ready' && this.worker !== null;
  }

  onStatusChange(listener: StatusListener): () => void {
    this.listeners.add(listener);
    listener(this.getStatus());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.getStatus();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private setStatus(patch: Partial<Pick<MaiaStatus, 'state' | 'progressPct' | 'errorMsg' | 'cached'>>): void {
    if (patch.state !== undefined) this.state = patch.state;
    if (patch.progressPct !== undefined) this.progressPct = patch.progressPct;
    if (patch.errorMsg !== undefined) this.errorMsg = patch.errorMsg;
    if (patch.cached !== undefined) this.cached = patch.cached;
    this.emit();
  }

  setEnabled(next: boolean): void {
    this.enabled = next;
    writeEnabledPref(next);
    if (!next) {
      // Immediately terminate the ONNX worker (~250-350 MB RAM) while keeping the 81 MB file in Cache API.
      this.terminateWorker();
      this.initPromise = null;
      if (this.state === 'ready' || this.state === 'loading' || this.state === 'error') {
        this.state = 'not_installed';
        this.errorMsg = null;
      }
      this.emit();
      return;
    }
    if (this.cached && this.state !== 'ready' && this.state !== 'loading') {
      void this.bootFromCache();
      return;
    }
    this.emit();
  }

  private terminateWorker(): void {
    for (const [, call] of this.pending) {
      window.clearTimeout(call.timer);
      call.reject(new Error('Maia-2 worker reset'));
    }
    this.pending.clear();
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  /**
   * Checks Cache API for an existing Maia-2 model without ever auto-downloading.
   * If cached and enabled, lazily boots the worker in the background.
   */
  async checkCached(): Promise<boolean> {
    if (typeof window === 'undefined' || !('caches' in window)) return false;
    if (this.checkedCache && this.state === 'ready') return true;
    this.checkedCache = true;
    try {
      const cache = await caches.open(MAIA_CACHE_NAME);
      const match = await cache.match(MAIA_DEFAULT_MODEL_URL);
      const found = Boolean(match);
      this.cached = found;
      if (!found) {
        if (this.state !== 'downloading' && this.state !== 'loading') {
          this.setStatus({ state: 'not_installed', cached: false, progressPct: 0, errorMsg: null });
        }
        return false;
      }
      this.emit();
      if (this.enabled && this.state !== 'ready' && this.state !== 'loading') {
        void this.bootFromCache();
      }
      return true;
    } catch {
      return false;
    }
  }

  private async bootFromCache(): Promise<boolean> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      try {
        this.setStatus({ state: 'loading', errorMsg: null, progressPct: 100 });
        const cache = await caches.open(MAIA_CACHE_NAME);
        const match = await cache.match(MAIA_DEFAULT_MODEL_URL);
        if (!match) {
          this.setStatus({ state: 'not_installed', cached: false, progressPct: 0 });
          return false;
        }
        const buffer = await match.arrayBuffer();
        await this.spawnAndInitWorker(buffer);
        return true;
      } catch (err) {
        this.setStatus({
          state: 'error',
          errorMsg: err instanceof Error ? err.message : 'Failed to load cached Maia-2 model',
        });
        return false;
      } finally {
        this.initPromise = null;
      }
    })();
    return this.initPromise;
  }

  private spawnAndInitWorker(buffer: ArrayBuffer): Promise<void> {
    this.terminateWorker();
    const worker = new Worker(new URL('./maia.worker.ts', import.meta.url), {
      type: 'module',
    });
    this.worker = worker;

    return new Promise<void>((resolve, reject) => {
      const initTimeout = window.setTimeout(() => {
        this.terminateWorker();
        this.setStatus({ state: 'error', errorMsg: 'Maia-2 initialization timed out' });
        reject(new Error('Maia-2 initialization timed out'));
      }, 45_000);

      worker.onmessage = (event: MessageEvent<Record<string, unknown>>) => {
        const data = event.data;
        if (!data) return;

        if (data.type === 'ready') {
          window.clearTimeout(initTimeout);
          this.setStatus({ state: 'ready', progressPct: 100, errorMsg: null, cached: true });
          resolve();
          return;
        }
        if (data.type === 'init_error') {
          window.clearTimeout(initTimeout);
          const message = typeof data.error === 'string' ? data.error : 'Maia-2 init error';
          this.terminateWorker();
          this.setStatus({ state: 'error', errorMsg: message });
          reject(new Error(message));
          return;
        }

        const id = typeof data.id === 'number' ? data.id : null;
        if (id === null) return;
        const call = this.pending.get(id);
        if (!call) return;
        this.pending.delete(id);
        window.clearTimeout(call.timer);

        if (data.type === 'error') {
          call.reject(new Error(typeof data.error === 'string' ? data.error : 'Maia-2 call failed'));
        } else {
          call.resolve(data);
        }
      };

      worker.onerror = (ev) => {
        window.clearTimeout(initTimeout);
        const message = ev.message || 'Maia-2 worker crashed';
        this.terminateWorker();
        this.setStatus({ state: 'error', errorMsg: message });
        reject(new Error(message));
      };

      worker.postMessage(
        { type: 'init', buffer, ortBaseUrl: getOrtBaseUrl() },
        [buffer]
      );
    });
  }

  /**
   * Opt-in download of the Maia-2 Rapid ONNX model (~81 MB), cached in Cache API
   * (isolated from shell SW updates under `elo-go-upp-maia-v1`).
   */
  async downloadAndInit(url: string = MAIA_DEFAULT_MODEL_URL): Promise<boolean> {
    if (this.state === 'downloading' || this.state === 'loading') return false;
    if (typeof window === 'undefined' || !('caches' in window)) {
      this.setStatus({ state: 'error', errorMsg: 'Cache API unavailable in this browser' });
      return false;
    }

    this.setStatus({ state: 'downloading', progressPct: 0, errorMsg: null });
    try {
      const res = await fetch(url, { mode: 'cors' });
      if (!res.ok) {
        throw new Error(`Download failed (HTTP ${res.status})`);
      }

      const contentLength = Number(res.headers.get('content-length') || '0');
      const totalExpected = contentLength > 0 ? contentLength : 85_000_000;
      const chunks: Uint8Array[] = [];
      let received = 0;

      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            const pct = Math.min(99, Math.round((received / totalExpected) * 100));
            this.setStatus({ progressPct: pct });
          }
        }
      } else {
        const buf = new Uint8Array(await res.arrayBuffer());
        chunks.push(buf);
        received = buf.byteLength;
      }

      const combined = new Uint8Array(received);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }

      const cache = await caches.open(MAIA_CACHE_NAME);
      await cache.put(
        MAIA_DEFAULT_MODEL_URL,
        new Response(combined.slice().buffer, {
          headers: { 'Content-Type': 'application/octet-stream' },
        })
      );

      this.setStatus({ state: 'loading', cached: true, progressPct: 100 });
      await this.spawnAndInitWorker(combined.buffer);
      return true;
    } catch (err) {
      this.setStatus({
        state: 'error',
        errorMsg: err instanceof Error ? err.message : 'Download failed',
      });
      return false;
    }
  }

  /**
   * Loads a user-supplied local `.onnx` file into Cache API and boots the worker.
   */
  async loadFromLocalFile(file: File): Promise<boolean> {
    if (this.state === 'downloading' || this.state === 'loading') return false;
    this.setStatus({ state: 'loading', progressPct: 100, errorMsg: null });
    clearMaiaCache();
    try {
      const buffer = await file.arrayBuffer();
      if (typeof window !== 'undefined' && 'caches' in window) {
        const cache = await caches.open(MAIA_CACHE_NAME);
        await cache.put(
          MAIA_DEFAULT_MODEL_URL,
          new Response(buffer.slice(0), {
            headers: { 'Content-Type': 'application/octet-stream' },
          })
        );
      }
      await this.spawnAndInitWorker(buffer);
      return true;
    } catch (err) {
      this.setStatus({
        state: 'error',
        errorMsg: err instanceof Error ? err.message : 'Failed to load local ONNX file',
      });
      return false;
    }
  }

  async deleteCachedModel(): Promise<void> {
    this.terminateWorker();
    clearMaiaCache();
    if (typeof window !== 'undefined' && 'caches' in window) {
      await caches.delete(MAIA_CACHE_NAME).catch(() => undefined);
    }
    this.setStatus({
      state: 'not_installed',
      cached: false,
      progressPct: 0,
      errorMsg: null,
    });
  }

  private callWorker<T>(payload: Record<string, unknown>, timeoutMs = 6000): Promise<T> {
    const worker = this.worker;
    if (!worker || !this.isReady()) {
      return Promise.reject(new Error('Maia-2 unavailable'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Maia-2 request timed out'));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      worker.postMessage({ ...payload, id });
    });
  }

  async predict(
    fen: string,
    eloSelf: number,
    eloOppo: number = eloSelf
  ): Promise<MaiaPrediction | null> {
    if (!this.isReady()) return null;
    const bookMoves = lookupMaiaOpeningBook(fen, eloSelf);
    if (bookMoves && bookMoves.length > 0) {
      const blackToMove = fen.trim().split(/\s+/)[1] === 'b';
      return {
        moves: bookMoves,
        winProb: 0.52,
        sideToMoveWinProb: blackToMove ? 0.48 : 0.52,
      };
    }
    const cacheKey = `${normalizeEngineFen(fen)}|${Math.round(eloSelf)}|${Math.round(eloOppo)}`;
    const cached = maiaPredictionCache.get(cacheKey);
    if (cached) {
      maiaPredictionCache.delete(cacheKey);
      maiaPredictionCache.set(cacheKey, cached);
      return cached;
    }
    try {
      const res = await this.callWorker<{
        moves: MaiaMoveProb[];
        winProb: number;
        sideToMoveWinProb: number;
      }>({
        type: 'predict',
        fen,
        eloSelf,
        eloOppo,
      });
      if (!Array.isArray(res.moves)) return null;
      const prediction: MaiaPrediction = {
        moves: res.moves,
        winProb: res.winProb,
        sideToMoveWinProb: res.sideToMoveWinProb,
      };
      if (maiaPredictionCache.size >= MAX_MAIA_CACHE_ENTRIES) {
        const oldestKey = maiaPredictionCache.keys().next().value;
        if (oldestKey !== undefined) maiaPredictionCache.delete(oldestKey);
      }
      maiaPredictionCache.set(cacheKey, prediction);
      return prediction;
    } catch {
      return null;
    }
  }

  async pickHumanMove(
    fen: string,
    elo: number,
    opts?: { temperature?: number; topK?: number }
  ): Promise<string | null> {
    if (!this.isReady()) return null;
    const bookMoves = lookupMaiaOpeningBook(fen, elo);
    if (bookMoves && bookMoves.length > 0) {
      return sampleOpeningBookMove(bookMoves, {
        temperature: opts?.temperature ?? 0.85,
        topK: opts?.topK ?? 6,
      });
    }
    try {
      const res = await this.callWorker<{ uci: string; prob: number }>({
        type: 'sample',
        fen,
        eloSelf: elo,
        eloOppo: elo,
        temperature: opts?.temperature ?? 0.9,
        topK: opts?.topK ?? 6,
      });
      return typeof res.uci === 'string' && res.uci.length >= 4 ? res.uci : null;
    } catch {
      return null;
    }
  }
}

export const maiaEngine = new MaiaEngine();
