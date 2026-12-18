import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const poolPath = path.join(rootDir, 'public', 'puzzles', 'isomorphic-pool.json');

const FILES = 'abcdefgh';

function squareCoords(sq) {
  return [FILES.indexOf(sq[0]), parseInt(sq[1], 10) - 1];
}

function computeCompactFp(fen, pvUci) {
  const chess = new Chess(fen);
  const moveRoleSeq = [];
  const activePiecesSet = new Set();
  const geometryVectors = [];

  for (let i = 0; i < Math.min(pvUci.length, 6); i++) {
    const uci = pvUci[i];
    const fromSq = uci.slice(0, 2);
    const toSq = uci.slice(2, 4);
    const promo = uci.length > 4 ? uci[4] : undefined;
    const piece = chess.get(fromSq);
    const mv = chess.move(promo ? { from: fromSq, to: toSq, promotion: promo } : { from: fromSq, to: toSq });
    if (!mv) break;

    if (piece) activePiecesSet.add(piece.type);
    const [fx, fy] = squareCoords(fromSq);
    const [tx, ty] = squareCoords(toSq);
    const dx = Math.abs(tx - fx);
    const dy = Math.abs(ty - fy);
    geometryVectors.push([Math.min(dx, dy), Math.max(dx, dy)]);

    const roleParts = [piece ? piece.type.toUpperCase() : '?'];
    if (mv.captured) roleParts.push('X');
    if (chess.isCheckmate()) roleParts.push('#');
    else if (chess.isCheck()) roleParts.push('+');
    else if (!mv.captured) roleParts.push('Q');
    moveRoleSeq.push(roleParts.join(''));
  }

  return {
    r: moveRoleSeq,
    p: Array.from(activePiecesSet).sort(),
    g: geometryVectors,
  };
}

const raw = JSON.parse(fs.readFileSync(poolPath, 'utf8'));
const puzzles = raw.puzzles ?? [];

const enriched = puzzles.map((row) => {
  const [id, fen, pvStr, rating, motifs, title] = row;
  const pvUci = String(pvStr).split(' ').filter(Boolean);
  const fp = computeCompactFp(fen, pvUci);
  return [id, fen, pvStr, rating, motifs, title, fp];
});

const out = {
  ...raw,
  puzzles: enriched,
};

fs.writeFileSync(poolPath, JSON.stringify(out), 'utf8');
const sizeKb = Math.round(fs.statSync(poolPath).size / 1024);
console.log(`Precomputed fingerprints for ${enriched.length} puzzles -> ${poolPath} (${sizeKb} KB)`);
