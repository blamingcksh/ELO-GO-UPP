import { Chess, type PieceSymbol, type Square } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import type { Color } from '../types';
import { computeBoardPhysics, oppositeColor, PIECE_VALUES } from './physics';

export type VizPromptKind =
  | 'CHECK_ESCAPE'
  | 'NEXT_CHECK_SQUARE'
  | 'NEXT_CAPTURE_TARGET'
  | 'NEWLY_UNDEFENDED'
  | 'HANGING_PIECE'
  | 'DEFENDER_OF_PIECE'
  | 'ATTACKER_OF_PIECE';

export interface VizPromptResult {
  kind: VizPromptKind;
  prompt: string;
  targetSquares: Square[];
  proofShapes: DrawShape[];
  revealNote: string;
}

const PIECE_NAMES: Record<PieceSymbol, string> = {
  p: 'Pawn',
  n: 'Knight',
  b: 'Bishop',
  r: 'Rook',
  q: 'Queen',
  k: 'King',
};

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const;
const RANKS = ['1', '2', '3', '4', '5', '6', '7', '8'] as const;
const ALL_SQUARES: Square[] = [];
for (const r of RANKS) {
  for (const f of FILES) {
    ALL_SQUARES.push(`${f}${r}` as Square);
  }
}

function uniqueSquares(list: Square[]): Square[] {
  return Array.from(new Set(list));
}

function isTrivialLastSquareOnly(targets: Square[], lastMovedTo?: Square): boolean {
  return targets.length === 1 && lastMovedTo !== undefined && targets[0] === lastMovedTo;
}

function filterOutLastIfExtra(targets: Square[], lastMovedTo?: Square): Square[] {
  if (!lastMovedTo || targets.length <= 1) return targets;
  const withoutLast = targets.filter((sq) => sq !== lastMovedTo);
  return withoutLast.length > 0 ? withoutLast : targets;
}

export function buildVizPrompt(params: {
  startFen: string;
  finalFen: string;
  orientation: Color;
  pvUci: string[];
  roundIdx: number;
}): VizPromptResult {
  const { startFen, finalFen, orientation, pvUci, roundIdx } = params;
  const sim = new Chess(finalFen);
  const nextTurn = sim.turn() as Color;
  const nextSide = nextTurn === 'w' ? 'White' : 'Black';
  const lastUci = pvUci[pvUci.length - 1];
  const lastMovedTo =
    lastUci && lastUci.length >= 4 ? (lastUci.slice(2, 4) as Square) : undefined;
  const legalMoves = sim.moves({ verbose: true });

  const candidates: VizPromptResult[] = [];

  // A. Check escape / block / capture (must calculate king safety & check rays)
  if (sim.inCheck() && !sim.isCheckmate()) {
    const targets = uniqueSquares(legalMoves.map((m) => m.to));
    if (targets.length >= 1 && targets.length <= 4) {
      const seenEdges = new Set<string>();
      const proofShapes: DrawShape[] = [];
      for (const m of legalMoves) {
        const edge = `${m.from}-${m.to}`;
        if (seenEdges.has(edge)) continue;
        seenEdges.add(edge);
        proofShapes.push({ orig: m.from as Key, dest: m.to as Key, brush: 'green' });
        if (proofShapes.length >= 4) break;
      }
      candidates.push({
        kind: 'CHECK_ESCAPE',
        prompt: `After these moves, ${nextSide} is in Check — tap a legal escape, block, or capture square`,
        targetSquares: targets,
        proofShapes,
        revealNote: `Legal check defenses: ${targets.join(', ')}`,
      });
    }
  }

  // B. Next checking square (must visualize empty lines/knight hops to the king)
  if (!sim.inCheck()) {
    const checkMoves = legalMoves.filter((m) => m.san.includes('+') || m.san.includes('#'));
    const targets = uniqueSquares(checkMoves.map((m) => m.to));
    if (targets.length >= 1 && targets.length <= 4) {
      const seenEdges = new Set<string>();
      const proofShapes: DrawShape[] = [];
      for (const m of checkMoves) {
        const edge = `${m.from}-${m.to}`;
        if (seenEdges.has(edge)) continue;
        seenEdges.add(edge);
        proofShapes.push({ orig: m.from as Key, dest: m.to as Key, brush: 'green' });
        if (proofShapes.length >= 4) break;
      }
      candidates.push({
        kind: 'NEXT_CHECK_SQUARE',
        prompt: `After these moves, tap a square where ${nextSide} can give Check next`,
        targetSquares: targets,
        proofShapes,
        revealNote: `${nextSide} check square${targets.length > 1 ? 's' : ''}: ${targets.join(', ')}`,
      });
    }
  }

  // C. Next capture target (non-pawn piece that nextSide can capture)
  if (!sim.inCheck()) {
    const pieceCaptures = legalMoves.filter((m) => m.captured && m.captured !== 'p');
    const targets = uniqueSquares(pieceCaptures.map((m) => m.to));
    if (targets.length >= 1 && targets.length <= 3 && !isTrivialLastSquareOnly(targets, lastMovedTo)) {
      const seenEdges = new Set<string>();
      const proofShapes: DrawShape[] = [];
      for (const m of pieceCaptures) {
        const edge = `${m.from}-${m.to}`;
        if (seenEdges.has(edge)) continue;
        seenEdges.add(edge);
        proofShapes.push({ orig: m.from as Key, dest: m.to as Key, brush: 'green' });
        if (proofShapes.length >= 4) break;
      }
      candidates.push({
        kind: 'NEXT_CAPTURE_TARGET',
        prompt: `After these moves, tap an enemy piece ${nextSide} can capture next`,
        targetSquares: targets,
        proofShapes,
        revealNote: `Capturable piece${targets.length > 1 ? 's' : ''}: ${targets.join(', ')}`,
      });
    }
  }

  // D. Newly undefended piece
  const beforePhys = computeBoardPhysics(startFen, orientation);
  const afterPhys = computeBoardPhysics(finalFen, orientation);
  const beforeUndef = new Set([
    ...beforePhys.enemyUndefendedSquares,
    ...beforePhys.undefendedSquares,
  ]);
  const allAfterUndef = uniqueSquares([
    ...afterPhys.enemyUndefendedSquares,
    ...afterPhys.undefendedSquares,
  ]);
  const newlyUndefRaw = allAfterUndef.filter((sq) => !beforeUndef.has(sq));
  const newlyUndef = filterOutLastIfExtra(newlyUndefRaw, lastMovedTo);
  if (
    newlyUndef.length >= 1 &&
    newlyUndef.length <= 4 &&
    !isTrivialLastSquareOnly(newlyUndef, lastMovedTo)
  ) {
    candidates.push({
      kind: 'NEWLY_UNDEFENDED',
      prompt: 'After these moves, tap a piece left newly unprotected',
      targetSquares: newlyUndef,
      proofShapes: [],
      revealNote: `Newly unprotected: ${newlyUndef.join(', ')}`,
    });
  }

  // E. Hanging piece (under attack & under-defended)
  const physNext = computeBoardPhysics(finalFen, nextTurn);
  const hangingAll = uniqueSquares([
    ...physNext.enemyHangingSquares,
    ...physNext.hangingSquares,
  ]);
  const nonPawnHanging = hangingAll.filter((sq) => {
    const p = sim.get(sq);
    return p && p.type !== 'p';
  });
  const hangingPick = nonPawnHanging.length >= 1 && nonPawnHanging.length <= 4 ? nonPawnHanging : hangingAll;
  const hangingTargets = filterOutLastIfExtra(hangingPick, lastMovedTo);
  if (
    hangingTargets.length >= 1 &&
    hangingTargets.length <= 4 &&
    !isTrivialLastSquareOnly(hangingTargets, lastMovedTo)
  ) {
    const proofShapes: DrawShape[] = [];
    for (const sq of hangingTargets) {
      const piece = sim.get(sq);
      if (!piece) continue;
      for (const att of sim.attackers(sq, oppositeColor(piece.color))) {
        proofShapes.push({ orig: att as Key, dest: sq as Key, brush: 'green' });
        if (proofShapes.length >= 4) break;
      }
      if (proofShapes.length >= 4) break;
    }
    candidates.push({
      kind: 'HANGING_PIECE',
      prompt: 'After these moves, tap a piece that is now hanging (under attack)',
      targetSquares: hangingTargets,
      proofShapes,
      revealNote: `Hanging piece${hangingTargets.length > 1 ? 's' : ''}: ${hangingTargets.join(', ')}`,
    });
  }

  // F & G. Defender / Attacker of a non-pawn piece
  interface PieceRelationCandidate {
    sq: Square;
    pieceType: PieceSymbol;
    color: Color;
    related: Square[];
    attacked: boolean;
  }
  const defenderCandidates: PieceRelationCandidate[] = [];
  const attackerCandidates: PieceRelationCandidate[] = [];

  for (const sq of ALL_SQUARES) {
    const piece = sim.get(sq);
    if (!piece || piece.type === 'k' || piece.type === 'p') continue;
    const opp = oppositeColor(piece.color);
    const enemyAtts = uniqueSquares(sim.attackers(sq, opp));
    const friendlyDefsAll = uniqueSquares(sim.attackers(sq, piece.color));
    const nonKingDefs = friendlyDefsAll.filter((d) => sim.get(d)?.type !== 'k');
    const friendlyDefs = nonKingDefs.length > 0 ? nonKingDefs : friendlyDefsAll;

    if (
      friendlyDefs.length >= 1 &&
      friendlyDefs.length <= 2 &&
      !isTrivialLastSquareOnly(friendlyDefs, lastMovedTo)
    ) {
      defenderCandidates.push({
        sq,
        pieceType: piece.type,
        color: piece.color,
        related: friendlyDefs,
        attacked: enemyAtts.length > 0,
      });
    }

    if (
      enemyAtts.length >= 1 &&
      enemyAtts.length <= 2 &&
      !isTrivialLastSquareOnly(enemyAtts, lastMovedTo)
    ) {
      attackerCandidates.push({
        sq,
        pieceType: piece.type,
        color: piece.color,
        related: enemyAtts,
        attacked: true,
      });
    }
  }

  if (defenderCandidates.length > 0) {
    defenderCandidates.sort(
      (a, b) =>
        Number(b.attacked) - Number(a.attacked) ||
        PIECE_VALUES[b.pieceType] - PIECE_VALUES[a.pieceType]
    );
    const pick = defenderCandidates[roundIdx % defenderCandidates.length];
    const sideLabel = pick.color === 'w' ? 'White' : 'Black';
    candidates.push({
      kind: 'DEFENDER_OF_PIECE',
      prompt: `After these moves, tap a piece defending ${sideLabel}'s ${PIECE_NAMES[pick.pieceType]} on ${pick.sq}`,
      targetSquares: pick.related,
      proofShapes: [
        { orig: pick.sq as Key, brush: 'yellow' },
        ...pick.related.map((defSq) => ({
          orig: defSq as Key,
          dest: pick.sq as Key,
          brush: 'green' as const,
        })),
      ],
      revealNote: `Defending ${pick.sq}: ${pick.related.join(', ')}`,
    });
  }

  if (attackerCandidates.length > 0) {
    attackerCandidates.sort(
      (a, b) => PIECE_VALUES[b.pieceType] - PIECE_VALUES[a.pieceType]
    );
    const pick = attackerCandidates[roundIdx % attackerCandidates.length];
    const sideLabel = pick.color === 'w' ? 'White' : 'Black';
    candidates.push({
      kind: 'ATTACKER_OF_PIECE',
      prompt: `After these moves, tap a piece attacking ${sideLabel}'s ${PIECE_NAMES[pick.pieceType]} on ${pick.sq}`,
      targetSquares: pick.related,
      proofShapes: [
        { orig: pick.sq as Key, brush: 'yellow' },
        ...pick.related.map((attSq) => ({
          orig: attSq as Key,
          dest: pick.sq as Key,
          brush: 'green' as const,
        })),
      ],
      revealNote: `Attacking ${pick.sq}: ${pick.related.join(', ')}`,
    });
  }

  if (candidates.length > 0) {
    return candidates[roundIdx % candidates.length];
  }

  // Guaranteed non-giveaway fallbacks for ultra-sparse endgames
  const anyCaptures = legalMoves.filter((m) => Boolean(m.captured));
  if (anyCaptures.length > 0) {
    const targets = uniqueSquares(anyCaptures.map((m) => m.to));
    return {
      kind: 'NEXT_CAPTURE_TARGET',
      prompt: `After these moves, tap an enemy piece or pawn ${nextSide} can capture next`,
      targetSquares: targets,
      proofShapes: anyCaptures
        .slice(0, 4)
        .map((m) => ({ orig: m.from as Key, dest: m.to as Key, brush: 'green' as const })),
      revealNote: `Capturable target${targets.length > 1 ? 's' : ''}: ${targets.join(', ')}`,
    };
  }

  if (allAfterUndef.length > 0) {
    const targets = allAfterUndef.slice(0, 4);
    return {
      kind: 'NEWLY_UNDEFENDED',
      prompt: 'After these moves, tap an unprotected piece on the board',
      targetSquares: targets,
      proofShapes: [],
      revealNote: `Unprotected: ${targets.join(', ')}`,
    };
  }

  for (const sq of ALL_SQUARES) {
    const piece = sim.get(sq);
    if (!piece || piece.type === 'k') continue;
    const defs = uniqueSquares(sim.attackers(sq, piece.color));
    if (defs.length > 0) {
      const sideLabel = piece.color === 'w' ? 'White' : 'Black';
      return {
        kind: 'DEFENDER_OF_PIECE',
        prompt: `After these moves, tap a piece defending ${sideLabel}'s ${PIECE_NAMES[piece.type]} on ${sq}`,
        targetSquares: defs,
        proofShapes: [
          { orig: sq as Key, brush: 'yellow' },
          ...defs.slice(0, 4).map((d) => ({
            orig: d as Key,
            dest: sq as Key,
            brush: 'green' as const,
          })),
        ],
        revealNote: `Defending ${sq}: ${defs.join(', ')}`,
      };
    }
  }

  const checkFallback = legalMoves.filter((m) => m.san.includes('+') || m.san.includes('#'));
  const moveChoices = checkFallback.length > 0 ? checkFallback : legalMoves;
  const fallbackTargets = uniqueSquares(moveChoices.slice(0, 4).map((m) => m.to));
  return {
    kind: 'NEXT_CHECK_SQUARE',
    prompt:
      checkFallback.length > 0
        ? `After these moves, tap a square where ${nextSide} can give Check next`
        : `After these moves, tap a legal destination square for ${nextSide}'s next move`,
    targetSquares: fallbackTargets.length > 0 ? fallbackTargets : (ALL_SQUARES.filter((s) => Boolean(sim.get(s))).slice(0, 1)),
    proofShapes: moveChoices
      .slice(0, 4)
      .map((m) => ({ orig: m.from as Key, dest: m.to as Key, brush: 'green' as const })),
    revealNote: `Valid squares: ${fallbackTargets.join(', ')}`,
  };
}
