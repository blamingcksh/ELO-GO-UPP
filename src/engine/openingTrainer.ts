import { createEmptyCard, fsrs, generatorParameters, Rating } from 'ts-fsrs';
import type {
  CompactResponseCard,
  CompiledRepertoire,
  DeviationTagCode,
  DeviationTagName,
  OpeningBandId,
  RepertoireOpponentNode,
  RepertoirePlayerNode,
  RepertoireProgressRecord,
} from '../types';

const openingFsrs = fsrs(
  generatorParameters({
    request_retention: 0.92,
    maximum_interval: 180,
    enable_fuzz: true,
  })
);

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

export function computeSpeedFsrsGrade(
  outcome: 'perfect' | 'sound_alt' | 'wrong',
  elapsedMs: number
): Rating {
  if (outcome === 'wrong') return Rating.Again;
  if (outcome === 'sound_alt') return Rating.Hard;
  if (elapsedMs > 6000) return Rating.Hard;
  if (elapsedMs > 2500) return Rating.Good;
  return Rating.Easy;
}

export function isNodeLocked(rec: Pick<RepertoireProgressRecord, 'card' | 'recentResults'>): boolean {
  const stability = rec.card?.stability ?? 0;
  if (stability < 21) return false;
  const last3 = rec.recentResults.slice(-3);
  if (last3.length < 3 || !last3.every((r) => r.ok)) return false;
  const sortedMs = last3.map((r) => r.ms).sort((a, b) => a - b);
  return sortedMs[1] < 3000;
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

export function applyOpeningReview(
  existing: RepertoireProgressRecord | undefined,
  repId: string,
  nodeKey: string,
  outcome: 'perfect' | 'sound_alt' | 'wrong',
  elapsedMs: number,
  now = new Date()
): RepertoireProgressRecord {
  const base = existing ?? createInitialProgress(repId, nodeKey, now);
  const grade = computeSpeedFsrsGrade(outcome, elapsedMs);
  const nextCard = openingFsrs.next(base.card, now, grade as unknown as 1 | 2 | 3 | 4).card;
  const ok = outcome !== 'wrong';
  const nextRecent = [...base.recentResults, { ok, ms: Math.max(0, Math.round(elapsedMs)), at: now.getTime() }].slice(-10);

  const nextRec: RepertoireProgressRecord = {
    ...base,
    card: nextCard,
    recentResults: nextRecent,
    attempts: base.attempts + 1,
    correct: base.correct + (ok ? 1 : 0),
    due: nextCard.due.getTime(),
    locked: false,
  };
  nextRec.locked = isNodeLocked(nextRec);
  return nextRec;
}

/**
 * Exact DP computation of Expected Flawless Depth (EFD) for a band.
 * When `lockedSet` is provided, computes your *currently locked* EFD.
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

export function buildLearnQueue(
  rep: CompiledRepertoire,
  progressMap: Map<string, RepertoireProgressRecord>,
  band: OpeningBandId,
  limit = 8
): Array<{ key: string; node: RepertoirePlayerNode; reach: number; chunk: 1 | 2 | 3 }> {
  const reach = computeBandReachMap(rep, band);
  const items: Array<{ key: string; node: RepertoirePlayerNode; reach: number; chunk: 1 | 2 | 3 }> = [];

  for (const [key, node] of Object.entries(rep.nodes)) {
    if (node.kind !== 'player') continue;
    const prog = progressMap.get(`${rep.id}|${key}`);
    if (prog && prog.attempts > 0) continue;
    const moveNo = Math.floor(node.ply / 2) + 1;
    const chunk: 1 | 2 | 3 = moveNo <= 4 ? 1 : moveNo <= 8 ? 2 : 3;
    items.push({ key, node, reach: reach.get(key) ?? 0, chunk });
  }

  return items.sort((a, b) => b.reach - a.reach || a.node.ply - b.node.ply).slice(0, limit);
}

export function buildReviewQueue(
  rep: CompiledRepertoire,
  progressMap: Map<string, RepertoireProgressRecord>,
  band: OpeningBandId,
  now = Date.now(),
  limit = 20
): Array<{ key: string; node: RepertoirePlayerNode; progress: RepertoireProgressRecord; coldStart: boolean }> {
  const reach = computeBandReachMap(rep, band);
  const due: Array<{ key: string; node: RepertoirePlayerNode; progress: RepertoireProgressRecord; reach: number }> = [];

  for (const [key, node] of Object.entries(rep.nodes)) {
    if (node.kind !== 'player') continue;
    const prog = progressMap.get(`${rep.id}|${key}`);
    if (!prog || prog.attempts === 0 || prog.due > now) continue;
    due.push({ key, node, progress: prog, reach: reach.get(key) ?? 0 });
  }

  due.sort((a, b) => b.reach - a.reach || a.progress.due - b.progress.due);
  return due.slice(0, limit).map((item, idx) => ({
    key: item.key,
    node: item.node,
    progress: item.progress,
    // 70% Path Replay, 30% Cold Start (every 3rd/10th card starting at index 2)
    coldStart: idx % 10 === 2 || idx % 10 === 5 || idx % 10 === 9,
  }));
}

export interface CurveballItem {
  id: string;
  parentNodeKey: string;
  parentFen: string;
  ply: number;
  deviationUci: string;
  prob: number;
  decoded: DecodedResponseCard;
}

export function buildCurveballPool(
  rep: CompiledRepertoire,
  band: OpeningBandId,
  limit = 120
): CurveballItem[] {
  const reach = computeBandReachMap(rep, band);
  const items: CurveballItem[] = [];

  for (const [key, node] of Object.entries(rep.nodes)) {
    if (node.kind !== 'opponent') continue;
    const r = reach.get(key) ?? 0;
    if (r < 0.005) continue;
    const pmap = node.probs[band] ?? node.probs[rep.primaryBand] ?? {};

    for (const [uci, rawCard] of Object.entries(node.cards)) {
      const decoded = decodeResponseCard(rawCard);
      if (!decoded.replyUci) continue;
      const prob = Math.max(0.001, pmap[uci] ?? 0.001);
      // Prioritize deviations that are either frequent OR punish-worthy traps
      const weight = r * prob * (decoded.deltaWinPct >= 3 ? 2.5 : 1);
      items.push({
        id: `${key}|${uci}`,
        parentNodeKey: key,
        parentFen: node.fen,
        ply: node.ply,
        deviationUci: uci,
        prob: weight,
        decoded,
      });
    }
  }

  return items.sort((a, b) => b.prob - a.prob).slice(0, limit);
}

/**
 * Adversarial Gauntlet opponent selector: weights moves by `prob * (1 + kappa * weakness)`.
 */
export function pickAdversarialOpponentMove(
  node: RepertoireOpponentNode,
  band: OpeningBandId,
  primaryBand: OpeningBandId,
  weaknessByChildKey: Map<string, number>,
  kappa = 2.0,
  rng: () => number = Math.random
): string | null {
  const pmap = node.probs[band] ?? node.probs[primaryBand] ?? {};
  const entries = Object.entries(node.children);
  if (entries.length === 0) return null;

  const weighted = entries.map(([uci, childKey]) => {
    const baseProb = Math.max(0.01, pmap[uci] ?? 0.01);
    const weakness = Math.max(0, Math.min(1, weaknessByChildKey.get(childKey) ?? 0));
    return { uci, w: baseProb * (1 + kappa * weakness) };
  });

  const total = weighted.reduce((acc, x) => acc + x.w, 0);
  let r = rng() * total;
  for (const item of weighted) {
    r -= item.w;
    if (r <= 0) return item.uci;
  }
  return weighted[weighted.length - 1].uci;
}

export function recommendBandForElo(elo?: number | null, source?: string | null): OpeningBandId {
  if (typeof elo !== 'number' || !Number.isFinite(elo)) return 'b1';
  const lichessApprox = source === 'chesscom' ? elo + 250 : elo;
  if (lichessApprox >= 2300) return 'b4';
  if (lichessApprox >= 1800) return 'b3';
  if (lichessApprox >= 1400) return 'b2';
  return 'b1';
}

export type NodeStatus = 'new' | 'due' | 'learned';

export function getNodeStatus(
  rec: RepertoireProgressRecord | undefined,
  now = Date.now()
): NodeStatus {
  if (!rec || rec.attempts === 0) return 'new';
  return rec.due <= now ? 'due' : 'learned';
}

/**
 * Bottom-up DP: how much unfinished work (new/due moves) is reachable below each node.
 */
export function computeSubtreeNeed(
  rep: CompiledRepertoire,
  progressMap: Map<string, RepertoireProgressRecord>,
  now = Date.now()
): Map<string, number> {
  const ordered = Object.keys(rep.nodes).sort(
    (a, b) => (rep.nodes[b].ply ?? 0) - (rep.nodes[a].ply ?? 0)
  );
  const memo = new Map<string, number>();

  for (const key of ordered) {
    const node = rep.nodes[key];
    if (node.kind === 'player') {
      const status = getNodeStatus(progressMap.get(`${rep.id}|${key}`), now);
      const ownWeight = status === 'due' ? 3 : status === 'new' ? 2 : 0.1;
      const childNeed = node.next ? memo.get(node.next) ?? 0 : 0;
      memo.set(key, ownWeight + childNeed);
    } else {
      let maxChild = 0;
      for (const childKey of Object.values(node.children)) {
        const val = memo.get(childKey) ?? 0;
        if (val > maxChild) maxChild = val;
      }
      memo.set(key, maxChild);
    }
  }

  return memo;
}

/**
 * Default Practice opponent reply picker: popularity at this rating level,
 * nudged toward branches that still have new or due moves.
 */
export function pickPracticeReply(
  rep: CompiledRepertoire,
  oppKey: string,
  band: OpeningBandId,
  need: Map<string, number>,
  rng: () => number = Math.random
): string | null {
  const node = rep.nodes[oppKey];
  if (!node || node.kind !== 'opponent') return null;

  const entries = Object.entries(node.children).filter(([, childKey]) => Boolean(rep.nodes[childKey]));
  if (entries.length === 0) return null;

  const pmap = node.probs[band] ?? node.probs[rep.primaryBand] ?? {};
  const weighted = entries.map(([uci, childKey]) => {
    const baseProb = Math.max(0.01, pmap[uci] ?? 0.01);
    const w = Math.pow(baseProb, 0.7) * (0.15 + (need.get(childKey) ?? 0));
    return { uci, w };
  });

  const total = weighted.reduce((acc, x) => acc + x.w, 0);
  if (total <= 0) return weighted[0].uci;
  let r = rng() * total;
  for (const item of weighted) {
    r -= item.w;
    if (r <= 0) return item.uci;
  }
  return weighted[weighted.length - 1].uci;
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

export function summarizeRepertoireProgress(
  rep: CompiledRepertoire,
  progressMap: Map<string, RepertoireProgressRecord>,
  now = Date.now()
): { learned: number; total: number; due: number } {
  let total = 0;
  let learned = 0;
  let due = 0;

  for (const [key, node] of Object.entries(rep.nodes)) {
    if (node.kind !== 'player') continue;
    total++;
    const status = getNodeStatus(progressMap.get(`${rep.id}|${key}`), now);
    if (status !== 'new') learned++;
    if (status === 'due') due++;
  }

  return { learned, total, due };
}
