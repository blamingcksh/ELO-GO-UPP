import { Chess } from 'chess.js';
import type {
  CompiledRepertoire,
  CustomRepertoirePatch,
  CustomRepertoireRecord,
  NoveltyRecord,
  OpeningBandId,
  RepertoireOpponentNode,
  RepertoirePlayerNode,
  RepertoireProgressRecord,
} from '../types';
import { normalizePositionFen } from './openingLeaks';
import { computeBandReachMap, decodeResponseCard, type DecodedResponseCard } from './openingTrainer';
import { applyUciMove } from './physics';

export interface OpeningOverlayResult {
  rep: CompiledRepertoire;
  overlayNodeKeys: Set<string>;
}

function insertPatchIntoNodes(
  nodes: CompiledRepertoire['nodes'],
  patch: CustomRepertoirePatch,
  overlayNodeKeys: Set<string>,
  label?: string
): void {
  if (!patch.nodeKey || !patch.replyUci) return;

  // Find the parent opponent node whose FEN + opponentMoveUci leads to patch.nodeKey
  let parentOppKey: string | null = null;
  if (patch.opponentMoveUci) {
    for (const [k, node] of Object.entries(nodes)) {
      if (node.kind !== 'opponent') continue;
      if (node.children[patch.opponentMoveUci] === patch.nodeKey) {
        parentOppKey = k;
        break;
      }
      // Check if applying opponentMoveUci from this opponent node lands on patch.nodeKey
      if (node.ply === patch.ply - 1) {
        try {
          const sim = new Chess(node.fen);
          const mv = applyUciMove(sim, patch.opponentMoveUci);
          if (mv && normalizePositionFen(sim.fen()) === patch.nodeKey) {
            parentOppKey = k;
            break;
          }
        } catch {
          // skip invalid FEN
        }
      }
    }
  }

  const pv = patch.pvUci.length > 0 ? patch.pvUci : [patch.replyUci];
  const syntheticNode: RepertoirePlayerNode = {
    kind: 'player',
    fen: patch.fen,
    ply: patch.ply,
    reach: { b1: 0.05, b2: 0.05, b3: 0.05, b4: 0.05 },
    best: {
      uci: patch.replyUci,
      cp: 0,
      winStm: 50,
      deltaWin: Math.max(0, patch.deltaWinPct),
      pv,
    },
    alts: [],
    explanation:
      label ??
      (patch.source === 'novelty_promotion'
        ? 'Promoted from Lab'
        : patch.source === 'compiled_card'
          ? 'GM deviation punishment'
          : 'Your saved game fix'),
    next: null,
  };

  if (!nodes[patch.nodeKey]) {
    nodes[patch.nodeKey] = syntheticNode;
    overlayNodeKeys.add(patch.nodeKey);
  }

  if (parentOppKey) {
    const oppNode = nodes[parentOppKey] as RepertoireOpponentNode;
    if (!oppNode.children[patch.opponentMoveUci]) {
      nodes[parentOppKey] = {
        ...oppNode,
        children: {
          ...oppNode.children,
          [patch.opponentMoveUci]: patch.nodeKey,
        },
      };
    }
  }
}

/**
 * Non-destructively merges `db.customRepertoires` patches and promoted `SOUND` novelties
 * matching this repertoire into its DAG so they are immediately drillable in Opening SRS
 * and honored by `auditGameAgainstRepertoire`.
 */
export function applyOpeningOverlay(
  rep: CompiledRepertoire,
  customReps: CustomRepertoireRecord[] = [],
  novelties: NoveltyRecord[] = []
): OpeningOverlayResult {
  const matchingReps = customReps.filter((c) => c.repId === rep.id && c.patches.length > 0);
  const soundNovelties = novelties.filter(
    (n) =>
      n.soundnessVerdict === 'SOUND' &&
      !n.is960 &&
      n.movesUci.length >= 2 &&
      n.movesUci.length <= 16 &&
      (!n.userColor || n.userColor === rep.color)
  );

  if (matchingReps.length === 0 && soundNovelties.length === 0) {
    return { rep, overlayNodeKeys: new Set() };
  }

  const nextNodes: CompiledRepertoire['nodes'] = { ...rep.nodes };
  const overlayNodeKeys = new Set<string>();

  for (const cr of matchingReps) {
    for (const patch of cr.patches) {
      insertPatchIntoNodes(nextNodes, patch, overlayNodeKeys);
    }
  }

  // Merge sound Lab novelties whose prefix diverges from an existing opponent node
  for (const nov of soundNovelties) {
    try {
      const sim = new Chess(nov.startFen);
      for (let i = 0; i < nov.movesUci.length - 1; i++) {
        const oppUci = nov.movesUci[i];
        const oppKey = normalizePositionFen(sim.fen());
        const existingNode = nextNodes[oppKey];
        const mv = applyUciMove(sim, oppUci);
        if (!mv) break;
        const afterFen = sim.fen();
        const afterKey = normalizePositionFen(afterFen);
        if (existingNode?.kind === 'opponent' && !existingNode.children[oppUci]) {
          const replyUci = nov.movesUci[i + 1];
          if (replyUci) {
            insertPatchIntoNodes(
              nextNodes,
              {
                nodeKey: afterKey,
                fen: afterFen,
                ply: i + 1,
                opponentMoveUci: oppUci,
                replyUci,
                pvUci: nov.movesUci.slice(i + 1, i + 7),
                deltaWinPct: 0,
                source: 'novelty_promotion',
                createdAt: nov.createdAt,
              },
              overlayNodeKeys,
              `Promoted novelty: ${nov.name}`
            );
          }
          break;
        }
      }
    } catch {
      // ignore invalid novelty FEN
    }
  }

  if (overlayNodeKeys.size === 0) {
    return { rep, overlayNodeKeys };
  }

  return {
    rep: {
      ...rep,
      nodes: nextNodes,
      playerNodes: Object.values(nextNodes).filter((n) => n.kind === 'player').length,
    },
    overlayNodeKeys,
  };
}

export interface DeviationPunishCard {
  id: string;
  repId: string;
  oppNodeKey: string;
  oppFen: string;
  ply: number;
  opponentMoveUci: string;
  decoded: DecodedResponseCard;
  score: number;
}

/**
 * Extracts high-reach SF19-verified deviation punishment cards (delta >= 3.0%)
 * for first-class `opening_deviation_punish` SRS practice.
 */
export function extractHighReachDeviationCards(
  rep: CompiledRepertoire,
  band: OpeningBandId,
  progressMap: Map<string, RepertoireProgressRecord>,
  limit = 12
): DeviationPunishCard[] {
  const reachMap = computeBandReachMap(rep, band);
  const items: DeviationPunishCard[] = [];

  for (const [oppKey, node] of Object.entries(rep.nodes)) {
    if (node.kind !== 'opponent') continue;
    const nodeReach = reachMap.get(oppKey) ?? 0;
    if (nodeReach < 0.005) continue;
    const pmap = node.probs[band] ?? node.probs[rep.primaryBand] ?? {};

    for (const [uci, rawCard] of Object.entries(node.cards)) {
      const decoded = decodeResponseCard(rawCard);
      if (!decoded.replyUci || decoded.deltaWinPct < 3.0) continue;
      const moveProb = Math.max(0.02, pmap[uci] ?? 0.02);
      const cardId = `dev|${oppKey}|${uci}`;
      const existing = progressMap.get(`${rep.id}|${cardId}`);
      const dueBoost = existing && existing.due <= Date.now() ? 1.5 : 1;
      const score = nodeReach * moveProb * decoded.deltaWinPct * dueBoost;
      items.push({
        id: cardId,
        repId: rep.id,
        oppNodeKey: oppKey,
        oppFen: node.fen,
        ply: node.ply,
        opponentMoveUci: uci,
        decoded,
        score,
      });
    }
  }

  return items.sort((a, b) => b.score - a.score).slice(0, limit);
}
