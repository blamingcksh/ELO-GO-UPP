import { Chess } from 'chess.js';

export interface OpeningBookMove {
  uci: string;
  prob: number;
}

type BookTier = 'club' | 'balanced' | 'advanced';

interface BookLine {
  moves: string[];
  weight: number;
  tier?: BookTier;
}

interface WeightBuckets {
  club: number;
  balanced: number;
  advanced: number;
}

/**
 * Curated human opening book (plies 0–9 / moves 1–5) for Maia-2.
 *
 * CSSLab's Maia-2 was trained after discarding the first 10 plies of every game,
 * so raw inference on early opening moves produces out-of-distribution shuffling
 * (e.g. 1.e4 Nf6 2.Nf3 Ng8). This book covers major rapid openings and transpositions
 * until Maia-2 enters its training distribution around move 4–5.
 *
 * Weights are additive across lines sharing a prefix, grouped into realistic
 * Lichess Rapid proportions with subtle Elo-tier shaping (`club` vs `advanced`).
 */
const BOOK_LINES: BookLine[] = [
  // =========================================================================
  // 1. e4 e5  (Target total ~155: heavy club/balanced share)
  // =========================================================================
  // Italian Game
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd3', 'd6'], weight: 14, tier: 'balanced' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'c3', 'Nf6', 'd4', 'exd4'], weight: 9, tier: 'balanced' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'd3', 'Nf6', 'Nc3', 'd6'], weight: 12, tier: 'club' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'O-O', 'Nf6', 'd3', 'd6'], weight: 10, tier: 'balanced' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Bc5', 'Nc3', 'Nf6', 'd3', 'd6'], weight: 8, tier: 'club' },
  // Two Knights Defense
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'd3', 'Bc5', 'O-O', 'd6'], weight: 7, tier: 'balanced' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'Ng5', 'd5', 'exd5', 'Na5'], weight: 6, tier: 'club' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bc4', 'Nf6', 'Nc3', 'Nxe4', 'Nxe4', 'd5'], weight: 5, tier: 'club' },
  // Ruy Lopez
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Be7'], weight: 9, tier: 'advanced' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'a6', 'Ba4', 'Nf6', 'O-O', 'Bc5'], weight: 5, tier: 'balanced' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'Nf6', 'O-O', 'Nxe4', 'd4', 'Nd6'], weight: 5, tier: 'advanced' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Bb5', 'Bc5', 'c3', 'Nf6', 'O-O', 'O-O'], weight: 4, tier: 'balanced' },
  // Scotch Game
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Nxd4', 'Nf6', 'Nxc6', 'bxc6'], weight: 6, tier: 'balanced' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Nxd4', 'Bc5', 'Be3', 'Qf6'], weight: 5, tier: 'balanced' },
  // Four Knights
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Nc3', 'Nf6', 'Bb5', 'Bb4', 'O-O', 'O-O'], weight: 6, tier: 'club' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'Nc3', 'Nf6', 'Bc4', 'Nxe4', 'Nxe4', 'd5'], weight: 5, tier: 'club' },
  // Ponziani
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'c3', 'd5', 'Qa4', 'Nf6'], weight: 3, tier: 'club' },
  { moves: ['e4', 'e5', 'Nf3', 'Nc6', 'c3', 'Nf6', 'd4', 'Nxe4'], weight: 3, tier: 'club' },
  // Petrov Defense
  { moves: ['e4', 'e5', 'Nf3', 'Nf6', 'Nxe5', 'd6', 'Nf3', 'Nxe4', 'd4', 'd5'], weight: 5, tier: 'advanced' },
  { moves: ['e4', 'e5', 'Nf3', 'Nf6', 'Nxe5', 'Nc6', 'Nxc6', 'dxc6', 'd3', 'Bc5'], weight: 3, tier: 'club' },
  // Philidor Defense
  { moves: ['e4', 'e5', 'Nf3', 'd6', 'd4', 'exd4', 'Nxd4', 'Nf6', 'Nc3', 'Be7'], weight: 5, tier: 'club' },
  { moves: ['e4', 'e5', 'Nf3', 'd6', 'd4', 'Nf6', 'Nc3', 'Nbd7', 'Bc4', 'Be7'], weight: 4, tier: 'club' },
  // Vienna Game
  { moves: ['e4', 'e5', 'Nc3', 'Nf6', 'Bc4', 'Nxe4', 'Qh5', 'Nd6'], weight: 3, tier: 'club' },
  { moves: ['e4', 'e5', 'Nc3', 'Nf6', 'f4', 'd5', 'fxe5', 'Nxe4'], weight: 4, tier: 'balanced' },
  { moves: ['e4', 'e5', 'Nc3', 'Nc6', 'g3', 'Nf6', 'Bg2', 'Bc5'], weight: 3, tier: 'balanced' },
  { moves: ['e4', 'e5', 'Nc3', 'Nc6', 'Bc4', 'Nf6', 'd3', 'Bc5'], weight: 4, tier: 'club' },
  // Bishop's Opening
  { moves: ['e4', 'e5', 'Bc4', 'Nf6', 'd3', 'Bc5', 'Nf3', 'd6'], weight: 4, tier: 'club' },
  { moves: ['e4', 'e5', 'Bc4', 'Bc5', 'Nf3', 'Nc6', 'd3', 'Nf6'], weight: 3, tier: 'club' },
  // King's Gambit
  { moves: ['e4', 'e5', 'f4', 'exf4', 'Nf3', 'g5', 'Bc4', 'Bg7'], weight: 3, tier: 'club' },
  { moves: ['e4', 'e5', 'f4', 'd5', 'exd5', 'e4', 'd3', 'Nf6'], weight: 2, tier: 'balanced' },
  { moves: ['e4', 'e5', 'f4', 'Bc5', 'Nf3', 'd6', 'c3', 'Nf6'], weight: 2, tier: 'club' },
  // Center Game & Wayward Queen
  { moves: ['e4', 'e5', 'd4', 'exd4', 'Qxd4', 'Nc6', 'Qe3', 'Nf6', 'Nc3', 'Bb4'], weight: 4, tier: 'club' },
  { moves: ['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'g6', 'Qf3', 'Nf6', 'Ne2', 'Bg7'], weight: 3, tier: 'club' },

  // =========================================================================
  // 1. e4 c5  (Sicilian Defense — target total ~122: heavier advanced share)
  // =========================================================================
  // Open Sicilian
  { moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'a6'], weight: 18, tier: 'advanced' },
  { moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'g6'], weight: 10, tier: 'advanced' },
  { moves: ['e4', 'c5', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'Nc6'], weight: 8, tier: 'advanced' },
  { moves: ['e4', 'c5', 'Nf3', 'Nc6', 'd4', 'cxd4', 'Nxd4', 'Nf6', 'Nc3', 'e5'], weight: 12, tier: 'advanced' },
  { moves: ['e4', 'c5', 'Nf3', 'Nc6', 'd4', 'cxd4', 'Nxd4', 'e5', 'Nb5', 'd6'], weight: 7, tier: 'advanced' },
  { moves: ['e4', 'c5', 'Nf3', 'Nc6', 'd4', 'cxd4', 'Nxd4', 'g6', 'Nc3', 'Bg7'], weight: 8, tier: 'balanced' },
  { moves: ['e4', 'c5', 'Nf3', 'e6', 'd4', 'cxd4', 'Nxd4', 'a6', 'Nc3', 'Qc7'], weight: 9, tier: 'advanced' },
  { moves: ['e4', 'c5', 'Nf3', 'e6', 'd4', 'cxd4', 'Nxd4', 'Nc6', 'Nc3', 'Qc7'], weight: 7, tier: 'advanced' },
  // Rossolimo / Moscow
  { moves: ['e4', 'c5', 'Nf3', 'Nc6', 'Bb5', 'g6', 'O-O', 'Bg7', 'c3', 'Nf6'], weight: 6, tier: 'advanced' },
  { moves: ['e4', 'c5', 'Nf3', 'd6', 'Bb5+', 'Bd7', 'Bxd7+', 'Qxd7', 'O-O', 'Nc6'], weight: 5, tier: 'advanced' },
  // Closed Sicilian
  { moves: ['e4', 'c5', 'Nc3', 'Nc6', 'g3', 'g6', 'Bg2', 'Bg7', 'd3', 'd6'], weight: 6, tier: 'balanced' },
  { moves: ['e4', 'c5', 'Nc3', 'Nc6', 'f4', 'g6', 'Nf3', 'Bg7', 'Bb5', 'Nd4'], weight: 4, tier: 'balanced' },
  { moves: ['e4', 'c5', 'Nc3', 'Nc6', 'Nf3', 'd6', 'd4', 'cxd4', 'Nxd4', 'Nf6'], weight: 4, tier: 'balanced' },
  // Alapin
  { moves: ['e4', 'c5', 'c3', 'Nf6', 'e5', 'Nd5', 'd4', 'cxd4', 'Nf3', 'Nc6'], weight: 6, tier: 'advanced' },
  { moves: ['e4', 'c5', 'c3', 'd5', 'exd5', 'Qxd5', 'd4', 'Nf6', 'Nf3', 'e6'], weight: 5, tier: 'balanced' },
  { moves: ['e4', 'c5', 'c3', 'd5', 'exd5', 'Nf6', 'd4', 'Nxd5', 'Nf3', 'e6'], weight: 3, tier: 'advanced' },
  // Bowdler Attack & Smith-Morra
  { moves: ['e4', 'c5', 'Bc4', 'e6', 'Nc3', 'Nc6', 'Nf3', 'Nf6'], weight: 5, tier: 'club' },
  { moves: ['e4', 'c5', 'Bc4', 'Nc6', 'Nf3', 'e6', 'O-O', 'Nf6'], weight: 3, tier: 'club' },
  { moves: ['e4', 'c5', 'd4', 'cxd4', 'c3', 'dxc3', 'Nxc3', 'Nc6', 'Nf3', 'd6'], weight: 4, tier: 'club' },

  // =========================================================================
  // 1. e4 e6  (French Defense — target total ~62)
  // =========================================================================
  { moves: ['e4', 'e6', 'd4', 'd5', 'e5', 'c5', 'c3', 'Nc6', 'Nf3', 'Qb6'], weight: 14, tier: 'balanced' },
  { moves: ['e4', 'e6', 'd4', 'd5', 'Nc3', 'Nf6', 'e5', 'Nfd7', 'f4', 'c5'], weight: 11, tier: 'advanced' },
  { moves: ['e4', 'e6', 'd4', 'd5', 'Nc3', 'Bb4', 'e5', 'c5', 'a3', 'Bxc3+'], weight: 9, tier: 'advanced' },
  { moves: ['e4', 'e6', 'd4', 'd5', 'Nd2', 'c5', 'exd5', 'Qxd5', 'Ngf3', 'cxd4'], weight: 8, tier: 'advanced' },
  { moves: ['e4', 'e6', 'd4', 'd5', 'exd5', 'exd5', 'Nf3', 'Nf6', 'Bd3', 'Bd6'], weight: 12, tier: 'club' },
  { moves: ['e4', 'e6', 'Nf3', 'd5', 'exd5', 'exd5', 'd4', 'Nf6', 'Bd3', 'Bd6'], weight: 5, tier: 'club' },
  { moves: ['e4', 'e6', 'Nf3', 'd5', 'e5', 'c5', 'c3', 'Nc6'], weight: 4, tier: 'balanced' },

  // =========================================================================
  // 1. e4 c6  (Caro-Kann Defense — target total ~54)
  // =========================================================================
  { moves: ['e4', 'c6', 'd4', 'd5', 'e5', 'Bf5', 'Nf3', 'e6', 'Be2', 'c5'], weight: 13, tier: 'balanced' },
  { moves: ['e4', 'c6', 'd4', 'd5', 'Nc3', 'dxe4', 'Nxe4', 'Bf5', 'Ng3', 'Bg6'], weight: 12, tier: 'advanced' },
  { moves: ['e4', 'c6', 'd4', 'd5', 'exd5', 'cxd5', 'Bd3', 'Nc6', 'c3', 'Nf6'], weight: 11, tier: 'balanced' },
  { moves: ['e4', 'c6', 'd4', 'd5', 'Nd2', 'dxe4', 'Nxe4', 'Nf6', 'Nxf6+', 'exf6'], weight: 7, tier: 'advanced' },
  { moves: ['e4', 'c6', 'd4', 'd5', 'Nc3', 'dxe4', 'Nxe4', 'Nd7', 'Nf3', 'Ngf6'], weight: 5, tier: 'advanced' },
  { moves: ['e4', 'c6', 'Nf3', 'd5', 'Nc3', 'Bg4', 'h3', 'Bxf3', 'Qxf3', 'e6'], weight: 4, tier: 'club' },

  // =========================================================================
  // 1. e4 d5  (Scandinavian Defense — target total ~36)
  // =========================================================================
  { moves: ['e4', 'd5', 'exd5', 'Qxd5', 'Nc3', 'Qa5', 'd4', 'Nf6', 'Nf3', 'c6'], weight: 12, tier: 'balanced' },
  { moves: ['e4', 'd5', 'exd5', 'Qxd5', 'Nc3', 'Qd6', 'd4', 'Nf6', 'Nf3', 'a6'], weight: 7, tier: 'balanced' },
  { moves: ['e4', 'd5', 'exd5', 'Qxd5', 'Nc3', 'Qd8', 'd4', 'Nf6', 'Nf3', 'Bf5'], weight: 6, tier: 'club' },
  { moves: ['e4', 'd5', 'exd5', 'Nf6', 'd4', 'Nxd5', 'Nf3', 'g6', 'Be2', 'Bg7'], weight: 7, tier: 'advanced' },
  { moves: ['e4', 'd5', 'exd5', 'Nf6', 'c4', 'c6', 'dxc6', 'Nxc6'], weight: 4, tier: 'club' },

  // =========================================================================
  // 1. e4 d6 / Nf6 / g6  (Pirc, Alekhine, Modern — target total ~29)
  // =========================================================================
  { moves: ['e4', 'd6', 'd4', 'Nf6', 'Nc3', 'g6', 'Nf3', 'Bg7', 'Be2', 'O-O'], weight: 8, tier: 'balanced' },
  { moves: ['e4', 'd6', 'd4', 'Nf6', 'Nc3', 'g6', 'Be3', 'Bg7', 'Qd2', 'c6'], weight: 5, tier: 'advanced' },
  { moves: ['e4', 'Nf6', 'e5', 'Nd5', 'd4', 'd6', 'Nf3', 'Bg4', 'Be2', 'e6'], weight: 5, tier: 'balanced' },
  { moves: ['e4', 'Nf6', 'e5', 'Nd5', 'd4', 'd6', 'c4', 'Nb6', 'exd6', 'cxd6'], weight: 4, tier: 'advanced' },
  { moves: ['e4', 'g6', 'd4', 'Bg7', 'Nc3', 'd6', 'Nf3', 'Nf6', 'Be2', 'O-O'], weight: 7, tier: 'balanced' },

  // =========================================================================
  // 1. d4 d5  (Target total ~114)
  // =========================================================================
  // Queen's Gambit
  { moves: ['d4', 'd5', 'c4', 'e6', 'Nc3', 'Nf6', 'Bg5', 'Be7', 'e3', 'O-O'], weight: 14, tier: 'advanced' },
  { moves: ['d4', 'd5', 'c4', 'e6', 'Nf3', 'Nf6', 'Nc3', 'Be7', 'Bf4', 'O-O'], weight: 11, tier: 'advanced' },
  { moves: ['d4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'Nc3', 'dxc4', 'a4', 'Bf5'], weight: 12, tier: 'advanced' },
  { moves: ['d4', 'd5', 'c4', 'c6', 'Nf3', 'Nf6', 'Nc3', 'e6', 'e3', 'Nbd7'], weight: 9, tier: 'advanced' },
  { moves: ['d4', 'd5', 'c4', 'dxc4', 'Nf3', 'Nf6', 'e3', 'e6', 'Bxc4', 'c5'], weight: 9, tier: 'balanced' },
  { moves: ['d4', 'd5', 'c4', 'dxc4', 'e3', 'Nf6', 'Bxc4', 'e6', 'Nf3', 'c5'], weight: 6, tier: 'club' },
  // London System
  { moves: ['d4', 'd5', 'Bf4', 'Nf6', 'e3', 'e6', 'Nf3', 'Bd6', 'Bg3', 'O-O'], weight: 12, tier: 'club' },
  { moves: ['d4', 'd5', 'Bf4', 'Nf6', 'e3', 'c5', 'c3', 'Nc6', 'Nd2', 'e6'], weight: 10, tier: 'balanced' },
  { moves: ['d4', 'd5', 'Bf4', 'c5', 'e3', 'Nc6', 'c3', 'Nf6', 'Nf3', 'Qb6'], weight: 6, tier: 'balanced' },
  { moves: ['d4', 'd5', 'Bf4', 'e6', 'e3', 'Nf6', 'Nf3', 'c5', 'c3', 'Nc6'], weight: 5, tier: 'club' },
  { moves: ['d4', 'd5', 'Bf4', 'Bf5', 'e3', 'e6', 'Nf3', 'Nf6', 'c4', 'c6'], weight: 4, tier: 'club' },
  { moves: ['d4', 'd5', 'Nf3', 'Nf6', 'Bf4', 'e6', 'e3', 'c5', 'c3', 'Nc6'], weight: 5, tier: 'balanced' },
  { moves: ['d4', 'd5', 'Nf3', 'Nf6', 'Bf4', 'c5', 'e3', 'Nc6', 'c3', 'Qb6'], weight: 4, tier: 'balanced' },
  // Colle & Jobava London
  { moves: ['d4', 'd5', 'Nf3', 'Nf6', 'e3', 'e6', 'Bd3', 'c5', 'c3', 'Nc6'], weight: 5, tier: 'club' },
  { moves: ['d4', 'd5', 'Nc3', 'Nf6', 'Bf4', 'e6', 'e3', 'Bd6', 'Nf3', 'O-O'], weight: 5, tier: 'balanced' },
  { moves: ['d4', 'd5', 'Nc3', 'Nf6', 'Bf4', 'c5', 'e3', 'a6', 'Nf3', 'Nc6'], weight: 4, tier: 'balanced' },

  // =========================================================================
  // 1. d4 Nf6  (Target total ~102)
  // =========================================================================
  { moves: ['d4', 'Nf6', 'c4', 'e6', 'Nc3', 'Bb4', 'e3', 'O-O', 'Bd3', 'd5'], weight: 14, tier: 'advanced' },
  { moves: ['d4', 'Nf6', 'c4', 'e6', 'Nc3', 'd5', 'Bg5', 'Be7', 'e3', 'O-O'], weight: 10, tier: 'advanced' },
  { moves: ['d4', 'Nf6', 'c4', 'e6', 'Nf3', 'd5', 'Nc3', 'Be7', 'Bg5', 'O-O'], weight: 8, tier: 'advanced' },
  { moves: ['d4', 'Nf6', 'c4', 'e6', 'Nf3', 'b6', 'g3', 'Bb7', 'Bg2', 'Be7'], weight: 7, tier: 'advanced' },
  { moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'd6', 'Nf3', 'O-O'], weight: 16, tier: 'advanced' },
  { moves: ['d4', 'Nf6', 'c4', 'g6', 'Nc3', 'd5', 'cxd5', 'Nxd5', 'e4', 'Nxc3'], weight: 9, tier: 'advanced' },
  { moves: ['d4', 'Nf6', 'Bf4', 'd5', 'e3', 'c5', 'c3', 'Nc6', 'Nf3', 'e6'], weight: 9, tier: 'club' },
  { moves: ['d4', 'Nf6', 'Bf4', 'g6', 'e3', 'Bg7', 'Nf3', 'O-O', 'Be2', 'd6'], weight: 6, tier: 'balanced' },
  { moves: ['d4', 'Nf6', 'Bf4', 'e6', 'e3', 'c5', 'c3', 'b6', 'Nf3', 'Bb7'], weight: 5, tier: 'balanced' },
  { moves: ['d4', 'Nf6', 'Nf3', 'd5', 'e3', 'e6', 'Bd3', 'c5', 'O-O', 'Nc6'], weight: 6, tier: 'balanced' },
  { moves: ['d4', 'Nf6', 'Nf3', 'g6', 'c4', 'Bg7', 'Nc3', 'O-O', 'e4', 'd6'], weight: 5, tier: 'balanced' },
  { moves: ['d4', 'Nf6', 'Bg5', 'Ne4', 'Bf4', 'd5', 'e3', 'c5'], weight: 4, tier: 'balanced' },
  { moves: ['d4', 'Nf6', 'Bg5', 'd5', 'e3', 'c5', 'c3', 'Nc6'], weight: 3, tier: 'club' },

  // =========================================================================
  // 1. d4 e6 / g6 / c5 / f5  (Target total ~84)
  // =========================================================================
  { moves: ['d4', 'e6', 'c4', 'd5', 'Nc3', 'Nf6', 'Bg5', 'Be7', 'e3', 'O-O'], weight: 10, tier: 'balanced' },
  { moves: ['d4', 'e6', 'c4', 'Nf6', 'Nc3', 'Bb4', 'Qc2', 'O-O', 'a3', 'Bxc3+'], weight: 8, tier: 'advanced' },
  { moves: ['d4', 'e6', 'e4', 'd5', 'Nc3', 'Nf6', 'e5', 'Nfd7'], weight: 6, tier: 'balanced' },
  { moves: ['d4', 'e6', 'Bf4', 'd5', 'e3', 'Nf6', 'Nf3', 'c5'], weight: 5, tier: 'club' },
  { moves: ['d4', 'e6', 'Nf3', 'Nf6', 'c4', 'd5', 'Nc3', 'Be7'], weight: 4, tier: 'balanced' },
  { moves: ['d4', 'g6', 'c4', 'Bg7', 'Nc3', 'd6', 'e4', 'Nf6', 'Nf3', 'O-O'], weight: 18, tier: 'balanced' },
  { moves: ['d4', 'c5', 'd5', 'e6', 'c4', 'exd5', 'cxd5', 'd6', 'Nc3', 'g6'], weight: 8, tier: 'advanced' },
  { moves: ['d4', 'c5', 'd5', 'd6', 'c4', 'g6', 'Nc3', 'Bg7', 'e4', 'Nf6'], weight: 6, tier: 'balanced' },
  { moves: ['d4', 'c5', 'd5', 'Nf6', 'c4', 'e6', 'Nc3', 'exd5', 'cxd5', 'd6'], weight: 5, tier: 'advanced' },
  { moves: ['d4', 'f5', 'c4', 'Nf6', 'g3', 'e6', 'Bg2', 'Be7', 'Nf3', 'O-O'], weight: 6, tier: 'balanced' },
  { moves: ['d4', 'f5', 'g3', 'Nf6', 'Bg2', 'e6', 'Nf3', 'Be7', 'O-O', 'O-O'], weight: 5, tier: 'balanced' },
  { moves: ['d4', 'f5', 'Nf3', 'Nf6', 'g3', 'e6', 'Bg2', 'd5'], weight: 4, tier: 'club' },

  // =========================================================================
  // Flank & Reti / English / King's Indian Attack / Other First Moves (~250)
  // =========================================================================
  // 1. Nf3 (Target ~100)
  { moves: ['Nf3', 'd5', 'd4', 'Nf6', 'c4', 'e6', 'Nc3', 'Be7'], weight: 28, tier: 'advanced' },
  { moves: ['Nf3', 'd5', 'g3', 'Nf6', 'Bg2', 'c6', 'O-O', 'Bf5'], weight: 18, tier: 'balanced' },
  { moves: ['Nf3', 'Nf6', 'c4', 'g6', 'Nc3', 'Bg7', 'd4', 'O-O'], weight: 22, tier: 'advanced' },
  { moves: ['Nf3', 'Nf6', 'g3', 'd5', 'Bg2', 'e6', 'O-O', 'Be7'], weight: 14, tier: 'balanced' },
  { moves: ['Nf3', 'c5', 'c4', 'Nc6', 'Nc3', 'Nf6', 'g3', 'g6'], weight: 10, tier: 'advanced' },
  { moves: ['Nf3', 'e6', 'd4', 'd5', 'c4', 'Nf6', 'Nc3', 'Be7'], weight: 8, tier: 'balanced' },

  // 1. c4 (English — target ~80)
  { moves: ['c4', 'e5', 'Nc3', 'Nf6', 'g3', 'd5', 'cxd5', 'Nxd5'], weight: 20, tier: 'advanced' },
  { moves: ['c4', 'e5', 'Nc3', 'Nc6', 'g3', 'g6', 'Bg2', 'Bg7'], weight: 14, tier: 'balanced' },
  { moves: ['c4', 'c5', 'Nc3', 'Nc6', 'g3', 'g6', 'Bg2', 'Bg7'], weight: 16, tier: 'advanced' },
  { moves: ['c4', 'Nf6', 'Nc3', 'e6', 'Nf3', 'd5', 'd4', 'Be7'], weight: 16, tier: 'advanced' },
  { moves: ['c4', 'e6', 'Nc3', 'd5', 'd4', 'Nf6', 'Nf3', 'Be7'], weight: 8, tier: 'balanced' },
  { moves: ['c4', 'c6', 'd4', 'd5', 'Nf3', 'Nf6', 'Nc3', 'e6'], weight: 6, tier: 'balanced' },

  // 1. Nc3 (target ~40)
  { moves: ['Nc3', 'd5', 'e4', 'd4', 'Nce2', 'e5', 'Ng3', 'Be6'], weight: 14, tier: 'club' },
  { moves: ['Nc3', 'e5', 'Nf3', 'Nc6', 'd4', 'exd4', 'Nxd4', 'Nf6'], weight: 12, tier: 'club' },
  { moves: ['Nc3', 'Nf6', 'e4', 'e5', 'Nf3', 'Nc6'], weight: 8, tier: 'balanced' },
  { moves: ['Nc3', 'c5', 'Nf3', 'Nc6', 'd4', 'cxd4', 'Nxd4', 'Nf6'], weight: 6, tier: 'balanced' },

  // 1. g3 (target ~30)
  { moves: ['g3', 'd5', 'Bg2', 'e5', 'd3', 'Nf6', 'Nf3', 'Nc6'], weight: 12, tier: 'balanced' },
  { moves: ['g3', 'e5', 'Bg2', 'd5', 'd3', 'Nf6', 'Nf3', 'Nc6'], weight: 10, tier: 'balanced' },
  { moves: ['g3', 'Nf6', 'Bg2', 'd5', 'Nf3', 'c5', 'O-O', 'Nc6'], weight: 8, tier: 'advanced' },

  // 1. f4 / b3 / e3 / d3 (minor rapid openings)
  { moves: ['f4', 'd5', 'Nf3', 'Nf6', 'e3', 'g6', 'b3', 'Bg7'], weight: 5, tier: 'club' },
  { moves: ['f4', 'e5', 'fxe5', 'd6', 'exd6', 'Bxd6'], weight: 4, tier: 'club' },
  { moves: ['b3', 'e5', 'Bb2', 'Nc6', 'e3', 'Nf6', 'Bb5', 'Bd6'], weight: 5, tier: 'balanced' },
  { moves: ['b3', 'd5', 'Bb2', 'Nf6', 'e3', 'e6', 'Nf3', 'Be7'], weight: 4, tier: 'balanced' },
  { moves: ['e3', 'd5', 'd4', 'Nf6', 'Nf3', 'e6', 'Bd3', 'c5'], weight: 5, tier: 'club' },
  { moves: ['e3', 'e5', 'c4', 'Nf6', 'Nc3', 'd5', 'cxd5', 'Nxd5'], weight: 4, tier: 'club' },
  { moves: ['d3', 'd5', 'Nf3', 'Nf6', 'g3', 'g6', 'Bg2', 'Bg7'], weight: 4, tier: 'club' },
  { moves: ['d3', 'e5', 'Nf3', 'Nc6', 'g3', 'd5', 'Bg2', 'Nf6'], weight: 4, tier: 'club' },
];

function normalizeBookKey(fen: string): string {
  const parts = fen.trim().split(/\s+/);
  if (parts.length < 3) return fen.trim();
  return `${parts[0]} ${parts[1]} ${parts[2]}`;
}

let compiledBook: Map<string, Map<string, WeightBuckets>> | null = null;

function getCompiledBook(): Map<string, Map<string, WeightBuckets>> {
  if (compiledBook) return compiledBook;

  const book = new Map<string, Map<string, WeightBuckets>>();
  for (const line of BOOK_LINES) {
    const chess = new Chess();
    const tier: BookTier = line.tier ?? 'balanced';

    for (const san of line.moves) {
      const key = normalizeBookKey(chess.fen());
      const mv = chess.move(san);
      if (!mv) {
        throw new Error(`Invalid SAN "${san}" in maiaOpeningBook line: ${line.moves.join(' ')}`);
      }
      const uci = mv.from + mv.to + (mv.promotion ?? '');
      let movesMap = book.get(key);
      if (!movesMap) {
        movesMap = new Map<string, WeightBuckets>();
        book.set(key, movesMap);
      }
      let buckets = movesMap.get(uci);
      if (!buckets) {
        buckets = { club: 0, balanced: 0, advanced: 0 };
        movesMap.set(uci, buckets);
      }
      buckets[tier] += line.weight;
    }
  }

  compiledBook = book;
  return book;
}

/**
 * Looks up weighted human opening book moves for `fen` scaled for `elo` (1100–1900).
 * Returns `null` when the position is outside the curated opening book.
 */
export function lookupMaiaOpeningBook(fen: string, elo = 1500): OpeningBookMove[] | null {
  const book = getCompiledBook();
  const key = normalizeBookKey(fen);
  const candidates = book.get(key);
  if (!candidates || candidates.size === 0) return null;

  let chess: Chess;
  try {
    chess = new Chess(fen);
  } catch {
    return null;
  }

  const legalUcis = new Set(
    chess.moves({ verbose: true }).map((m) => m.from + m.to + (m.promotion ?? ''))
  );

  const clampedElo = Number.isFinite(elo) ? elo : 1500;
  const t = Math.max(0, Math.min(1, (clampedElo - 1100) / 800));
  const clubMult = 1.35 - 0.7 * t;
  const advMult = 0.65 + 0.7 * t;

  const weighted: Array<{ uci: string; w: number }> = [];
  let total = 0;

  for (const [uci, b] of candidates.entries()) {
    if (!legalUcis.has(uci)) continue;
    const w = b.club * clubMult + b.balanced + b.advanced * advMult;
    if (w > 0) {
      weighted.push({ uci, w });
      total += w;
    }
  }

  if (weighted.length === 0 || total <= 0) return null;

  return weighted
    .map(({ uci, w }) => ({ uci, prob: w / total }))
    .sort((a, b) => b.prob - a.prob);
}

/**
 * Samples a move from opening book probabilities in log-space using temperature & topK.
 */
export function sampleOpeningBookMove(
  moves: OpeningBookMove[],
  opts: { temperature?: number; topK?: number; rng?: () => number } = {}
): string | null {
  if (moves.length === 0) return null;
  const { temperature = 0.85, topK = 6, rng = Math.random } = opts;

  const sorted = [...moves].sort((a, b) => b.prob - a.prob);
  if (temperature === 0) return sorted[0].uci;

  const pool = sorted.slice(0, Math.max(1, topK));
  const logs = pool.map((m) => Math.log(Math.max(m.prob, 1e-30)));
  const maxLog = Math.max(...logs);
  const weights = logs.map((l) => Math.exp((l - maxLog) / temperature));
  const total = weights.reduce((a, b) => a + b, 0);

  let r = rng() * total;
  for (let i = 0; i < pool.length; i++) {
    r -= weights[i];
    if (r < 0) return pool[i].uci;
  }
  return pool[pool.length - 1].uci;
}
