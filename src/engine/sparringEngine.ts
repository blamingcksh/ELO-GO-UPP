import { Chess } from 'chess.js';
import type { Color } from '../types';

export interface SparringEvalInput {
  fen: string;
  userColor: Color;
  goal: 'win' | 'hold';
  userMovesPlayed: number;
  winProbUser: number;
  scoreCpUser: number;
  mateUser: number | null;
  consecutiveDominant: number;
}

export interface SparringEvalOutcome {
  status: 'playing' | 'won' | 'lost';
  reason?: string;
  nextConsecutiveDominant: number;
}

/**
 * Pure sparring outcome evaluator for live-clock conversion and survival drills.
 */
export function evaluateSparringState(input: SparringEvalInput): SparringEvalOutcome {
  const {
    fen,
    userColor,
    goal,
    userMovesPlayed,
    winProbUser,
    scoreCpUser,
    mateUser,
    consecutiveDominant,
  } = input;

  let chess: Chess | null = null;
  try {
    chess = new Chess(fen);
  } catch {
    chess = null;
  }

  if (chess) {
    if (chess.isCheckmate()) {
      const winner: Color = chess.turn() === 'w' ? 'b' : 'w';
      if (winner === userColor) {
        return {
          status: 'won',
          reason: 'Checkmate! Clean finish.',
          nextConsecutiveDominant: consecutiveDominant + 1,
        };
      }
      return {
        status: 'lost',
        reason: 'Checkmated.',
        nextConsecutiveDominant: 0,
      };
    }

    if (chess.isDraw()) {
      const isStalemate = chess.isStalemate();
      if (goal === 'hold') {
        return {
          status: 'won',
          reason: isStalemate ? 'Saved the draw via stalemate!' : 'Held the draw cleanly!',
          nextConsecutiveDominant: consecutiveDominant + 1,
        };
      }
      return {
        status: 'lost',
        reason: isStalemate ? 'Stalemate blunder — gave away the win.' : 'Allowed a draw from a winning position.',
        nextConsecutiveDominant: 0,
      };
    }
  }

  if (goal === 'win') {
    const isDominant =
      winProbUser >= 96 ||
      scoreCpUser >= 700 ||
      (mateUser !== null && mateUser > 0 && mateUser <= 5);
    const nextDom = isDominant ? consecutiveDominant + 1 : 0;

    if (userMovesPlayed >= 4 && nextDom >= 3) {
      return {
        status: 'won',
        reason: 'Clean conversion — completely winning!',
        nextConsecutiveDominant: nextDom,
      };
    }

    if (userMovesPlayed >= 2 && (winProbUser <= 42 || scoreCpUser <= -80)) {
      return {
        status: 'lost',
        reason: 'Advantage slipped away.',
        nextConsecutiveDominant: 0,
      };
    }

    return {
      status: 'playing',
      nextConsecutiveDominant: nextDom,
    };
  }

  // goal === 'hold'
  if (userMovesPlayed >= 10 && winProbUser >= 30) {
    return {
      status: 'won',
      reason: 'Held steady for 10 moves!',
      nextConsecutiveDominant: consecutiveDominant + 1,
    };
  }

  if (winProbUser <= 10 || (mateUser !== null && mateUser < 0 && mateUser >= -5)) {
    return {
      status: 'lost',
      reason: 'Defense collapsed.',
      nextConsecutiveDominant: 0,
    };
  }

  return {
    status: 'playing',
    nextConsecutiveDominant: consecutiveDominant,
  };
}

/**
 * Formats remaining clock milliseconds as m:ss (>=10s) or 0:0s.d (<10s).
 */
export function formatRapidClock(ms: number): string {
  const clamped = Math.max(0, ms);
  const totalSec = clamped / 1000;
  if (totalSec < 10) {
    return `0:0${totalSec.toFixed(1)}`;
  }
  const whole = Math.ceil(totalSec);
  const mins = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

/**
 * Picks a fair rapid sparring Elo near the player's actual rating.
 */
export function pickSparringOpponentElo(
  userElo?: number | null,
  goal: 'win' | 'hold' = 'win'
): number {
  const base = typeof userElo === 'number' && Number.isFinite(userElo) ? userElo : 1400;
  const offset = goal === 'win' ? 0 : 50;
  return Math.max(900, Math.min(2400, Math.round(base + offset)));
}
