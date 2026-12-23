import type { CompiledRepertoire, OpeningManifest } from '../types';

export const OPENINGS_CACHE_NAME = 'elo-go-upp-openings-v1';

const memoryRepCache = new Map<string, CompiledRepertoire>();

function baseUrl(): string {
  const base = import.meta.env?.BASE_URL ?? './';
  return base.endsWith('/') ? base : `${base}/`;
}

async function fetchJsonWithCache<T>(relPath: string, bypassCache = false): Promise<T | null> {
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
  if (!bypassCache && memoryRepCache.has(file)) {
    return memoryRepCache.get(file)!;
  }
  const rep = await fetchJsonWithCache<CompiledRepertoire>(file, bypassCache);
  if (!rep || !rep.nodes || !rep.root) return null;
  memoryRepCache.set(file, rep);
  return rep;
}

export function clearOpeningMemoryCache(): void {
  memoryRepCache.clear();
}
