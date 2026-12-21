import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';
import { RAW_CORPUS_SEEDS, BAIT_DRILLS } from '../src/data/corpusSeeds.ts';
import { CORE_ENDGAMES } from '../src/data/coreEndgames.ts';
import { SAMPLE_GAMES } from '../src/data/sampleGames.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

let errors = 0;

console.log(`Verifying ${RAW_CORPUS_SEEDS.length} corpus items...`);
const seenSeedIds = new Set();
const seenSeedFens = new Set();
for (const item of RAW_CORPUS_SEEDS) {
  if (seenSeedIds.has(item.id)) {
    console.error(`[CORPUS FAIL] Duplicate seed id: ${item.id}`);
    errors++;
  }
  seenSeedIds.add(item.id);
  if (seenSeedFens.has(item.fen)) {
    console.error(`[CORPUS FAIL] Duplicate seed fen: ${item.id}`);
    errors++;
  }
  seenSeedFens.add(item.fen);
  try {
    const chess = new Chess(item.fen);
    for (let i = 0; i < item.pvUci.length; i++) {
      const uci = item.pvUci[i];
      const from = uci.slice(0, 2);
      const to = uci.slice(2, 4);
      const promo = uci.length > 4 ? uci[4] : undefined;
      const mv = chess.move(promo ? { from, to, promotion: promo } : { from, to });
      if (!mv) {
        console.error(`[CORPUS FAIL] ${item.id} illegal move at idx ${i}: ${uci}`);
        errors++;
        break;
      }
    }
  } catch (err) {
    console.error(`[CORPUS FAIL] ${item.id}:`, err instanceof Error ? err.message : err);
    errors++;
  }
}

console.log(`Verifying ${BAIT_DRILLS.length} bait drills...`);
const seenBaitIds = new Set();
const seenBaitKeys = new Set();
let soundCount = 0;
let trapCount = 0;
for (const bait of BAIT_DRILLS) {
  if (seenBaitIds.has(bait.id)) {
    console.error(`[BAIT FAIL] Duplicate bait id: ${bait.id}`);
    errors++;
  }
  seenBaitIds.add(bait.id);
  const baitKey = `${bait.fen}|${bait.temptingUci}`;
  if (seenBaitKeys.has(baitKey)) {
    console.error(`[BAIT FAIL] Duplicate bait position+move: ${bait.id}`);
    errors++;
  }
  seenBaitKeys.add(baitKey);
  if (bait.isSound) {
    soundCount++;
    if (bait.refutationPvUci[0] !== bait.temptingUci) {
      console.error(`[BAIT FAIL] ${bait.id} sound drill must start refutationPvUci with temptingUci`);
      errors++;
    }
  } else {
    trapCount++;
    if (bait.refutationPvUci.length < 1) {
      console.error(`[BAIT FAIL] ${bait.id} trap drill missing refutationPvUci`);
      errors++;
    }
  }
  try {
    const chess = new Chess(bait.fen);
    const t = bait.temptingUci;
    const tMove = chess.move(t.length > 4 ? { from: t.slice(0, 2), to: t.slice(2, 4), promotion: t[4] } : { from: t.slice(0, 2), to: t.slice(2, 4) });
    if (!tMove) {
      console.error(`[BAIT FAIL] ${bait.id} illegal tempting move: ${t}`);
      errors++;
      continue;
    }

    // Check refutationPvUci:
    // If isSound === false, refutationPvUci starts AFTER temptingUci
    // If isSound === true, refutationPvUci starts AT temptingUci
    const refChess = new Chess(bait.isSound ? bait.fen : chess.fen());
    for (let i = 0; i < bait.refutationPvUci.length; i++) {
      const uci = bait.refutationPvUci[i];
      const mv = refChess.move(
        uci.length > 4 ? { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] } : { from: uci.slice(0, 2), to: uci.slice(2, 4) }
      );
      if (!mv) {
        console.error(`[BAIT FAIL] ${bait.id} illegal refutation move at idx ${i}: ${uci}`);
        errors++;
        break;
      }
    }
  } catch (err) {
    console.error(`[BAIT FAIL] ${bait.id}:`, err instanceof Error ? err.message : err);
    errors++;
  }
}

if (BAIT_DRILLS.length < 30 || soundCount < 12 || trapCount < 12) {
  console.error(`[BAIT FAIL] Expected >=30 bait drills with >=12 sound and >=12 trap; got ${BAIT_DRILLS.length} (${soundCount} sound, ${trapCount} trap)`);
  errors++;
}

console.log(`Verifying ${SAMPLE_GAMES.length} sample games...`);
for (const g of SAMPLE_GAMES) {
  try {
    const chess = new Chess();
    chess.loadPgn(g.pgn);
    const history = chess.history();
    if (history.length < 10) {
      console.error(`[GAME FAIL] ${g.id} too short: ${history.length} moves`);
      errors++;
    } else {
      console.log(`  OK ${g.id}: ${history.length} plies`);
    }
  } catch (err) {
    console.error(`[GAME FAIL] ${g.id}:`, err instanceof Error ? err.message : err);
    errors++;
  }
}

let poolCount = 0;
const poolPath = path.join(rootDir, 'public', 'puzzles', 'isomorphic-pool.json');
if (!fs.existsSync(poolPath)) {
  console.error(`[POOL FAIL] Missing ${poolPath}`);
  errors++;
} else {
  const poolData = JSON.parse(fs.readFileSync(poolPath, 'utf8'));
  const puzzles = poolData.puzzles ?? [];
  poolCount = puzzles.length;
  console.log(`Verifying ${poolCount} lazy-loaded Lichess isomorphic puzzles...`);
  for (const row of puzzles) {
    const [id, fen, pvStr, , , , preFp] = row;
    const pv = String(pvStr).split(' ').filter(Boolean);
    if (!fen || pv.length === 0) {
      console.error(`[POOL FAIL] ${id} missing FEN or PV`);
      errors++;
      continue;
    }
    if (
      preFp !== undefined &&
      (!preFp || !Array.isArray(preFp.r) || !Array.isArray(preFp.p) || !Array.isArray(preFp.g))
    ) {
      console.error(`[POOL FAIL] ${id} malformed precomputed fingerprint`);
      errors++;
      continue;
    }
    try {
      const chess = new Chess(fen);
      for (let i = 0; i < pv.length; i++) {
        const uci = pv[i];
        const mv = chess.move(
          uci.length > 4
            ? { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }
            : { from: uci.slice(0, 2), to: uci.slice(2, 4) }
        );
        if (!mv) {
          console.error(`[POOL FAIL] ${id} illegal move at idx ${i}: ${uci}`);
          errors++;
          break;
        }
      }
    } catch (err) {
      console.error(`[POOL FAIL] ${id}:`, err instanceof Error ? err.message : err);
      errors++;
    }
  }
}

console.log(`Verifying ${CORE_ENDGAMES.length} core endgames...`);
for (const eg of CORE_ENDGAMES) {
  try {
    const chess = new Chess(eg.fen);
    if (chess.turn() !== eg.userColor) {
      console.error(`[ENDGAME FAIL] ${eg.id} turn mismatch: ${chess.turn()} !== ${eg.userColor}`);
      errors++;
    }
    if (chess.inCheck()) {
      console.error(`[ENDGAME FAIL] ${eg.id} starts in check`);
      errors++;
    }
    if (chess.isGameOver()) {
      console.error(`[ENDGAME FAIL] ${eg.id} starts already game over`);
      errors++;
    }
  } catch (err) {
    console.error(`[ENDGAME FAIL] ${eg.id}:`, err instanceof Error ? err.message : err);
    errors++;
  }
}

if (errors > 0) {
  console.error(`Verification FAILED with ${errors} error(s).`);
  process.exit(1);
}
console.log(
  `ALL DATA VERIFIED SUCCESSFULLY: ${RAW_CORPUS_SEEDS.length} core seeds, ${poolCount} Lichess isomorphic puzzles, ${BAIT_DRILLS.length} bait drills, ${CORE_ENDGAMES.length} core endgames, ${SAMPLE_GAMES.length} sample games.`
);
