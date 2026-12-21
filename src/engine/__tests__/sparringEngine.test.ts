import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { CORE_ENDGAMES } from '../../data/coreEndgames';
import {
  evaluateSparringState,
  formatRapidClock,
  pickSparringOpponentElo,
} from '../sparringEngine';

describe('sparringEngine & CORE_ENDGAMES', () => {
  it('validates all 7 CORE_ENDGAMES FENs are legal, non-check, non-terminal, and oriented to userColor', () => {
    expect(CORE_ENDGAMES).toHaveLength(7);
    for (const eg of CORE_ENDGAMES) {
      const c = new Chess(eg.fen);
      expect(c.turn()).toBe(eg.userColor);
      expect(c.inCheck()).toBe(false);
      expect(c.isGameOver()).toBe(false);
      expect(eg.initialClockSec).toBeGreaterThanOrEqual(30);
      expect(eg.incrementSec).toBeGreaterThanOrEqual(3);
    }
  });

  it('detects clean win conversion, stalemate blunder, and 10-move hold', () => {
    // Win requires >=4 moves and 3 consecutive dominant evals
    const dom1 = evaluateSparringState({
      fen: '8/8/8/8/4K3/4P3/8/4k3 w - - 0 1',
      userColor: 'w',
      goal: 'win',
      userMovesPlayed: 4,
      winProbUser: 97,
      scoreCpUser: 800,
      mateUser: null,
      consecutiveDominant: 2,
    });
    expect(dom1.status).toBe('won');
    expect(dom1.nextConsecutiveDominant).toBe(3);

    // Slipping advantage loses
    const slip = evaluateSparringState({
      fen: '8/8/8/8/4K3/4P3/8/4k3 w - - 0 1',
      userColor: 'w',
      goal: 'win',
      userMovesPlayed: 3,
      winProbUser: 38,
      scoreCpUser: -120,
      mateUser: null,
      consecutiveDominant: 0,
    });
    expect(slip.status).toBe('lost');

    // Stalemate loses for win goal, wins for hold goal
    const stalemateFen = '7k/5Q2/6K1/8/8/8/8/8 b - - 0 1';
    expect(
      evaluateSparringState({
        fen: stalemateFen,
        userColor: 'w',
        goal: 'win',
        userMovesPlayed: 5,
        winProbUser: 50,
        scoreCpUser: 0,
        mateUser: null,
        consecutiveDominant: 0,
      }).status
    ).toBe('lost');
    expect(
      evaluateSparringState({
        fen: stalemateFen,
        userColor: 'b',
        goal: 'hold',
        userMovesPlayed: 5,
        winProbUser: 50,
        scoreCpUser: 0,
        mateUser: null,
        consecutiveDominant: 0,
      }).status
    ).toBe('won');

    // Hold 10 moves at >= 30% winProb wins
    expect(
      evaluateSparringState({
        fen: '4k3/6R1/8/3KP3/8/8/8/r7 b - - 0 1',
        userColor: 'b',
        goal: 'hold',
        userMovesPlayed: 10,
        winProbUser: 45,
        scoreCpUser: -20,
        mateUser: null,
        consecutiveDominant: 0,
      }).status
    ).toBe('won');
  });

  it('formats rapid clocks with tenths under 10s and clamps sparring Elo cleanly', () => {
    expect(formatRapidClock(90_000)).toBe('1:30');
    expect(formatRapidClock(12_100)).toBe('0:13');
    expect(formatRapidClock(4_300)).toBe('0:04.3');
    expect(formatRapidClock(-500)).toBe('0:00.0');

    expect(pickSparringOpponentElo(undefined, 'win')).toBe(1400);
    expect(pickSparringOpponentElo(1500, 'hold')).toBe(1550);
    expect(pickSparringOpponentElo(500, 'win')).toBe(900);
    expect(pickSparringOpponentElo(2800, 'hold')).toBe(2400);
  });
});
