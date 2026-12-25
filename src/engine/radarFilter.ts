import { Chess, type Square } from 'chess.js';
import type { Color, CorpusItem } from '../types';
import { computeBoardPhysics, computePositionFragility, oppositeColor } from './physics';

const HOME_CORNER_ROOKS: Record<Color, Set<string>> = {
  w: new Set(['a1', 'h1']),
  b: new Set(['a8', 'h8']),
};

export interface SpotLooseEval {
  targets: string[];
  majorMinorCount: number;
  hasUnattackedHomeCornerRook: boolean;
  hasNonCornerTarget: boolean;
  activeTargetCount: number;
  attackedTargetCount: number;
  complexityScore: number;
  tier: 1 | 2 | 3 | 0;
}

/**
 * Evaluates a board for Spot Loose (`HANGING_SCAN`).
 * Excludes unattacked home-corner rooks (`a1/h1/a8/h8`) directly from `targets`
 * so real user middlegames remain playable without corner-rook noise.
 */
export function evaluateSpotLoosePosition(fen: string): SpotLooseEval {
  let chess: Chess;
  try {
    chess = new Chess(fen);
  } catch {
    return {
      targets: [],
      majorMinorCount: 0,
      hasUnattackedHomeCornerRook: false,
      hasNonCornerTarget: false,
      activeTargetCount: 0,
      attackedTargetCount: 0,
      complexityScore: 0,
      tier: 0,
    };
  }

  const turn = chess.turn() as Color;
  const phys = computeBoardPhysics(fen, turn);
  const rawTargets = Array.from(
    new Set([...phys.enemyUndefendedSquares, ...phys.undefendedSquares])
  ).filter((sq) => {
    const piece = chess.get(sq as Square);
    return Boolean(piece && piece.type !== 'p' && piece.type !== 'k');
  });

  let hasUnattackedHomeCornerRook = false;
  const targets = rawTargets.filter((sq) => {
    const piece = chess.get(sq as Square);
    if (!piece) return false;
    const isHomeCornerRook = piece.type === 'r' && HOME_CORNER_ROOKS[piece.color].has(sq);
    if (!isHomeCornerRook) return true;
    const enemy = oppositeColor(piece.color);
    const attackersCount = chess.attackers(sq as Square, enemy).length;
    if (attackersCount === 0) {
      hasUnattackedHomeCornerRook = true;
      return false;
    }
    return true;
  });

  if (targets.length < 1 || targets.length > 4) {
    return {
      targets,
      majorMinorCount: 0,
      hasUnattackedHomeCornerRook,
      hasNonCornerTarget: false,
      activeTargetCount: 0,
      attackedTargetCount: 0,
      complexityScore: 0,
      tier: 0,
    };
  }

  let majorMinorCount = 0;
  for (const row of chess.board()) {
    for (const p of row) {
      if (p && p.type !== 'k' && p.type !== 'p') majorMinorCount++;
    }
  }

  const hasNonCornerTarget = targets.length > 0;
  let activeTargetCount = 0;
  let attackedTargetCount = 0;

  for (const sq of targets) {
    const piece = chess.get(sq as Square);
    if (!piece) continue;
    const enemy = oppositeColor(piece.color);
    const attackersCount = chess.attackers(sq as Square, enemy).length;
    if (attackersCount > 0) attackedTargetCount++;

    const onHomeRank =
      (piece.color === 'w' && sq[1] === '1') ||
      (piece.color === 'b' && sq[1] === '8');
    if (!onHomeRank || attackersCount > 0) {
      activeTargetCount++;
    }
  }

  let tier: 1 | 2 | 3 | 0 = 0;
  if (majorMinorCount >= 7 && activeTargetCount >= Math.min(targets.length, 2)) {
    tier = 1;
  } else if (majorMinorCount >= 5 && activeTargetCount >= 1) {
    tier = 2;
  } else if (hasNonCornerTarget) {
    tier = 3;
  }

  let complexityScore = 0;
  if (tier === 1 || tier === 2) {
    const fragility = computePositionFragility(fen);
    complexityScore =
      fragility +
      activeTargetCount * 18 +
      attackedTargetCount * 15 +
      (targets.length >= 2 ? 12 : 0) +
      Math.min(majorMinorCount, 14) * 3;
  }

  return {
    targets,
    majorMinorCount,
    hasUnattackedHomeCornerRook,
    hasNonCornerTarget,
    activeTargetCount,
    attackedTargetCount,
    complexityScore,
    tier,
  };
}

function shuffleWithRng<T>(arr: T[], random: () => number): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

interface CandidateHit {
  item: CorpusItem;
  targets: string[];
  complexityScore: number;
}

function pickFromPool(
  pool: CorpusItem[],
  minTier: 1 | 2 | 3,
  seenIds: Set<string>,
  ignoreSeen: boolean,
  random: () => number
): CandidateHit | null {
  const shuffled = shuffleWithRng(pool, random);
  const tier1: CandidateHit[] = [];
  const tier2: CandidateHit[] = [];
  const tier3: CandidateHit[] = [];
  let scanned = 0;

  for (const item of shuffled) {
    if (!ignoreSeen && seenIds.has(item.id)) continue;
    scanned++;
    const ev = evaluateSpotLoosePosition(item.fen);
    if (ev.tier === 1) {
      tier1.push({ item, targets: ev.targets, complexityScore: ev.complexityScore });
      if (tier1.length >= 24) break;
    } else if (ev.tier === 2 && minTier >= 2) {
      tier2.push({ item, targets: ev.targets, complexityScore: ev.complexityScore });
    } else if (ev.tier === 3 && minTier >= 3 && tier3.length < 6) {
      tier3.push({ item, targets: ev.targets, complexityScore: ev.complexityScore });
    }
    if (tier1.length > 0 && scanned >= 120) break;
  }

  if (tier1.length > 0) {
    tier1.sort((a, b) => b.complexityScore - a.complexityScore);
    const top = tier1.slice(0, Math.min(8, tier1.length));
    return top[Math.floor(random() * top.length)];
  }
  if (minTier >= 2 && tier2.length > 0) {
    tier2.sort((a, b) => b.complexityScore - a.complexityScore);
    const top = tier2.slice(0, Math.min(6, tier2.length));
    return top[Math.floor(random() * top.length)];
  }
  if (minTier >= 3 && tier3.length > 0) {
    return tier3[0];
  }
  return null;
}

/**
 * Selects an active, non-trivial Spot Loose board, avoiding corner-rook openings
 * and sparse endgames whenever richer middlegame positions are available.
 */
export function selectSpotLooseCandidate(params: {
  activePool: CorpusItem[];
  libraryPool: CorpusItem[];
  seenIds: Set<string>;
  strictActiveOnly?: boolean;
  random?: () => number;
}): { item: CorpusItem; targets: string[] } | null {
  const { activePool, libraryPool, seenIds, strictActiveOnly = false, random = Math.random } = params;

  // 1. Active pool unseen Tier 1 -> Tier 2
  const activeFresh = pickFromPool(activePool, 2, seenIds, false, random);
  if (activeFresh) return { item: activeFresh.item, targets: activeFresh.targets };

  // 2. If not strictActiveOnly and activePool differs from libraryPool, try library unseen Tier 1 -> Tier 2
  if (!strictActiveOnly && activePool !== libraryPool) {
    const libFresh = pickFromPool(libraryPool, 2, seenIds, false, random);
    if (libFresh) return { item: libFresh.item, targets: libFresh.targets };
  }

  // 3. Reset seenIds for activePool and retry Tier 1 -> Tier 2 -> Tier 3
  for (const item of activePool) seenIds.delete(item.id);
  const activeRetry = pickFromPool(activePool, 3, seenIds, true, random);
  if (activeRetry) return { item: activeRetry.item, targets: activeRetry.targets };

  if (strictActiveOnly) {
    return null;
  }

  // 4. Library pool Tier 1 -> Tier 2 -> Tier 3 (ignoring seenIds)
  if (activePool !== libraryPool) {
    const libRetry = pickFromPool(libraryPool, 3, seenIds, true, random);
    if (libRetry) return { item: libRetry.item, targets: libRetry.targets };
  }

  // 5. Final graceful fallback: first item in either pool with >= 1 valid loose target
  for (const item of [...shuffleWithRng(activePool, random), ...shuffleWithRng(libraryPool, random)]) {
    const ev = evaluateSpotLoosePosition(item.fen);
    if (ev.targets.length >= 1) {
      return { item, targets: ev.targets };
    }
  }

  return null;
}
