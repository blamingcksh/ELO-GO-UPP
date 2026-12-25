import { describe, expect, it } from 'vitest';
import { createEmptyCard, Rating, State } from 'ts-fsrs';
import {
  canAwardEasy,
  chooseOpeningContextMode,
  computeNormalizedOpeningPaceMs,
  computeOpeningGrade,
  computePostReviewCoolingMs,
  computeTacticalGrade,
  deriveOpeningStage,
  getCardRetrievability,
  isLeechCard,
  isPracticeAhead,
  scheduleCard,
  scoreCardPriority,
} from '../srsCore';

describe('srsCore (FSRS-6 unified scheduler)', () => {
  it('calls ts-fsrs v6 scheduler.retrievability cleanly without throwing', () => {
    const t0 = new Date('2026-12-01T12:00:00Z');
    const empty = createEmptyCard(t0);
    expect(getCardRetrievability('tactical_transfer', empty, t0)).toBe(1);

    const reviewed = scheduleCard('tactical_transfer', empty, Rating.Good, t0).card;
    const later = new Date(t0.getTime() + 7 * 86_400_000);
    const r = getCardRetrievability('tactical_transfer', reviewed, later);
    expect(Number.isFinite(r)).toBe(true);
    expect(r).toBeGreaterThan(0);
    expect(r).toBeLessThanOrEqual(1);
  });

  it('prevents working-memory cheating: guided/new cards never earn Easy or +6d jumps', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    const fresh = createEmptyCard(now);

    expect(canAwardEasy(fresh, now)).toBe(false);
    const g = computeOpeningGrade({
      card: fresh,
      outcome: 'perfect',
      elapsedMs: 600,
      paceMs: 3000,
      ply: 4,
      now,
      lastGuidedAtMs: now.getTime() - 30_000,
    });
    expect(g.grade).toBe(Rating.Good);
    expect(g.rating).toBe('solid');

    const scheduled = scheduleCard('opening_node', fresh, g.grade, now).card;
    expect(deriveOpeningStage(scheduled)).toBe('learning');
    expect(scheduled.due.getTime() - now.getTime()).toBeLessThan(86_400_000);
  });

  it('triggers honest lapse (Again + Relearning + lapses++) on due Review miss instead of tripling stability', () => {
    const t0 = new Date('2026-12-01T12:00:00Z');
    let card = scheduleCard('tactical_transfer', createEmptyCard(t0), Rating.Good, t0).card;
    card = scheduleCard(
      'tactical_transfer',
      card,
      Rating.Good,
      new Date(card.due.getTime() + 60_000)
    ).card;
    expect(card.state).toBe(State.Review);

    const beforeStability = card.stability;
    const dueTime = new Date(card.due.getTime() + 60_000);
    const grade = computeTacticalGrade({
      solvedFirstTry: false,
      hintsUsed: 0,
      targetUserPlies: 1,
      timeTakenSec: 8,
      timeLimitSec: 25,
      card,
      now: dueTime,
    });
    expect(grade).toBe(Rating.Again);

    const lapsed = scheduleCard('tactical_transfer', card, grade, dueTime).card;
    expect(lapsed.state).toBe(State.Relearning);
    expect(lapsed.lapses).toBe(card.lapses + 1);
    expect(lapsed.stability).toBeLessThan(beforeStability);
  });

  it('detects practice-ahead cards, leeches, and post-Review cooling-off delays', () => {
    const now = new Date('2026-12-20T12:00:00Z');
    const reviewed = scheduleCard('tactical_transfer', createEmptyCard(now), Rating.Good, now).card;
    expect(isPracticeAhead(reviewed, now.getTime())).toBe(true);
    expect(isPracticeAhead(reviewed, reviewed.due.getTime() + 1000)).toBe(false);
    expect(isLeechCard({ ...reviewed, lapses: 6 })).toBe(true);
    expect(isLeechCard({ ...reviewed, lapses: 1 }, 80)).toBe(true);
    expect(isLeechCard({ ...reviewed, lapses: 1 }, 30)).toBe(false);

    expect(computePostReviewCoolingMs({ failed: true, clean: false })).toBe(20 * 60_000);
    expect(computePostReviewCoolingMs({ failed: false, clean: false })).toBe(4 * 3_600_000);
    expect(computePostReviewCoolingMs({ failed: false, clean: true })).toBe(20 * 3_600_000);
  });

  it('normalizes pace by ply, ranks priority by ROI + retrievability, and gates context modes', () => {
    expect(computeNormalizedOpeningPaceMs(3000, 12)).toBeGreaterThan(
      computeNormalizedOpeningPaceMs(3000, 2)
    );

    const now = new Date('2026-12-20T12:00:00Z');
    const dueCard = scheduleCard('tactical_transfer', createEmptyCard(now), Rating.Good, now).card;
    const leakScore = scoreCardPriority({
      domain: 'tactical_transfer',
      card: dueCard,
      now,
      hasActiveGameLeak: true,
    });
    const trapScore = scoreCardPriority({
      domain: 'tactical_transfer',
      card: dueCard,
      now,
      maiaTag: 'COMMON_TRAP',
    });
    const engineOnlyScore = scoreCardPriority({
      domain: 'tactical_transfer',
      card: dueCard,
      now,
      maiaTag: 'ENGINE_ONLY',
    });
    expect(leakScore).toBeGreaterThan(trapScore);
    expect(trapScore).toBeGreaterThan(engineOnlyScore);

    expect(chooseOpeningContextMode({ ...dueCard, state: State.Learning, stability: 2 }, true)).toBe(
      'path'
    );
    expect(
      chooseOpeningContextMode({ ...dueCard, state: State.Review, stability: 8 }, true, () => 0.2)
    ).toBe('cold');
    expect(
      chooseOpeningContextMode({ ...dueCard, state: State.Review, stability: 20 }, true, () => 0.9)
    ).toBe('curveball');
  });
});
