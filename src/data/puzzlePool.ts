import { extractFingerprint } from '../engine/isomorphism';
import type { CorpusItem, Motif } from '../types';

type CompactPuzzle = [
  id: string,
  fen: string,
  pvSpaceJoined: string,
  rating: number,
  motifs: Motif[],
  title: string,
];

interface PuzzlePoolFile {
  source: string;
  count: number;
  puzzles: CompactPuzzle[];
}

let cachedPool: CorpusItem[] | null = null;
let inflightPromise: Promise<CorpusItem[]> | null = null;

/**
 * Lazily fetches and caches the 1,500-puzzle CC0 Lichess isomorphic slice from
 * `public/puzzles/isomorphic-pool.json`. Keeps initial bundle lean while giving
 * Isomorphic FSRS a deep tactical pool across all motifs and rating bands.
 */
export async function loadLazyPuzzlePool(): Promise<CorpusItem[]> {
  if (cachedPool) return cachedPool;
  if (inflightPromise) return inflightPromise;

  inflightPromise = (async () => {
    try {
      if (typeof window === 'undefined' || typeof fetch === 'undefined') {
        return [];
      }
      const url = new URL(
        `${import.meta.env.BASE_URL}puzzles/isomorphic-pool.json`,
        window.location.href
      );
      const res = await fetch(url.toString());
      if (!res.ok) return [];
      const json = (await res.json()) as PuzzlePoolFile;
      if (!Array.isArray(json.puzzles)) return [];

      const items: CorpusItem[] = [];
      for (const row of json.puzzles) {
        const [id, fen, pvStr, rating, motifs, title] = row;
        const pvUci = pvStr.split(' ').filter(Boolean);
        if (!fen || pvUci.length === 0) continue;
        items.push({
          id,
          fen,
          pvUci,
          rating,
          motifs,
          title,
          fingerprint: extractFingerprint(fen, pvUci, motifs),
          source: 'core',
        });
      }
      cachedPool = items;
      return items;
    } catch {
      return [];
    } finally {
      inflightPromise = null;
    }
  })();

  return inflightPromise;
}

export function getCachedPuzzlePoolCount(): number {
  return cachedPool?.length ?? 0;
}
