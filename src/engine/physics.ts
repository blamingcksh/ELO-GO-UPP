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

export function createChessFromPgnStart(pgn: string): Chess {
  const fenMatch = pgn.match(/\[FEN\s+"([^"]+)"\]/i);
  if (fenMatch?.[1]) {
    try {
      return new Chess(fenMatch[1]);
    } catch {
      return new Chess();
    }
  }
  return new Chess();
}

export function isStandardChessPgn(pgn: string): boolean {
  const variantMatch = pgn.match(/\[Variant\s+"([^"]+)"\]/i);
  if (!variantMatch?.[1]) return true;
  const v = variantMatch[1].trim().toLowerCase();
  return v === 'standard' || v === 'from position';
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
  let totalPawns = 0;
  for (const sq of ALL_SQUARES) {
    if (chess.get(sq)?.type === 'p') totalPawns++;
  }
  if (totalPawns <= 8) return 'Sparse Endgame Structure';
  if (hasPawn('e4', 'w') && hasPawn('c5', 'b')) return 'Sicilian e4-c5 Tension';
  if (hasPawn('e4', 'w') && hasPawn('e6', 'b')) return 'French Pawn Chain';
  if ((hasPawn('e4', 'w') && hasPawn('c6', 'b')) || (hasPawn('d4', 'w') && hasPawn('c6', 'b') && hasPawn('d5', 'b'))) {
    return 'Caro-Kann / Slav Solid Center';
  }
  if (hasPawn('d4', 'w') && hasPawn('d5', 'b') && hasPawn('c4', 'w')) return "Queen's Gambit Center";
  if (hasPawn('d4', 'w') && hasPawn('d5', 'b') && hasPawn('c6', 'b')) return 'Slav Triangle Structure';
  if (hasPawn('e4', 'w') && hasPawn('e5', 'b')) return 'Classical e4-e5 Center';
  if (hasPawn('d4', 'w') && hasPawn('f5', 'b')) return 'Dutch Flank Counter';
  if ((hasPawn('d4', 'w') || hasPawn('e4', 'w')) && hasPawn('g6', 'b')) return "King's Indian / Modern Fianchetto";
  if (hasPawn('c4', 'w') && (hasPawn('e5', 'b') || hasPawn('c5', 'b'))) return 'English Flank Structure';
  if (hasPawn('d4', 'w') && hasPawn('e3', 'w') && hasPawn('c3', 'w')) return 'London / Colle Pyramid';
  return 'Asymmetric Middlegame';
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

function rayScan(
  chess: Chess,
  origin: Square,
  df: number,
  dr: number
): Array<{ sq: Square; type: PieceSymbol; color: Color }> {
  const f0 = FILES.indexOf(origin[0] as (typeof FILES)[number]);
  const r0 = RANKS.indexOf(origin[1] as (typeof RANKS)[number]);
  const hits: Array<{ sq: Square; type: PieceSymbol; color: Color }> = [];
  for (let step = 1; step < 8; step++) {
    const nf = f0 + df * step;
    const nr = r0 + dr * step;
    if (nf < 0 || nf > 7 || nr < 0 || nr > 7) break;
    const sq = `${FILES[nf]}${RANKS[nr]}` as Square;
    const piece = chess.get(sq);
    if (piece) {
      hits.push({ sq, type: piece.type, color: piece.color });
      if (hits.length >= 2) break;
    }
  }
  return hits;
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

  // Pin / skewer check along true slider rays from the moved piece
  if (movedPiece && (movedPiece.type === 'b' || movedPiece.type === 'r' || movedPiece.type === 'q')) {
    const diagDirs: Array<[number, number]> = [
      [1, 1],
      [1, -1],
      [-1, 1],
      [-1, -1],
    ];
    const orthoDirs: Array<[number, number]> = [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ];
    const dirs =
      movedPiece.type === 'b'
        ? diagDirs
        : movedPiece.type === 'r'
          ? orthoDirs
          : [...diagDirs, ...orthoDirs];

    for (const [df, dr] of dirs) {
      const hits = rayScan(afterFirst, firstMove.to, df, dr);
      if (hits.length < 2) continue;
      const [firstHit, secondHit] = hits;
      if (firstHit.color !== enemy || secondHit.color !== enemy) continue;

      // Pin: front piece is non-king, back piece is king or strictly higher-value major piece
      if (
        firstHit.type !== 'k' &&
        (secondHit.type === 'k' ||
          (PIECE_VALUES[secondHit.type] > PIECE_VALUES[firstHit.type] && PIECE_VALUES[secondHit.type] >= 5))
      ) {
        motifs.add('pin');
      }

      // Skewer: front piece is king or heavy piece (Q/R), back piece is non-king target behind it
      const frontIsKing = firstHit.type === 'k';
      const frontIsHeavy = PIECE_VALUES[firstHit.type] >= 5;
      const backIsValidTarget =
        secondHit.type !== 'k' &&
        (PIECE_VALUES[secondHit.type] >= 3 || afterFirst.attackers(secondHit.sq, enemy).length === 0);
      if (
        (frontIsKing || (frontIsHeavy && PIECE_VALUES[firstHit.type] > PIECE_VALUES[secondHit.type])) &&
        backIsValidTarget
      ) {
        motifs.add('skewer');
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
  bestPvUci: string[],
  opts?: { isQuiet?: boolean }
): CausalAnalysis {
  const chess = new Chess(fen);
  const mover = chess.turn() as Color;
  const enemy = oppositeColor(mover);

  const before = computeBoardPhysics(fen, mover);
  const bestMove = bestPvUci[0] ? applyUciMove(new Chess(fen), bestPvUci[0]) : null;
  const afterBestChess = new Chess(fen);
  if (bestPvUci[0]) applyUciMove(afterBestChess, bestPvUci[0]);
  const afterBest = computeBoardPhysics(afterBestChess.fen(), mover);

  if (opts?.isQuiet) {
    const quietBreakdown: string[] = [];
    if (afterBest.mobility - before.mobility >= 1) {
      quietBreakdown.push(`Improves piece activity (+${afterBest.mobility - before.mobility} squares)`);
    }
    if (afterBest.centerControl > before.centerControl) {
      quietBreakdown.push('Strengthens control over central squares');
    }
    if (afterBest.kingRingPressure > before.kingRingPressure) {
      quietBreakdown.push('Builds quiet pressure near the opponent king');
    }
    if (quietBreakdown.length === 0) {
      quietBreakdown.push('Maintains balance and improves piece coordination without creating weaknesses');
    }
    return {
      hint1: 'No forced tactic here — improve your worst piece, fight for the center, or strengthen king safety.',
      hint2: bestMove
        ? `Look for a quiet consolidating move around ${bestMove.to}.`
        : 'Improve piece activity without creating weaknesses.',
      causalBreakdown: quietBreakdown,
    };
  }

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

/**
 * Barthélemy positional fragility score (0..100) via directed piece attack/defense graph
 * and unweighted Brandes betweenness centrality summed over attacked pieces.
 * Pure fast O(V*E) pre-filter (<0.5ms on <=32 nodes) — not a standalone tactical verdict.
 */
export function computePositionFragility(fen: string): number {
  let chess: Chess;
  try {
    chess = new Chess(fen);
  } catch {
    return 0;
  }

  const occupied: Array<{ sq: Square; color: Color }> = [];
  const sqToIdx = new Map<string, number>();

  for (const sq of ALL_SQUARES) {
    const p = chess.get(sq);
    if (p) {
      sqToIdx.set(sq, occupied.length);
      occupied.push({ sq, color: p.color });
    }
  }

  const n = occupied.length;
  if (n <= 3) return 0;

  const adj: number[][] = Array.from({ length: n }, () => []);
  const attacked = new Array<boolean>(n).fill(false);

  for (let v = 0; v < n; v++) {
    const target = occupied[v];
    const whiteAtt = chess.attackers(target.sq, 'w');
    const blackAtt = chess.attackers(target.sq, 'b');
    const allAtt = [...whiteAtt, ...blackAtt];

    for (const aSq of allAtt) {
      const u = sqToIdx.get(aSq);
      if (u === undefined || u === v) continue;
      adj[u].push(v);
      if (occupied[u].color !== target.color) {
        attacked[v] = true;
      }
    }
  }

  // Unweighted Brandes betweenness centrality on the directed interaction graph
  const bc = new Array<number>(n).fill(0);
  const stack: number[] = [];
  const preds: number[][] = Array.from({ length: n }, () => []);
  const sigma = new Array<number>(n).fill(0);
  const dist = new Array<number>(n).fill(-1);
  const delta = new Array<number>(n).fill(0);
  const queue: number[] = [];

  for (let s = 0; s < n; s++) {
    stack.length = 0;
    queue.length = 0;
    for (let i = 0; i < n; i++) {
      preds[i].length = 0;
      sigma[i] = 0;
      dist[i] = -1;
      delta[i] = 0;
    }
    sigma[s] = 1;
    dist[s] = 0;
    queue.push(s);

    let qHead = 0;
    while (qHead < queue.length) {
      const v = queue[qHead++];
      stack.push(v);
      const dv = dist[v];
      const neighbors = adj[v];
      for (let i = 0; i < neighbors.length; i++) {
        const w = neighbors[i];
        if (dist[w] < 0) {
          queue.push(w);
          dist[w] = dv + 1;
        }
        if (dist[w] === dv + 1) {
          sigma[w] += sigma[v];
          preds[w].push(v);
        }
      }
    }

    while (stack.length > 0) {
      const w = stack.pop()!;
      const pList = preds[w];
      for (let i = 0; i < pList.length; i++) {
        const v = pList[i];
        delta[v] += (sigma[v] / sigma[w]) * (1 + delta[w]);
      }
      if (w !== s) {
        bc[w] += delta[w];
      }
    }
  }

  let attackedCentrality = 0;
  for (let i = 0; i < n; i++) {
    if (attacked[i]) {
      attackedCentrality += bc[i];
    }
  }

  // Smooth normalization into [0..100] independent of minor piece count variance
  const norm = attackedCentrality / Math.max(1, (n - 1) * 0.45);
  return Math.max(0, Math.min(100, Math.round(norm)));
}
