import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import type { GameRecord, MomentRecord, ReviewLogRecord, TrainingSessionRecord } from '../../types';
import { normalizePositionFen } from '../openingLeaks';
import { getOpeningCacheLimit } from '../openingLoader';
import { computeTransferAnalytics } from '../transferAnalytics';

function makeGame(id: string, pgn: string, playedAt: number): GameRecord {
  return {
    id,
    source: 'lichess',
    pgn,
    white: 'Hero',
    black: 'Rival',
    userColor: 'w',
    result: '1-0',
    playedAt,
    analyzed: true,
    structureHash: 'h',
    summary: 's',
  };
}

describe('transferAnalytics & mobile LRU cap', () => {
  it('caps opening cache to 1 on constrained mobile and 2 on desktop', () => {
    expect(getOpeningCacheLimit(true)).toBe(1);
    expect(getOpeningCacheLimit(false)).toBe(2);
  });

  it('computes 30d retention %, Clock IQ delta, and strict Game Transfer denominator', () => {
    const now = new Date('2026-12-26T00:00:00Z').getTime();
    const day = 86_400_000;

    // Position after 1. e4 e5 2. Nf3 Nc6
    const sim = new Chess();
    sim.move('e4');
    sim.move('e5');
    sim.move('Nf3');
    sim.move('Nc6');
    const drilledFen = sim.fen();
    const drilledKey = normalizePositionFen(drilledFen);

    const reviewLogs: ReviewLogRecord[] = [
      {
        cardId: `rep-w|${drilledKey}`,
        domain: 'opening_node',
        pillar: 'openingMastery',
        rating: 3,
        elapsedMs: 2200,
        hints: 0,
        wasLapse: false,
        retrievabilityBefore: 0.9,
        at: now - 5 * day,
      },
      {
        cardId: 'fsrs-1',
        domain: 'tactical_transfer',
        pillar: 'tacticalSpeed',
        rating: 1,
        elapsedMs: 9000,
        hints: 0,
        wasLapse: true,
        retrievabilityBefore: 0.7,
        at: now - 2 * day,
      },
    ];

    const trainingSessions: TrainingSessionRecord[] = [
      {
        id: 'sl-1',
        mode: 'stoplight',
        startedAt: now - 6 * day,
        completedAt: now - 6 * day,
        accuracyPct: 70,
        itemsCompleted: 6,
        clockIq: 72,
      },
      {
        id: 'sl-2',
        mode: 'stoplight',
        startedAt: now - 1 * day,
        completedAt: now - 1 * day,
        accuracyPct: 85,
        itemsCompleted: 6,
        clockIq: 84,
      },
    ];

    // 1. Pre-drill game containing the node AND post-drill game NOT containing the node
    const preDrillGame = makeGame('g-old', '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6', now - 10 * day);
    const otherGame = makeGame('g-other', '1. d4 d5 2. c4 e6', now - 1 * day);
    const untested = computeTransferAnalytics({
      reviewLogs,
      trainingSessions,
      games: [preDrillGame, otherGame],
      moments: [],
      now,
    });
    expect(untested.retention30d?.overallPct).toBe(50);
    expect(untested.retention30d?.openingsPct).toBe(100);
    expect(untested.retention30d?.tacticsPct).toBe(0);
    expect(untested.clockIq?.latest).toBe(84);
    expect(untested.clockIq?.delta7d).toBe(12);
    // Crucial honesty check: NOT 100%! Must report 0/0 "No repeat tests yet"
    expect(untested.gameTransfer.testedCount).toBe(0);
    expect(untested.gameTransfer.label).toBe('No repeat tests yet');

    // 2. Post-drill game reaches the drilled node cleanly -> 1/1 clean
    const cleanPostGame = makeGame('g-clean', '1. e4 e5 2. Nf3 Nc6 3. Bb5 a6', now - 1 * day);
    const cleanRes = computeTransferAnalytics({
      reviewLogs,
      trainingSessions,
      games: [cleanPostGame],
      moments: [],
      now,
    });
    expect(cleanRes.gameTransfer).toEqual({ cleanCount: 1, testedCount: 1, label: '1/1 clean' });

    // 3. Post-drill game reaches the drilled node with a mistake -> 0/1 clean
    const mistakeMoment: MomentRecord = {
      id: 'm-err',
      gameId: 'g-clean',
      moveNumber: 3,
      fen: drilledFen,
      fenBefore: drilledFen,
      lens: 'ROLE_REVERSAL',
      sideToPlay: 'w',
      userPlayedUci: 'h2h4',
      bestPvUci: ['f1b5'],
      winDropPct: 20,
      causalSummary: '',
      diagnosticPrompt: '',
      diagnosticTargetSquares: [],
      solved: false,
      attempts: 0,
      due: 0,
      depthLayer: 1,
      fingerprint: {
        motifs: ['fork'],
        plyDepth: 1,
        moveRoleSeq: [],
        activePieces: [],
        geometryVectors: [],
        occupiedSquares: [],
      },
    };
    const slippedRes = computeTransferAnalytics({
      reviewLogs,
      trainingSessions,
      games: [cleanPostGame],
      moments: [mistakeMoment],
      now,
    });
    expect(slippedRes.gameTransfer).toEqual({ cleanCount: 0, testedCount: 1, label: '0/1 clean' });
  });
});
