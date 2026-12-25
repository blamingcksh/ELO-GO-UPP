import { createEmptyCard } from 'ts-fsrs';
import type {
  CompactResponseCard,
  CompiledRepertoire,
  DeviationTagCode,
  DeviationTagName,
  OpeningBandId,
  RepertoirePlayerNode,
  RepertoireProgressRecord,
} from '../types';

export const TAG_NAMES: Record<DeviationTagCode, DeviationTagName> = {
  0: 'OFFBEAT_SOUND',
  1: 'HANGS_MATERIAL',
  2: 'EARLY_QUEEN',
  3: 'PREMATURE_ATTACK',
  4: 'PAWN_GRAB',
  5: 'GAMBIT',
  6: 'PASSIVE',
};

export const TAG_LABELS: Record<DeviationTagName, string> = {
  OFFBEAT_SOUND: 'Unusual but fine move',
  HANGS_MATERIAL: 'Hangs a piece/pawn',
  EARLY_QUEEN: 'Early Queen',
  PREMATURE_ATTACK: 'Attacks too early',
  PAWN_GRAB: 'Pawn Grab',
  GAMBIT: 'Gambit',
  PASSIVE: 'Passive',
};

export interface DecodedResponseCard {
  replyUci: string;
  deltaWinPct: number;
  tagCode: DeviationTagCode;
  tagName: DeviationTagName;
  pvUci: string[];
}

export function decodeResponseCard(card: CompactResponseCard): DecodedResponseCard {
  const [replyUci, deltaTenths, tagCode, pvStr] = card;
  const safeCode = (tagCode >= 0 && tagCode <= 6 ? tagCode : 0) as DeviationTagCode;
  return {
    replyUci: replyUci || '',
    deltaWinPct: Math.round(deltaTenths) / 10,
    tagCode: safeCode,
    tagName: TAG_NAMES[safeCode],
    pvUci: pvStr ? pvStr.trim().split(/\s+/).filter(Boolean) : replyUci ? [replyUci] : [],
  };
}

export type OpeningMoveVerdict =
  | { kind: 'perfect'; playedUci: string; expectedUci: string; deltaWin: 0 }
  | { kind: 'sound_alt'; playedUci: string; expectedUci: string; deltaWin: number }
  | { kind: 'wrong'; playedUci: string; expectedUci: string; refutationPv: string[] };

/**
 * 0 ms in-tree grading against the compiled GM repertoire node + stored sound alternatives.
 */
export function gradeOpeningMove(
  node: RepertoirePlayerNode,
  playedUci: string,
  overrideMoveUci?: string
): OpeningMoveVerdict {
  const expectedUci = overrideMoveUci || node.best.uci;
  if (playedUci === expectedUci) {
    return { kind: 'perfect', playedUci, expectedUci, deltaWin: 0 };
  }
  if (playedUci === node.best.uci && overrideMoveUci) {
    return { kind: 'sound_alt', playedUci, expectedUci, deltaWin: node.best.deltaWin ?? 0 };
  }
  const alt = node.alts.find((a) => a.uci === playedUci);
  if (alt) {
    return { kind: 'sound_alt', playedUci, expectedUci, deltaWin: alt.deltaWin };
  }
  return {
    kind: 'wrong',
    playedUci,
    expectedUci,
    refutationPv: node.best.pv,
  };
}

/**
 * Locks a repertoire node only when stability >= 21d AND the last 3 **unguided**
 * attempts were correct with median response time <= maxMedianMs.
 */
export function isNodeLocked(
  rec: Pick<RepertoireProgressRecord, 'card' | 'recentResults'>,
  maxMedianMs = 3000
): boolean {
  const stability = rec.card?.stability ?? 0;
  if (stability < 21) return false;
  const unguided = rec.recentResults.filter((r) => !r.guided);
  const last3 = unguided.slice(-3);
  if (last3.length < 3 || !last3.every((r) => r.ok)) return false;
  const sortedMs = last3.map((r) => r.ms).sort((a, b) => a - b);
  return sortedMs[1] <= maxMedianMs;
}

export function createInitialProgress(
  repId: string,
  nodeKey: string,
  now = new Date()
): RepertoireProgressRecord {
  const card = createEmptyCard(now);
  return {
    id: `${repId}|${nodeKey}`,
    repId,
    nodeKey,
    card,
    recentResults: [],
    attempts: 0,
    correct: 0,
    locked: false,
    due: card.due.getTime(),
  };
}

/**
 * Exact DP computation of Expected Flawless Depth (EFD) for a band.
 * When `lockedKeys` is provided, computes your *currently locked* EFD.
 */
export function computeRepertoireEfd(
  rep: CompiledRepertoire,
  band: OpeningBandId,
  lockedKeys?: Set<string>
): number {
  const ordered = Object.keys(rep.nodes).sort(
    (a, b) => (rep.nodes[a].ply ?? 0) - (rep.nodes[b].ply ?? 0)
  );
  const memo = new Map<string, number>();

  for (let i = ordered.length - 1; i >= 0; i--) {
    const key = ordered[i];
    const node = rep.nodes[key];
    if (node.kind === 'player') {
      if (lockedKeys && !lockedKeys.has(key)) {
        memo.set(key, 0);
        continue;
      }
      const nxtVal = node.next ? memo.get(node.next) ?? 0 : 0;
      memo.set(key, 1 + nxtVal);
    } else {
      const pmap = node.probs[band] ?? node.probs[rep.primaryBand] ?? {};
      let exp = 0;
      for (const [uci, childKey] of Object.entries(node.children)) {
        exp += (pmap[uci] ?? 0) * (memo.get(childKey) ?? 0);
      }
      memo.set(key, exp);
    }
  }

  return Math.round((memo.get(rep.root) ?? 0) * 100) / 100;
}

/**
 * Computes reach probabilities from root for every node under `band`.
 */
export function computeBandReachMap(
  rep: CompiledRepertoire,
  band: OpeningBandId
): Map<string, number> {
  const reach = new Map<string, number>();
  reach.set(rep.root, 1);

  const ordered = Object.keys(rep.nodes).sort(
    (a, b) => (rep.nodes[a].ply ?? 0) - (rep.nodes[b].ply ?? 0)
  );

  for (const key of ordered) {
    const r = reach.get(key) ?? 0;
    if (r <= 0) continue;
    const node = rep.nodes[key];
    if (node.kind === 'player') {
      if (node.next && rep.nodes[node.next]) {
        reach.set(node.next, (reach.get(node.next) ?? 0) + r);
      }
    } else {
      const pmap = node.probs[band] ?? node.probs[rep.primaryBand] ?? {};
      for (const [uci, childKey] of Object.entries(node.children)) {
        if (rep.nodes[childKey]) {
          const p = pmap[uci] ?? 0;
          if (p > 0) {
            reach.set(childKey, (reach.get(childKey) ?? 0) + r * p);
          }
        }
      }
    }
  }
  return reach;
}

/**
 * Finds the highest-reach UCI path from `rep.root` to `targetKey` for Path Replay.
 */
export function reconstructPathToNode(
  rep: CompiledRepertoire,
  targetKey: string,
  band: OpeningBandId
): string[] {
  if (targetKey === rep.root) return [];
  const parent = new Map<string, { prev: string; uci: string; score: number }>();
  const ordered = Object.keys(rep.nodes).sort(
    (a, b) => (rep.nodes[a].ply ?? 0) - (rep.nodes[b].ply ?? 0)
  );
  const reach = computeBandReachMap(rep, band);

  for (const key of ordered) {
    const node = rep.nodes[key];
    const r = reach.get(key) ?? 0;
    if (node.kind === 'player') {
      if (node.next && rep.nodes[node.next]) {
        const cur = parent.get(node.next);
        if (!cur || r > cur.score) {
          parent.set(node.next, { prev: key, uci: node.best.uci, score: r });
        }
      }
    } else {
      const pmap = node.probs[band] ?? node.probs[rep.primaryBand] ?? {};
      for (const [uci, childKey] of Object.entries(node.children)) {
        if (rep.nodes[childKey]) {
          const score = r * (pmap[uci] ?? 0.001);
          const cur = parent.get(childKey);
          if (!cur || score > cur.score) {
            parent.set(childKey, { prev: key, uci, score });
          }
        }
      }
    }
  }

  const moves: string[] = [];
  let cursor = targetKey;
  let guard = 0;
  while (cursor !== rep.root && guard < 64) {
    const edge = parent.get(cursor);
    if (!edge) break;
    moves.push(edge.uci);
    cursor = edge.prev;
    guard++;
  }
  return moves.reverse();
}

export function recommendBandForElo(elo?: number | null, source?: string | null): OpeningBandId {
  if (typeof elo !== 'number' || !Number.isFinite(elo)) return 'b1';
  const lichessApprox = source === 'chesscom' ? elo + 250 : elo;
  if (lichessApprox >= 2300) return 'b4';
  if (lichessApprox >= 1800) return 'b3';
  if (lichessApprox >= 1400) return 'b2';
  return 'b1';
}

/**
 * Picks a known opponent mistake (delta >= 3% win rate) for the "Opponent sometimes blunders" toggle.
 */
export function pickMistakeDeviation(
  rep: CompiledRepertoire,
  oppKey: string,
  rng: () => number = Math.random
): { uci: string; decoded: DecodedResponseCard } | null {
  const node = rep.nodes[oppKey];
  if (!node || node.kind !== 'opponent') return null;

  const candidates: Array<{ uci: string; decoded: DecodedResponseCard }> = [];
  for (const [uci, rawCard] of Object.entries(node.cards)) {
    const decoded = decodeResponseCard(rawCard);
    if (decoded.replyUci.length >= 4 && decoded.deltaWinPct >= 3) {
      candidates.push({ uci, decoded });
    }
  }
  if (candidates.length === 0) return null;
  const idx = Math.min(candidates.length - 1, Math.max(0, Math.floor(rng() * candidates.length)));
  return candidates[idx];
}
