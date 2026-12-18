/**
 * Fetches a balanced, verified slice of 1,500 puzzles from the CC0 Lichess puzzle dataset
 * via HuggingFace Datasets Server and writes a compact lazy-loadable asset to
 * `public/puzzles/isomorphic-pool.json`.
 *
 * Dataset license: CC0 1.0 Universal (https://database.lichess.org/#puzzles)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const outPath = path.join(rootDir, 'public', 'puzzles', 'isomorphic-pool.json');

const TARGET_COUNT = 1500;
const PAGE_SIZE = 100;

const THEME_TO_MOTIF = {
  fork: 'fork',
  pin: 'pin',
  skewer: 'skewer',
  discoveredAttack: 'discovered_attack',
  doubleCheck: 'discovered_attack',
  deflection: 'deflection',
  attraction: 'deflection',
  clearance: 'deflection',
  interference: 'overloaded_defender',
  overloading: 'overloaded_defender',
  backRankMate: 'back_rank',
  hangingPiece: 'hanging_capture',
  capturingDefender: 'hanging_capture',
  quietMove: 'quiet_attack_setup',
  zugzwang: 'quiet_attack_setup',
  intermezzo: 'zwischenzug',
  kingsideAttack: 'king_hunt',
  mateIn2: 'king_hunt',
  mateIn3: 'king_hunt',
  smotheredMate: 'king_hunt',
  hookMate: 'king_hunt',
  arabianMate: 'king_hunt',
  sacrifice: 'tempo_sacrifice',
  endgame: 'endgame_technique',
  pawnEndgame: 'endgame_technique',
  rookEndgame: 'endgame_technique',
  bishopEndgame: 'endgame_technique',
  knightEndgame: 'endgame_technique',
  queenEndgame: 'endgame_technique',
  promotion: 'endgame_technique',
  advancedPawn: 'endgame_technique',
};

const MOTIF_TITLES = {
  fork: 'Double Attack Fork',
  pin: 'Pin Exploitation',
  skewer: 'Line Skewer',
  discovered_attack: 'Discovered Strike',
  deflection: 'Deflection Tactic',
  overloaded_defender: 'Overloaded Defender',
  back_rank: 'Back-Rank Strike',
  hanging_capture: 'Loose Piece Capture',
  quiet_attack_setup: 'Quiet Killer Move',
  zwischenzug: 'In-Between Move',
  king_hunt: 'King Attack',
  tempo_sacrifice: 'Forcing Sacrifice',
  endgame_technique: 'Endgame Conversion',
};

async function fetchPage(offset) {
  const url = `https://datasets-server.huggingface.co/rows?dataset=Lichess/chess-puzzles&config=default&split=train&offset=${offset}&length=${PAGE_SIZE}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url);
    if (res.ok) {
      const json = await res.json();
      return (json.rows ?? []).map((r) => r.row);
    }
    if (res.status === 429 || res.status >= 500) {
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
      continue;
    }
    throw new Error(`HTTP ${res.status} at offset ${offset}`);
  }
  return [];
}

function mapThemes(themes) {
  const out = new Set();
  for (const t of themes ?? []) {
    if (THEME_TO_MOTIF[t]) out.add(THEME_TO_MOTIF[t]);
  }
  if (out.size === 0) out.add('hanging_capture');
  return Array.from(out).slice(0, 3);
}

function validateAndConvert(row) {
  if (!row || !row.FEN || !row.Moves || !row.PuzzleId) return null;
  if ((row.Popularity ?? 0) < 82) return null;
  if ((row.NbPlays ?? 0) < 150) return null;
  const rating = Number(row.Rating ?? 1200);
  if (rating < 650 || rating > 2450) return null;

  const allMoves = String(row.Moves).trim().split(/\s+/);
  if (allMoves.length < 2) return null;

  try {
    const chess = new Chess(row.FEN);
    const setup = allMoves[0];
    const setupMv = chess.move(
      setup.length > 4
        ? { from: setup.slice(0, 2), to: setup.slice(2, 4), promotion: setup[4] }
        : { from: setup.slice(0, 2), to: setup.slice(2, 4) }
    );
    if (!setupMv) return null;

    const puzzleFen = chess.fen();
    const pvUci = allMoves.slice(1, 7); // up to 6 plies
    if (pvUci.length === 0) return null;

    for (const uci of pvUci) {
      const mv = chess.move(
        uci.length > 4
          ? { from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] }
          : { from: uci.slice(0, 2), to: uci.slice(2, 4) }
      );
      if (!mv) return null;
    }

    const motifs = mapThemes(row.Themes);
    const primaryMotif = motifs[0];
    const title = MOTIF_TITLES[primaryMotif] ?? 'Tactical Strike';

    // Compact tuple: [id, fen, pvSpaceJoined, rating, motifs, title]
    return [`li-${row.PuzzleId}`, puzzleFen, pvUci.join(' '), rating, motifs, title];
  } catch {
    return null;
  }
}

async function main() {
  const seenIds = new Set();
  const seenFens = new Set();
  const collected = [];
  const motifCounts = {};

  // Spread offsets across the dataset for wide diversity of ratings and openings
  const offsets = [];
  for (let i = 0; i < 60; i++) {
    offsets.push(i * 1500);
  }

  let cursor = 0;
  while (collected.length < TARGET_COUNT && cursor < offsets.length) {
    const batch = offsets.slice(cursor, cursor + 4);
    cursor += 4;
    const pages = await Promise.all(batch.map((off) => fetchPage(off)));

    for (const rows of pages) {
      for (const row of rows) {
        if (collected.length >= TARGET_COUNT) break;
        const entry = validateAndConvert(row);
        if (!entry) continue;
        const [id, fen, , , motifs] = entry;
        if (seenIds.has(id) || seenFens.has(fen)) continue;

        // Soft cap any single primary motif to avoid over-concentration
        const primary = motifs[0];
        if ((motifCounts[primary] ?? 0) >= 240 && collected.length < TARGET_COUNT - 200) {
          continue;
        }

        seenIds.add(id);
        seenFens.add(fen);
        motifCounts[primary] = (motifCounts[primary] ?? 0) + 1;
        collected.push(entry);
      }
    }
    console.log(`Collected ${collected.length}/${TARGET_COUNT} verified Lichess puzzles...`);
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const payload = {
    source: 'Lichess Open Puzzle Database (CC0)',
    count: collected.length,
    puzzles: collected,
  };
  fs.writeFileSync(outPath, JSON.stringify(payload), 'utf8');

  const sizeKb = Math.round(fs.statSync(outPath).size / 1024);
  console.log(`Wrote ${collected.length} verified puzzles -> ${outPath} (${sizeKb} KB)`);
  console.log('Motif distribution:', motifCounts);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
