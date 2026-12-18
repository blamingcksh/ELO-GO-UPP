import { extractFingerprint, getOccupiedPieceSquares } from '../engine/isomorphism';
import type { CorpusItem, Motif } from '../types';

interface CompactPreFp {
  r: string[];
  p: string[];
  g: [number, number][];
}

type CompactPuzzle = [
  id: string,
  fen: string,
  pvSpaceJoined: string,
  rating: number,
  motifs: Motif[],
  title: string,
  preFp?: CompactPreFp,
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
 * `public/puzzles/isomorphic-pool.json`. Uses precomputed fingerprint vectors when
 * available so loading never stalls the main thread with 1,500 Chess parses.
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
        const [id, fen, pvStr, rating, motifs, title, preFp] = row;
        const pvUci = pvStr.split(' ').filter(Boolean);
        if (!fen || pvUci.length === 0) continue;
        const fingerprint =
          preFp && Array.isArray(preFp.r) && Array.isArray(preFp.p) && Array.isArray(preFp.g)
            ? {
                motifs,
                plyDepth: Math.max(1, preFp.r.length),
                moveRoleSeq: preFp.r,
                activePieces: preFp.p,
                geometryVectors: preFp.g,
                occupiedSquares: getOccupiedPieceSquares(fen),
              }
            : extractFingerprint(fen, pvUci, motifs);

        items.push({
          id,
          fen,
          pvUci,
          rating,
          motifs,
          title,
          fingerprint,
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
