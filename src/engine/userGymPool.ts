import { Chess } from 'chess.js';
import type { CorpusItem, GameRecord, MomentRecord } from '../types';
import { normalizePositionFen } from './openingLeaks';
import { createChessFromPgnStart, moveToUci } from './physics';

export type GymPoolSource = 'mix' | 'my_games' | 'library';

function countBoardPieces(chess: Chess): { nonKingCount: number; majorMinorCount: number } {
  let nonKingCount = 0;
  let majorMinorCount = 0;
  for (const row of chess.board()) {
    for (const piece of row) {
      if (!piece || piece.type === 'k') continue;
      nonKingCount++;
      if (piece.type !== 'p') majorMinorCount++;
    }
  }
  return { nonKingCount, majorMinorCount };
}

/**
 * Extracts spoiler-free middlegame and solved-tactic positions from uploaded games
 * for Look Ahead and Spot Loose drills.
 */
export function extractUserGameGymPositions(
  games: GameRecord[],
  moments: MomentRecord[],
  opts?: { maxGames?: number; maxPositions?: number }
): CorpusItem[] {
  const maxGames = opts?.maxGames ?? 25;
  const maxPositions = opts?.maxPositions ?? 200;

  const unsolvedSpoilerFens = new Set<string>(
    moments.filter((m) => !m.solved).map((m) => normalizePositionFen(m.fen))
  );
  const gamesById = new Map<string, GameRecord>(games.map((g) => [g.id, g]));
  const seenFens = new Set<string>();
  const out: CorpusItem[] = [];

  // Source A: Solved tactical moments (safe from spoiling active Review queue)
  for (const m of moments) {
    if (out.length >= maxPositions) break;
    if (!m.solved || m.bestPvUci.length < 3) continue;

    try {
      const checkChess = new Chess(m.fen);
      if (checkChess.inCheck() || checkChess.isGameOver()) continue;
    } catch {
      continue;
    }

    const normFen = normalizePositionFen(m.fen);
    if (unsolvedSpoilerFens.has(normFen) || seenFens.has(normFen)) continue;
    seenFens.add(normFen);

    const g = gamesById.get(m.gameId);
    const opponent = g ? (g.userColor === 'w' ? g.black : g.white) : 'Opponent';

    out.push({
      id: `gym-moment-${m.id}`,
      fen: m.fen,
      pvUci: m.bestPvUci,
      rating: 1300 + m.depthLayer * 150,
      motifs: m.fingerprint.motifs,
      title: 'Your game',
      fingerprint: m.fingerprint,
      source: 'user_mined',
      gameMeta: {
        gameId: m.gameId,
        opponent,
        moveNumber: m.moveNumber,
        userColor: m.sideToPlay,
      },
    });
  }

  // Source B: Sample middlegame positions directly from uploaded game PGNs
  for (const game of games.slice(0, maxGames)) {
    if (out.length >= maxPositions) break;

    const chess = new Chess();
    try {
      chess.loadPgn(game.pgn);
    } catch {
      continue;
    }

    const history = chess.history({ verbose: true });
    if (history.length < 14) continue;

    const sim = createChessFromPgnStart(game.pgn);
    const maxSamplePly = Math.min(history.length - 4, 64);
    // Start sampling at Move 9+ on normal games so rooks have castled/connected instead of corner-rook openings
    const startSamplePly = history.length >= 26 ? 16 : 10;
    const opponent = game.userColor === 'w' ? game.black : game.white;

    for (let ply = 0; ply <= maxSamplePly; ply++) {
      if (out.length >= maxPositions) break;
      const move = history[ply];
      if (!move) break;

      const shouldSample =
        ply >= startSamplePly &&
        sim.turn() === game.userColor &&
        (ply - startSamplePly) % 4 <= 1 &&
        !sim.inCheck() &&
        !sim.isGameOver();

      if (shouldSample) {
        const { nonKingCount, majorMinorCount } = countBoardPieces(sim);
        if (nonKingCount >= 8 && majorMinorCount >= 4) {
          const fen = sim.fen();
          const normFen = normalizePositionFen(fen);
          if (!unsolvedSpoilerFens.has(normFen) && !seenFens.has(normFen)) {
            const pvUci = history.slice(ply, Math.min(history.length, ply + 8)).map(moveToUci);
            if (pvUci.length >= 4) {
              seenFens.add(normFen);
              out.push({
                id: `gym-game-${game.id}-${ply}`,
                fen,
                pvUci,
                rating: 1400,
                motifs: ['quiet_attack_setup'],
                title: 'Your game',
                fingerprint: {
                  motifs: ['quiet_attack_setup'],
                  plyDepth: pvUci.length,
                  moveRoleSeq: [],
                  activePieces: [],
                  geometryVectors: [],
                  occupiedSquares: [],
                },
                source: 'user_mined',
                gameMeta: {
                  gameId: game.id,
                  opponent,
                  moveNumber: Math.floor(ply / 2) + 1,
                  userColor: game.userColor,
                },
              });
            }
          }
        }
      }

      sim.move(move);
    }
  }

  return out;
}

export function resolveGymCandidatePool(params: {
  libraryPool: CorpusItem[];
  userPool: CorpusItem[];
  source: GymPoolSource;
  roundIdx: number;
  filter?: (c: CorpusItem) => boolean;
}): CorpusItem[] {
  const { libraryPool, userPool, source, roundIdx, filter } = params;
  const filteredLib = filter ? libraryPool.filter(filter) : libraryPool;
  const filteredUser = filter ? userPool.filter(filter) : userPool;

  if (source === 'library') {
    return filteredLib.length > 0 ? filteredLib : libraryPool;
  }

  if (source === 'my_games') {
    if (filteredUser.length > 0) return filteredUser;
    if (userPool.length > 0) return userPool;
    return filteredLib.length > 0 ? filteredLib : libraryPool;
  }

  // 'mix': blend user games (~1 in 3 rounds, starting with round 0) with library
  if (filteredUser.length > 0 && roundIdx % 3 === 0) {
    return filteredUser;
  }

  if (filteredLib.length > 0) return filteredLib;
  if (filteredUser.length > 0) return filteredUser;
  return libraryPool;
}
