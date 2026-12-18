import { Chess, type Square } from 'chess.js';
import type { CorpusItem, Motif, TacticalFingerprint } from '../types';
import { applyUciMove, classifyMotifs } from './physics';

const FILES = 'abcdefgh';

function squareCoords(sq: string): [number, number] {
  return [FILES.indexOf(sq[0]), parseInt(sq[1], 10) - 1];
}

export function getOccupiedPieceSquares(fen: string): string[] {
  const placement = fen.split(' ')[0];
  if (!placement) return [];
  const rows = placement.split('/');
  const out: string[] = [];
  for (let r = 0; r < rows.length && r < 8; r++) {
    let fileIdx = 0;
    const rank = 8 - r;
    for (const ch of rows[r]) {
      if (ch >= '1' && ch <= '8') {
        fileIdx += ch.charCodeAt(0) - 48;
      } else if (fileIdx < 8) {
        const isWhite = ch >= 'A' && ch <= 'Z';
        const color = isWhite ? 'w' : 'b';
        const type = ch.toLowerCase();
        out.push(`${color}${type}@${FILES[fileIdx]}${rank}`);
        fileIdx++;
      }
    }
  }
  return out;
}

export function extractFingerprint(
  fen: string,
  pvUci: string[],
  precomputedMotifs?: Motif[]
): TacticalFingerprint {
  const motifs =
    precomputedMotifs && precomputedMotifs.length > 0
      ? precomputedMotifs
      : classifyMotifs(fen, pvUci);
  const chess = new Chess(fen);
  const moveRoleSeq: string[] = [];
  const activePiecesSet = new Set<string>();
  const geometryVectors: [number, number][] = [];

  for (let i = 0; i < Math.min(pvUci.length, 6); i++) {
    const uci = pvUci[i];
    const fromSq = uci.slice(0, 2) as Square;
    const toSq = uci.slice(2, 4) as Square;
    const piece = chess.get(fromSq);
    const mv = applyUciMove(chess, uci);
    if (!mv) break;

    if (piece) activePiecesSet.add(piece.type);
    const [fx, fy] = squareCoords(fromSq);
    const [tx, ty] = squareCoords(toSq);
    const dx = Math.abs(tx - fx);
    const dy = Math.abs(ty - fy);
    geometryVectors.push([Math.min(dx, dy), Math.max(dx, dy)]);

    const roleParts: string[] = [piece ? piece.type.toUpperCase() : '?'];
    if (mv.captured) roleParts.push('X');
    if (chess.isCheckmate()) roleParts.push('#');
    else if (chess.isCheck()) roleParts.push('+');
    else if (!mv.captured) roleParts.push('Q'); // quiet move
    moveRoleSeq.push(roleParts.join(''));
  }

  return {
    motifs,
    plyDepth: Math.max(1, moveRoleSeq.length),
    moveRoleSeq,
    activePieces: Array.from(activePiecesSet).sort(),
    geometryVectors,
    occupiedSquares: getOccupiedPieceSquares(fen),
  };
}

export function computeVisualOverlapFromOccupied(occListA: string[], occListB: string[]): number {
  const occA = new Set(occListA);
  const occB = new Set(occListB);
  if (occA.size === 0 || occB.size === 0) return 0;

  let inter = 0;
  for (const item of occA) {
    if (occB.has(item)) inter++;
  }
  const union = new Set([...occA, ...occB]).size;
  const jaccard = union > 0 ? inter / union : 0;

  // Quadrant distribution overlap
  const qCount = (occ: Set<string>) => {
    const q = [0, 0, 0, 0];
    for (const entry of occ) {
      const sq = entry.split('@')[1];
      if (!sq) continue;
      const [x, y] = squareCoords(sq);
      const idx = (x >= 4 ? 1 : 0) + (y >= 4 ? 2 : 0);
      q[idx]++;
    }
    const tot = occ.size || 1;
    return q.map((v) => v / tot);
  };
  const qa = qCount(occA);
  const qb = qCount(occB);
  let qSim = 0;
  for (let i = 0; i < 4; i++) qSim += Math.min(qa[i], qb[i]);

  return Math.min(1, 0.65 * jaccard + 0.35 * qSim);
}

export function computeVisualOverlap(fenA: string, fenB: string): number {
  return computeVisualOverlapFromOccupied(
    getOccupiedPieceSquares(fenA),
    getOccupiedPieceSquares(fenB)
  );
}

function computeStructuralSimilarity(a: TacticalFingerprint, b: TacticalFingerprint): number {
  const motifSetA = new Set(a.motifs);
  const motifSetB = new Set(b.motifs);
  let motifInter = 0;
  for (const m of motifSetA) if (motifSetB.has(m)) motifInter++;
  const motifUnion = new Set([...motifSetA, ...motifSetB]).size || 1;
  const motifSim = motifInter / motifUnion;

  const pieceSetA = new Set(a.activePieces);
  const pieceSetB = new Set(b.activePieces);
  let pieceInter = 0;
  for (const p of pieceSetA) if (pieceSetB.has(p)) pieceInter++;
  const pieceUnion = new Set([...pieceSetA, ...pieceSetB]).size || 1;
  const pieceSim = pieceInter / pieceUnion;

  const minLen = Math.min(a.moveRoleSeq.length, b.moveRoleSeq.length);
  const maxLen = Math.max(a.moveRoleSeq.length, b.moveRoleSeq.length) || 1;
  let seqMatch = 0;
  for (let i = 0; i < minLen; i++) {
    if (a.moveRoleSeq[i] === b.moveRoleSeq[i]) seqMatch += 1;
    else if (a.moveRoleSeq[i][0] === b.moveRoleSeq[i][0]) seqMatch += 0.5;
  }
  const seqSim = seqMatch / maxLen;

  const minGeo = Math.min(a.geometryVectors.length, b.geometryVectors.length);
  const maxGeo = Math.max(a.geometryVectors.length, b.geometryVectors.length) || 1;
  let geoMatch = 0;
  for (let i = 0; i < minGeo; i++) {
    if (a.geometryVectors[i][0] === b.geometryVectors[i][0] && a.geometryVectors[i][1] === b.geometryVectors[i][1]) {
      geoMatch++;
    }
  }
  const geoSim = geoMatch / maxGeo;

  return 0.42 * motifSim + 0.23 * seqSim + 0.2 * pieceSim + 0.15 * geoSim;
}

function swapCaseChar(ch: string): string {
  if (ch >= 'a' && ch <= 'z') return ch.toUpperCase();
  if (ch >= 'A' && ch <= 'Z') return ch.toLowerCase();
  return ch;
}

function flipRankInSquare(sq: string): string {
  const rank = parseInt(sq[1], 10);
  return `${sq[0]}${9 - rank}`;
}

function mirrorFileInSquare(sq: string): string {
  const idx = FILES.indexOf(sq[0]);
  return `${FILES[7 - idx]}${sq[1]}`;
}

export function flipColors(
  fen: string,
  pvUci: string[]
): { fen: string; pvUci: string[] } | null {
  const parts = fen.split(' ');
  if (parts.length < 4) return null;

  const rows = parts[0].split('/').reverse();
  const flippedPlacement = rows
    .map((row) => row.split('').map(swapCaseChar).join(''))
    .join('/');

  const nextTurn = parts[1] === 'w' ? 'b' : 'w';

  let nextCastling = '-';
  if (parts[2] !== '-') {
    const mapped = parts[2]
      .split('')
      .map(swapCaseChar)
      .sort((a, b) => {
        const order = 'KQkq';
        return order.indexOf(a) - order.indexOf(b);
      })
      .join('');
    nextCastling = mapped || '-';
  }

  const nextEp = parts[3] === '-' ? '-' : flipRankInSquare(parts[3]);
  const nextFen = [flippedPlacement, nextTurn, nextCastling, nextEp, parts[4] ?? '0', parts[5] ?? '1'].join(' ');

  const nextPv = pvUci.map((uci) => {
    const from = flipRankInSquare(uci.slice(0, 2));
    const to = flipRankInSquare(uci.slice(2, 4));
    const promo = uci.length > 4 ? uci[4] : '';
    return `${from}${to}${promo}`;
  });

  try {
    const chess = new Chess(nextFen);
    for (const uci of nextPv) {
      if (!applyUciMove(chess, uci)) return null;
    }
    return { fen: nextFen, pvUci: nextPv };
  } catch {
    return null;
  }
}

export function mirrorFiles(
  fen: string,
  pvUci: string[]
): { fen: string; pvUci: string[] } | null {
  const parts = fen.split(' ');
  if (parts.length < 4 || parts[2] !== '-') return null; // preserve legality when no castling rights

  const rows = parts[0].split('/');
  const mirroredPlacement = rows
    .map((row) => {
      // Expand digits, reverse 8 squares, re-compress digits
      const expanded: string[] = [];
      for (const ch of row) {
        if (ch >= '1' && ch <= '8') {
          for (let k = 0; k < parseInt(ch, 10); k++) expanded.push('.');
        } else {
          expanded.push(ch);
        }
      }
      expanded.reverse();
      let out = '';
      let empties = 0;
      for (const sq of expanded) {
        if (sq === '.') {
          empties++;
        } else {
          if (empties > 0) {
            out += String(empties);
            empties = 0;
          }
          out += sq;
        }
      }
      if (empties > 0) out += String(empties);
      return out;
    })
    .join('/');

  const nextEp = parts[3] === '-' ? '-' : mirrorFileInSquare(parts[3]);
  const nextFen = [mirroredPlacement, parts[1], '-', nextEp, parts[4] ?? '0', parts[5] ?? '1'].join(' ');

  const nextPv = pvUci.map((uci) => {
    const from = mirrorFileInSquare(uci.slice(0, 2));
    const to = mirrorFileInSquare(uci.slice(2, 4));
    const promo = uci.length > 4 ? uci[4] : '';
    return `${from}${to}${promo}`;
  });

  try {
    const chess = new Chess(nextFen);
    for (const uci of nextPv) {
      if (!applyUciMove(chess, uci)) return null;
    }
    return { fen: nextFen, pvUci: nextPv };
  } catch {
    return null;
  }
}

export interface IsomorphicMatch {
  item: CorpusItem;
  structuralScore: number;
  visualOverlap: number;
  transformApplied: 'NONE' | 'COLOR_FLIP' | 'FILE_MIRROR' | 'COLOR_AND_FILE_MIRROR';
}

export function findIsomorphicSibling(
  targetFp: TacticalFingerprint,
  sourceFen: string,
  corpus: CorpusItem[],
  excludeIds: string[],
  targetRating?: number
): IsomorphicMatch | null {
  const excluded = new Set(excludeIds);
  const candidates = corpus.filter((c) => !excluded.has(c.id));
  const pool = candidates.length > 0 ? candidates : corpus;
  if (pool.length === 0) return null;

  const sourceOcc = getOccupiedPieceSquares(sourceFen);
  let bestItem = pool[0];
  let bestScore = -Infinity;
  let bestStructural = 0;
  let bestOverlap = 1;

  for (const item of pool) {
    const structural = computeStructuralSimilarity(targetFp, item.fingerprint);
    const itemOcc =
      item.fingerprint.occupiedSquares.length > 0
        ? item.fingerprint.occupiedSquares
        : getOccupiedPieceSquares(item.fen);
    const overlap = computeVisualOverlapFromOccupied(sourceOcc, itemOcc);
    const ratingPenalty =
      typeof targetRating === 'number'
        ? 0.00018 * Math.min(800, Math.abs(item.rating - targetRating))
        : 0;
    const score = structural - 0.55 * overlap - ratingPenalty;
    if (score > bestScore) {
      bestScore = score;
      bestItem = item;
      bestStructural = structural;
      bestOverlap = overlap;
    }
  }

  let finalItem = bestItem;
  let finalOverlap = bestOverlap;
  let transformApplied: IsomorphicMatch['transformApplied'] = 'NONE';

  // Apply legal geometric transform to aggressively minimize visual overlap
  if (finalOverlap > 0.35 || excludeIds.includes(bestItem.id)) {
    const variants: Array<{
      label: IsomorphicMatch['transformApplied'];
      res: { fen: string; pvUci: string[] } | null;
    }> = [
      { label: 'COLOR_FLIP', res: flipColors(bestItem.fen, bestItem.pvUci) },
      { label: 'FILE_MIRROR', res: mirrorFiles(bestItem.fen, bestItem.pvUci) },
    ];

    const flipped = variants[0].res;
    if (flipped) {
      variants.push({
        label: 'COLOR_AND_FILE_MIRROR',
        res: mirrorFiles(flipped.fen, flipped.pvUci),
      });
    }

    for (const v of variants) {
      if (!v.res) continue;
      const ov = computeVisualOverlap(sourceFen, v.res.fen);
      if (ov < finalOverlap) {
        finalOverlap = ov;
        transformApplied = v.label;
        finalItem = {
          ...bestItem,
          fen: v.res.fen,
          pvUci: v.res.pvUci,
          fingerprint: extractFingerprint(v.res.fen, v.res.pvUci),
        };
      }
    }
  }

  return {
    item: finalItem,
    structuralScore: Math.round(bestStructural * 100) / 100,
    visualOverlap: Math.round(finalOverlap * 100) / 100,
    transformApplied,
  };
}
