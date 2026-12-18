import { Chess, type Move, type PieceSymbol, type Square } from 'chess.js';
import type { CausalAnalysis, Color, Motif } from '../types';

export const PIECE_VALUES: Record<PieceSymbol, number> = {
  p: 1,
  n: 3,
  b: 3.1,
  r: 5,
  q: 9,
  k: 99,
};

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const;
const RANKS = ['1', '2', '3', '4', '5', '6', '7', '8'] as const;
const ALL_SQUARES: Square[] = [];
for (const r of RANKS) {
  for (const f of FILES) {
    ALL_SQUARES.push(`${f}${r}` as Square);
  }
}

const CENTER_SQUARES: Square[] = ['d4', 'e4', 'd5', 'e5', 'c4', 'f4', 'c5', 'f5'];

export interface BoardPhysics {
  kingRingPressure: number; // attackers - defenders around enemy king
  enemyKingAttackers: number;
  enemyKingDefenders: number;
  hangingSquares: Square[]; // own pieces currently hanging/under-defended
  enemyHangingSquares: Square[]; // enemy pieces currently hanging/under-defended
  undefendedSquares: Square[]; // own strictly undefended pieces (0 defenders, incl. king)
  enemyUndefendedSquares: Square[]; // enemy strictly undefended pieces (0 defenders, incl. king)
  overloadedSquares: Square[]; // enemy pieces uniquely defending 2+ attacked squares
  ownOverloadedSquares: Square[];
  mobility: number;
  centerControl: number;
  openKingFiles: number;
  pawnStructureHash: string;
}

export function oppositeColor(c: Color): Color {
  return c === 'w' ? 'b' : 'w';
}

export function uciToMoveObj(uci: string): { from: Square; to: Square; promotion?: PieceSymbol } {
  const from = uci.slice(0, 2) as Square;
  const to = uci.slice(2, 4) as Square;
  const promo = uci.length > 4 ? (uci[4] as PieceSymbol) : undefined;
  return promo ? { from, to, promotion: promo } : { from, to };
}

export function moveToUci(m: Pick<Move, 'from' | 'to' | 'promotion'>): string {
  return `${m.from}${m.to}${m.promotion ?? ''}`;
}

export function applyUciMove(chess: Chess, uci: string): Move | null {
  try {
    return chess.move(uciToMoveObj(uci));
  } catch {
    return null;
  }
}

export function uciToSan(fen: string, uci: string): string {
  try {
    const chess = new Chess(fen);
    const mv = applyUciMove(chess, uci);
    return mv ? mv.san : uci;
  } catch {
    return uci;
  }
}

export function pvUciToSan(fen: string, pvUci: string[]): string {
  try {
    const chess = new Chess(fen);
    const out: string[] = [];
    for (const uci of pvUci) {
      const mv = applyUciMove(chess, uci);
      if (!mv) break;
      out.push(mv.san);
    }
    return out.length > 0 ? out.join(' ') : pvUci.join(' ');
  } catch {
    return pvUci.join(' ');
  }
}

export function withFlippedTurn(fen: string): string | null {
  const chess = new Chess(fen);
  if (chess.inCheck()) return null;
  const parts = fen.split(' ');
  if (parts.length < 4) return null;
  parts[1] = parts[1] === 'w' ? 'b' : 'w';
  parts[3] = '-'; // clear ep square
  const candidate = parts.join(' ');
  try {
    const check = new Chess(candidate);
    return check.fen();
  } catch {
    return null;
  }
}

function getKingRing(kingSq: Square): Square[] {
  const fIdx = FILES.indexOf(kingSq[0] as (typeof FILES)[number]);
  const rIdx = RANKS.indexOf(kingSq[1] as (typeof RANKS)[number]);
  const ring: Square[] = [];
  for (let df = -1; df <= 1; df++) {
    for (let dr = -1; dr <= 1; dr++) {
      const nf = fIdx + df;
      const nr = rIdx + dr;
      if (nf >= 0 && nf < 8 && nr >= 0 && nr < 8) {
        ring.push(`${FILES[nf]}${RANKS[nr]}` as Square);
      }
    }
  }
  return ring;
}

function getLegalMoveCountForColor(fen: string, color: Color): number {
  const parts = fen.split(' ');
  if (parts[1] === color) {
    return new Chess(fen).moves().length;
  }
  parts[1] = color;
  parts[3] = '-';
  try {
    return new Chess(parts.join(' ')).moves().length;
  } catch {
    return 0;
  }
}

function findHangingAndOverloaded(chess: Chess, targetColor: Color): {
  hanging: Square[];
  undefended: Square[];
  overloaded: Square[];
} {
  const attackerColor = oppositeColor(targetColor);
  const hanging: Square[] = [];
  const undefended: Square[] = [];
  const defenseResponsibility = new Map<Square, number>();

  for (const sq of ALL_SQUARES) {
    const piece = chess.get(sq);
    if (!piece || piece.color !== targetColor || piece.type === 'k') continue;

    const attackers = chess.attackers(sq, attackerColor);
    const defenders = chess.attackers(sq, targetColor);

    // Strictly undefended (0 defenders, including king): all loose minor/major pieces, plus undefended attacked pawns
    if (defenders.length === 0 && (piece.type !== 'p' || attackers.length > 0)) {
      undefended.push(sq);
    }

    if (attackers.length === 0) continue;

    const minAttackerVal = Math.min(
      ...attackers.map((aSq) => {
        const ap = chess.get(aSq);
        return ap ? PIECE_VALUES[ap.type] : 99;
      })
    );

    if (defenders.length === 0 || attackers.length > defenders.length || minAttackerVal < PIECE_VALUES[piece.type]) {
      hanging.push(sq);
    }

    if (defenders.length === 1) {
      const soleDef = defenders[0];
      defenseResponsibility.set(soleDef, (defenseResponsibility.get(soleDef) ?? 0) + 1);
    }
  }

  const overloaded: Square[] = [];
  for (const [defSq, count] of defenseResponsibility.entries()) {
    if (count >= 2) overloaded.push(defSq);
  }

  return { hanging, undefended, overloaded };
}

export function computePawnStructureHash(fen: string): string {
  const chess = new Chess(fen);
  const whitePawns: string[] = [];
  const blackPawns: string[] = [];
  for (const sq of ALL_SQUARES) {
    const p = chess.get(sq);
    if (p?.type === 'p') {
      if (p.color === 'w') whitePawns.push(sq);
      else blackPawns.push(sq);
    }
  }
  return `w:${whitePawns.join(',')}|b:${blackPawns.join(',')}`;
}

export function classifyStructureLabel(fen: string): string {
  const chess = new Chess(fen);
  const hasPawn = (sq: Square, color: Color) => {
    const p = chess.get(sq);
    return p?.type === 'p' && p.color === color;
  };
  if (hasPawn('e4', 'w') && hasPawn('c5', 'b')) return 'Open/Asymmetric e4-c5 Tension';
  if (hasPawn('d4', 'w') && hasPawn('d5', 'b') && hasPawn('c4', 'w')) return 'Queen-Side Center Clash';
  if (hasPawn('e4', 'w') && hasPawn('e5', 'b')) return 'Classical Double-King Center';
  if (hasPawn('d4', 'w') && hasPawn('f5', 'b')) return 'Flank Counter-Thrust';
  if (hasPawn('e4', 'w') && hasPawn('e6', 'b')) return 'French/Locked Pawn Chain';
  return 'Dynamic Pawn Skeleton';
}

export function computeBoardPhysics(fen: string, forColor: Color): BoardPhysics {
  const chess = new Chess(fen);
  const enemy = oppositeColor(forColor);

  const enemyKings = chess.findPiece({ type: 'k', color: enemy });
  const enemyKingSq = enemyKings[0];
  let enemyKingAttackers = 0;
  let enemyKingDefenders = 0;
  let openKingFiles = 0;

  if (enemyKingSq) {
    const ring = getKingRing(enemyKingSq);
    const attackerSet = new Set<Square>();
    const defenderSet = new Set<Square>();
    for (const sq of ring) {
      for (const a of chess.attackers(sq, forColor)) attackerSet.add(a);
      for (const d of chess.attackers(sq, enemy)) {
        if (d !== enemyKingSq) defenderSet.add(d);
      }
    }
    enemyKingAttackers = attackerSet.size;
    enemyKingDefenders = defenderSet.size;

    const kFileIdx = FILES.indexOf(enemyKingSq[0] as (typeof FILES)[number]);
    for (let df = -1; df <= 1; df++) {
      const fIdx = kFileIdx + df;
      if (fIdx < 0 || fIdx > 7) continue;
      const file = FILES[fIdx];
      let hasEnemyPawn = false;
      for (const r of RANKS) {
        const p = chess.get(`${file}${r}` as Square);
        if (p?.type === 'p' && p.color === enemy) hasEnemyPawn = true;
      }
      if (!hasEnemyPawn) openKingFiles++;
    }
  }

  const ownStatus = findHangingAndOverloaded(chess, forColor);
  const enemyStatus = findHangingAndOverloaded(chess, enemy);

  let centerControl = 0;
  for (const sq of CENTER_SQUARES) {
    if (chess.isAttacked(sq, forColor)) centerControl++;
  }

  const mobility = getLegalMoveCountForColor(fen, forColor);

  return {
    kingRingPressure: enemyKingAttackers - enemyKingDefenders,
    enemyKingAttackers,
    enemyKingDefenders,
    hangingSquares: ownStatus.hanging,
    enemyHangingSquares: enemyStatus.hanging,
    undefendedSquares: ownStatus.undefended,
    enemyUndefendedSquares: enemyStatus.undefended,
    overloadedSquares: enemyStatus.overloaded,
    ownOverloadedSquares: ownStatus.overloaded,
    mobility,
    centerControl,
    openKingFiles,
    pawnStructureHash: computePawnStructureHash(fen),
  };
}

export function classifyMotifs(fen: string, pvUci: string[]): Motif[] {
  const motifs = new Set<Motif>();
  const chess = new Chess(fen);
  const mover = chess.turn() as Color;
  const enemy = oppositeColor(mover);

  if (pvUci.length === 0) return ['quiet_attack_setup'];

  // Count non-king pieces to detect endgame
  let totalPieces = 0;
  for (const sq of ALL_SQUARES) {
    const p = chess.get(sq);
    if (p && p.type !== 'k' && p.type !== 'p') totalPieces++;
  }
  if (totalPieces <= 4) {
    motifs.add('endgame_technique');
  }

  const firstMove = applyUciMove(chess, pvUci[0]);
  if (!firstMove) return ['quiet_attack_setup'];

  const afterFirst = new Chess(chess.fen());
  const movedPiece = afterFirst.get(firstMove.to);

  // Check fork: moved piece attacks >=2 valuable/undefended enemy pieces or king + piece
  if (movedPiece) {
    let attackedEnemyTargets = 0;
    for (const sq of ALL_SQUARES) {
      const p = afterFirst.get(sq);
      if (!p || p.color !== enemy) continue;
      const attackers = afterFirst.attackers(sq, mover);
      if (attackers.includes(firstMove.to)) {
        if (p.type === 'k' || p.type === 'q' || p.type === 'r' || afterFirst.attackers(sq, enemy).length === 0 || PIECE_VALUES[movedPiece.type] < PIECE_VALUES[p.type]) {
          attackedEnemyTargets++;
        }
      }
    }
    if (attackedEnemyTargets >= 2) {
      motifs.add('fork');
    }
  }

  // Back rank mate/threat
  const enemyKingSq = afterFirst.findPiece({ type: 'k', color: enemy })[0];
  if (afterFirst.isCheckmate() && enemyKingSq && (enemyKingSq[1] === '1' || enemyKingSq[1] === '8')) {
    motifs.add('back_rank');
  }

  // Quiet attack setup vs tactical capture
  if (!firstMove.captured && !afterFirst.isCheck()) {
    const physBefore = computeBoardPhysics(fen, mover);
    const physAfter = computeBoardPhysics(afterFirst.fen(), mover);
    if (physAfter.kingRingPressure > physBefore.kingRingPressure || physAfter.mobility > physBefore.mobility + 2) {
      motifs.add('quiet_attack_setup');
    }
  }

  // Tempo sacrifice: capture or move into attacked square without equal capture
  if (movedPiece && afterFirst.attackers(firstMove.to, enemy).length > 0 && !firstMove.captured && movedPiece.type !== 'p') {
    motifs.add('tempo_sacrifice');
  } else if (movedPiece && firstMove.captured && PIECE_VALUES[movedPiece.type] > PIECE_VALUES[firstMove.captured] + 1) {
    motifs.add('deflection');
    motifs.add('tempo_sacrifice');
  }

  // Overloaded defender
  const beforePhys = computeBoardPhysics(fen, mover);
  if (beforePhys.overloadedSquares.length > 0) {
    motifs.add('overloaded_defender');
  }

  // Hanging capture
  if (firstMove.captured && beforePhys.enemyHangingSquares.includes(firstMove.to)) {
    motifs.add('hanging_capture');
  }

  // King hunt
  if (afterFirst.isCheck() && pvUci.length >= 3) {
    motifs.add('king_hunt');
  }

  // Zwischenzug / multi-ply tactical twist
  if (pvUci.length >= 3 && !firstMove.captured && afterFirst.isCheck()) {
    motifs.add('zwischenzug');
  }

  // Discovered attack / pin heuristic via slider rays
  if (movedPiece && !afterFirst.isCheck()) {
    // Check if an enemy piece was left in check or newly attacked by a slider behind `firstMove.from`
    for (const sq of ALL_SQUARES) {
      const p = afterFirst.get(sq);
      if (p && p.color === enemy && (p.type === 'q' || p.type === 'r' || p.type === 'k')) {
        const prevAtt = new Chess(fen).attackers(sq, mover).length;
        const nextAtt = afterFirst.attackers(sq, mover).length;
        if (nextAtt > prevAtt && !afterFirst.attackers(sq, mover).includes(firstMove.to)) {
          motifs.add('discovered_attack');
        }
      }
    }
  }

  // Pin / skewer check along sliding lines
  const sim = new Chess(fen);
  const pinnedBefore = ALL_SQUARES.filter((sq) => {
    const p = sim.get(sq);
    return p && p.color === enemy && p.type !== 'k' && p.type !== 'p';
  });
  if (movedPiece && (movedPiece.type === 'b' || movedPiece.type === 'r' || movedPiece.type === 'q')) {
    if (afterFirst.isCheck() && pvUci.length >= 2) {
      // Skewer check: if enemy king moves, high value piece behind falls
      motifs.add('skewer');
    } else if (pinnedBefore.length > 0 && afterFirst.attackers(firstMove.to, mover).length >= 0) {
      // Check if moved piece attacks a valuable enemy piece that shields king/queen
      const enemyK = afterFirst.findPiece({ type: 'k', color: enemy })[0];
      if (enemyK) {
        const rawDf = enemyK.charCodeAt(0) - firstMove.to.charCodeAt(0);
        const rawDr = enemyK.charCodeAt(1) - firstMove.to.charCodeAt(1);
        const onRay =
          (movedPiece.type === 'b' && Math.abs(rawDf) === Math.abs(rawDr)) ||
          (movedPiece.type === 'r' && (rawDf === 0 || rawDr === 0)) ||
          (movedPiece.type === 'q' && (rawDf === 0 || rawDr === 0 || Math.abs(rawDf) === Math.abs(rawDr)));
        if (onRay) {
          motifs.add('pin');
        }
      }
    }
  }

  if (motifs.size === 0) {
    motifs.add(pvUci.length >= 3 ? 'king_hunt' : 'quiet_attack_setup');
  }

  return Array.from(motifs);
}

export function analyzeCausalDiff(
  fen: string,
  playedUci: string | null,
  bestPvUci: string[]
): CausalAnalysis {
  const chess = new Chess(fen);
  const mover = chess.turn() as Color;
  const enemy = oppositeColor(mover);

  const before = computeBoardPhysics(fen, mover);
  const bestMove = bestPvUci[0] ? applyUciMove(new Chess(fen), bestPvUci[0]) : null;
  const afterBestChess = new Chess(fen);
  if (bestPvUci[0]) applyUciMove(afterBestChess, bestPvUci[0]);
  const afterBest = computeBoardPhysics(afterBestChess.fen(), mover);

  const motifs = classifyMotifs(fen, bestPvUci);
  const causalBreakdown: string[] = [];

  if (afterBest.kingRingPressure > before.kingRingPressure) {
    causalBreakdown.push(
      `Adds more attackers around their king (${afterBest.enemyKingAttackers} vs ${afterBest.enemyKingDefenders} defenders)`
    );
  }
  if (afterBest.mobility - before.mobility >= 2) {
    causalBreakdown.push(`Opens up +${afterBest.mobility - before.mobility} more squares for your pieces`);
  }
  if (afterBest.centerControl > before.centerControl) {
    causalBreakdown.push(`Takes more control of the center`);
  }
  if (before.overloadedSquares.length > 0) {
    causalBreakdown.push(`Attacks a busy defender on ${before.overloadedSquares.join(', ')}`);
  }
  if (bestMove?.captured) {
    causalBreakdown.push(`Wins a piece on ${bestMove.to}`);
  }
  if (afterBestChess.isCheckmate()) {
    causalBreakdown.push(`Forced checkmate`);
  } else if (afterBestChess.isCheck()) {
    causalBreakdown.push(`Forces their king to move with check`);
  }

  if (playedUci) {
    const afterPlayedChess = new Chess(fen);
    const pm = applyUciMove(afterPlayedChess, playedUci);
    const afterPlayed = computeBoardPhysics(afterPlayedChess.fen(), mover);
    if (afterPlayed.hangingSquares.length > before.hangingSquares.length) {
      causalBreakdown.push(
        `Your move left piece(s) undefended on ${afterPlayed.hangingSquares.join(', ')}`
      );
    }
    if (pm && afterBest.kingRingPressure > afterPlayed.kingRingPressure + 1) {
      causalBreakdown.push(`Your move let ${enemy === 'w' ? 'White' : 'Black'}'s king off the hook`);
    }
  }

  if (causalBreakdown.length === 0) {
    causalBreakdown.push(`Best move keeps the pressure on`);
  }

  let hint1 = 'Check all checks, captures, and direct attacks first.';
  if (before.overloadedSquares.length > 0) {
    hint1 = `One of their pieces is stuck defending two things at once.`;
  } else if (before.enemyHangingSquares.length > 0) {
    hint1 = `They have a loose, undefended piece — look for a way to attack it.`;
  } else if (motifs.includes('quiet_attack_setup')) {
    hint1 = `Checks and captures don't work here. Look for a strong quiet move to build an attack.`;
  } else if (motifs.includes('back_rank')) {
    hint1 = `Look at their king trapped on the back row.`;
  } else if (motifs.includes('discovered_attack')) {
    hint1 = `Moving a piece out of the way opens an attack from behind it.`;
  } else if (motifs.includes('fork')) {
    hint1 = `Look for one move that attacks two things at once.`;
  }

  let hint2 = 'Look for the sharpest forcing move they cannot easily stop.';
  if (bestMove) {
    hint2 = `Look closely around the ${bestMove.to} square.`;
  }

  return { hint1, hint2, causalBreakdown };
}
