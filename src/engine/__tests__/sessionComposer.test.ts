import { describe, expect, it } from 'vitest';
import { createEmptyCard, Rating } from 'ts-fsrs';
import type { FsrsCardRecord, RepertoireProgressRecord } from '../../types';
import {
  composeDailySession,
  DURATION_CARD_CAP,
  shouldShowTiltWrapUp,
  summarizeComposition,
} from '../sessionComposer';
import { scheduleCard } from '../srsCore';

function makeFsrsCard(
  id: string,
  due: number,
  cardKind: 'tactical_transfer' | 'steelman_defense' = 'tactical_transfer'
): FsrsCardRecord {
  const c = scheduleCard(cardKind, createEmptyCard(new Date(due - 86_400_000)), Rating.Good, new Date(due - 86_400_000)).card;
  return {
    id,
    originMomentId: id,
    originFen: '8/8/8/8/8/8/4K3/4k3 w - - 0 1',
    originPvUci: ['e2e3'],
    fingerprint: {
      motifs: ['fork'],
      plyDepth: 1,
      moveRoleSeq: [],
      activePieces: ['k'],
      geometryVectors: [],
      occupiedSquares: [],
    },
    card: { ...c, due: new Date(due) },
    stage: 'ANCHOR',
    seenCorpusIds: [],
    due,
    cardKind,
  };
}

function makeOpeningProg(repId: string, nodeKey: string, due: number): RepertoireProgressRecord {
  const c = createEmptyCard(new Date(due));
  return {
    id: `${repId}|${nodeKey}`,
    repId,
    nodeKey,
    card: { ...c, due: new Date(due) },
    recentResults: [],
    attempts: 1,
    correct: 0,
    locked: false,
    due,
    stage: 'learning',
  };
}

describe('sessionComposer', () => {
  it('emits ONLY move-based SRS card kinds and honors 5m/15m/25m caps', () => {
    const now = Date.now();
    const fsrsCards = Array.from({ length: 15 }, (_, i) =>
      makeFsrsCard(`t-${i}`, now - 1000, i % 5 === 0 ? 'steelman_defense' : 'tactical_transfer')
    );
    const repProg = Array.from({ length: 15 }, (_, i) =>
      makeOpeningProg(i < 10 ? 'rep-a' : 'rep-b', `n-${i}`, now - 1000)
    );

    const allowed = new Set([
      'opening_node',
      'opening_deviation_punish',
      'tactical_transfer',
      'steelman_defense',
    ]);

    for (const dur of [5, 15, 25] as const) {
      const steps = composeDailySession({
        duration: dur,
        fsrsCards,
        repertoireProgress: repProg,
        now,
        isMobile: true,
      });
      expect(steps).toHaveLength(DURATION_CARD_CAP[dur]);
      for (const s of steps) {
        expect(allowed.has(s.kind)).toBe(true);
      }
    }

    // All opening items in a 5m mobile workout stay grouped in the highest-priority repId
    const quick = composeDailySession({
      duration: 5,
      fsrsCards,
      repertoireProgress: repProg,
      now,
      isMobile: true,
    });
    const openingRepIds = new Set(
      quick.filter((s) => s.kind === 'opening_node').map((s) => s.repId)
    );
    expect(openingRepIds.size).toBeLessThanOrEqual(1);
    expect(summarizeComposition(quick)).toContain('Opening');
    expect(summarizeComposition([])).toBe('All caught up');
  });

  it('triggers inline Wrap up tilt guard only after 3 consecutive misses', () => {
    expect(shouldShowTiltWrapUp(0)).toBe(false);
    expect(shouldShowTiltWrapUp(2)).toBe(false);
    expect(shouldShowTiltWrapUp(3)).toBe(true);
    expect(shouldShowTiltWrapUp(5)).toBe(true);
  });
});
