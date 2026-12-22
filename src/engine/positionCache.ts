import type { PrecomputedBranchMap, PrecomputedLine } from '../types';

export interface CachedEngineLine {
  multipv: number;
  depth: number;
  scoreCp: number;
  mate: number | null;
  wdl?: [number, number, number];
  pv: string[];
  winProbStm: number;
}

export interface CachedAnalysisResult {
  bestMove: string;
  lines: CachedEngineLine[];
}

interface CachedEngineEntry {
  depth: number;
  multiPv: number;
  bestMove: string;
  lines: CachedEngineLine[];
  updatedAt: number;
}

const MAX_CACHE_ENTRIES = 2000;
const cache = new Map<string, CachedEngineEntry>();

/**
 * Strips halfmove/fullmove clocks while preserving board, turn, castling rights, and en passant.
 */
export function normalizeEngineFen(fen: string): string {
  return fen.trim().split(/\s+/).slice(0, 4).join(' ');
}

export function makeCacheKey(fen: string, is960 = false): string {
  return `${normalizeEngineFen(fen)}|960=${is960 ? 1 : 0}`;
}

export function getCachedAnalysis(
  fen: string,
  opts?: { minDepth?: number; minMultiPv?: number; is960?: boolean }
): CachedAnalysisResult | null {
  const key = makeCacheKey(fen, opts?.is960 ?? false);
  const entry = cache.get(key);
  if (!entry) return null;

  const minDepth = opts?.minDepth ?? 1;
  const minMultiPv = opts?.minMultiPv ?? 1;
  if (entry.depth < minDepth || entry.multiPv < minMultiPv) {
    return null;
  }

  // Promote to MRU
  cache.delete(key);
  cache.set(key, entry);

  return {
    bestMove: entry.bestMove,
    lines: entry.lines.map((l) => ({ ...l, pv: [...l.pv] })),
  };
}

export function putCachedAnalysis(
  fen: string,
  result: CachedAnalysisResult,
  opts?: { is960?: boolean; requestedMultiPv?: number }
): void {
  if (!result.lines || result.lines.length === 0) return;

  const key = makeCacheKey(fen, opts?.is960 ?? false);
  const depth = Math.min(...result.lines.map((l) => l.depth));
  const multiPv = Math.max(opts?.requestedMultiPv ?? 1, result.lines.length);
  const existing = cache.get(key);

  const shouldOverwrite =
    !existing ||
    (multiPv >= existing.multiPv && depth >= existing.depth) ||
    (multiPv > existing.multiPv && depth >= existing.depth - 2) ||
    (depth > existing.depth + 2 && multiPv >= existing.multiPv);

  if (!shouldOverwrite) return;

  if (existing) {
    cache.delete(key);
  } else if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }

  cache.set(key, {
    depth,
    multiPv,
    bestMove: result.bestMove || result.lines[0]?.pv[0] || '',
    lines: result.lines.map((l) => ({ ...l, pv: [...l.pv] })),
    updatedAt: Date.now(),
  });
}

export function toPrecomputedLines(lines: CachedEngineLine[], maxPlies = 8): PrecomputedLine[] {
  return lines
    .filter((l) => l.pv.length > 0)
    .map((l) => ({
      uci: l.pv[0],
      pv: l.pv.slice(0, maxPlies),
      scoreCp: l.scoreCp,
      mate: l.mate,
      winProbStm: l.winProbStm,
      depth: l.depth,
    }));
}

export function fromPrecomputedLines(lines: PrecomputedLine[]): CachedEngineLine[] {
  return lines.map((l, idx) => ({
    multipv: idx + 1,
    depth: l.depth,
    scoreCp: l.scoreCp,
    mate: l.mate,
    pv: [...l.pv],
    winProbStm: l.winProbStm,
  }));
}

export function seedCacheFromPrecomputed(
  fen: string,
  lines?: PrecomputedLine[],
  branches?: PrecomputedBranchMap
): void {
  if (lines && lines.length > 0) {
    const engineLines = fromPrecomputedLines(lines);
    putCachedAnalysis(
      fen,
      { bestMove: engineLines[0]?.pv[0] ?? '', lines: engineLines },
      { requestedMultiPv: engineLines.length }
    );
  }
  if (branches) {
    for (const [normFen, entry] of Object.entries(branches)) {
      if (!entry?.lines?.length) continue;
      const engineLines = fromPrecomputedLines(entry.lines);
      putCachedAnalysis(
        normFen,
        { bestMove: engineLines[0]?.pv[0] ?? '', lines: engineLines },
        { requestedMultiPv: engineLines.length }
      );
    }
  }
}

export function clearPositionCache(): void {
  cache.clear();
}

export function getPositionCacheSize(): number {
  return cache.size;
}
