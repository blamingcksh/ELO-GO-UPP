import type { CompiledRepertoire, OpeningManifest } from '../types';
import { isConstrainedMobileDevice } from './stockfish';

export const OPENINGS_CACHE_NAME = 'elo-go-upp-openings-v2';
export const OPENINGS_PROGRESS_VERSION = '2';
export const OPENINGS_PROGRESS_VERSION_KEY = 'elo_go_upp_openings_progress_version';

const memoryRepCache = new Map<string, CompiledRepertoire>();
let cacheCleanupDone = false;

/**
 * Bounded LRU capacity for parsed opening JSON trees:
 * - 1 active repertoire on constrained mobile / 4 GB iPad
 * - 2 on desktop
 */
export function getOpeningCacheLimit(isMobile = isConstrainedMobileDevice()): number {
  return isMobile ? 1 : 2;
}

async function cleanupLegacyOpeningCaches(): Promise<void> {
  if (cacheCleanupDone || typeof window === 'undefined' || !('caches' in window)) return;
  cacheCleanupDone = true;
  try {
    const keys = await caches.keys();
    await Promise.all(
      keys
        .filter((k) => k.startsWith('elo-go-upp-openings-') && k !== OPENINGS_CACHE_NAME)
        .map((k) => caches.delete(k))
    );
  } catch {
    // ignore cache cleanup errors
  }
}

function baseUrl(): string {
  const base = import.meta.env?.BASE_URL ?? './';
  return base.endsWith('/') ? base : `${base}/`;
}

async function fetchJsonWithCache<T>(relPath: string, bypassCache = false): Promise<T | null> {
  await cleanupLegacyOpeningCaches();
  const url = `${baseUrl()}openings/${relPath}`;
  try {
    if (!bypassCache && typeof window !== 'undefined' && 'caches' in window) {
      const cache = await caches.open(OPENINGS_CACHE_NAME);
      const cached = await cache.match(url);
      if (cached) {
        return (await cached.json()) as T;
      }
    }
    const res = await fetch(url, { cache: bypassCache ? 'no-store' : 'default' });
    if (!res.ok) return null;
    if (typeof window !== 'undefined' && 'caches' in window) {
      const cache = await caches.open(OPENINGS_CACHE_NAME);
      void cache.put(url, res.clone()).catch(() => undefined);
    }
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export async function loadOpeningManifest(bypassCache = false): Promise<OpeningManifest | null> {
  const manifest = await fetchJsonWithCache<OpeningManifest>('manifest.json', bypassCache);
  if (!manifest || !Array.isArray(manifest.repertoires)) return null;
  return manifest;
}

export async function loadCompiledRepertoire(
  fileOrId: string,
  bypassCache = false
): Promise<CompiledRepertoire | null> {
  const file = fileOrId.endsWith('.json') ? fileOrId : `rep-${fileOrId}.json`;
  const limit = getOpeningCacheLimit();
  if (!bypassCache && memoryRepCache.has(file)) {
    const hit = memoryRepCache.get(file)!;
    // Refresh LRU order
    memoryRepCache.delete(file);
    memoryRepCache.set(file, hit);
    return hit;
  }
  const rep = await fetchJsonWithCache<CompiledRepertoire>(file, bypassCache);
  if (!rep || !rep.nodes || !rep.root) return null;
  memoryRepCache.delete(file);
  while (memoryRepCache.size >= limit) {
    const oldestKey = memoryRepCache.keys().next().value;
    if (oldestKey === undefined) break;
    memoryRepCache.delete(oldestKey);
  }
  memoryRepCache.set(file, rep);
  return rep;
}

export function clearOpeningMemoryCache(): void {
  memoryRepCache.clear();
}

let resetCheckPromise: Promise<boolean> | null = null;

/**
 * Ensures stale opening progress from v1 (corrupted bundle) is cleared once per device
 * when upgrading to v2, leaving games, puzzles, and all other app data untouched.
 * Returns `true` if a reset was performed.
 */
export async function ensureOpeningProgressVersion(
  clearProgress: () => Promise<unknown>
): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  let storedVersion: string | null = null;
  try {
    storedVersion = window.localStorage.getItem(OPENINGS_PROGRESS_VERSION_KEY);
  } catch {
    return false;
  }
  if (storedVersion === OPENINGS_PROGRESS_VERSION) return false;
  if (!resetCheckPromise) {
    resetCheckPromise = (async () => {
      try {
        await clearProgress();
        clearOpeningMemoryCache();
        await cleanupLegacyOpeningCaches();
        try {
          window.localStorage.setItem(OPENINGS_PROGRESS_VERSION_KEY, OPENINGS_PROGRESS_VERSION);
        } catch {
          // ignore storage errors
        }
        return true;
      } catch {
        return false;
      } finally {
        resetCheckPromise = null;
      }
    })();
  }
  return resetCheckPromise;
}
