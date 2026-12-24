import { describe, expect, it } from 'vitest';
import type { CompiledRepertoire, GameRecord, RepertoireProgressRecord } from '../../types';
import {
  applySrsAttempt,
  buildActiveGameLeakMap,
  computePersonalPaceMs,
  computeTroubleScore,
  createSrsSessionState,
  formatInterval,
  isTroubleSpot,
  MAX_ACTIVE_LEARNING,
  pickNextSrsCard,
  summarizeSrsState,
} from '../openingSrs';
import { createInitialProgress } from '../openingTrainer';

function makeChainRep(): CompiledRepertoire {
  return {
    schemaVersion: 1,
    id: 'chain-rep',
    name: 'Chain Test',
    color: 'w',
    primaryBand: 'b4',
    deltaMaxWinPct: 0.5,
    budget: 100,
    root: 'p0',
    playerNodes: 4,
    opponentNodes: 3,
    bands: { b4: { efd: 3, coverageCurve: { m4: 90 } } },
    nodes: {
      p0: {
        kind: 'player',
        fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
        ply: 0,
        reach: { b4: 1 },
        best: { uci: 'e2e4', cp: 25, winStm: 52, deltaWin: 0, pv: ['e2e4'] },
        alts: [],
        next: 'o1',
      },
      o1: {
        kind: 'opponent',
        fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
        ply: 1,
        reach: { b4: 1 },
        probs: { b4: { e7e5: 0.9 } },
        children: { e7e5: 'p2' },
        cards: {},
      },
      p2: {
        kind: 'player',
        fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
        ply: 2,
        reach: { b4: 0.9 },
        best: { uci: 'g1f3', cp: 24, winStm: 52, deltaWin: 0, pv: ['g1f3'] },
        alts: [],
        next: 'o3',
      },
      o3: {
        kind: 'opponent',
        fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
        ply: 3,
        reach: { b4: 0.9 },
        probs: { b4: { b8c6: 0.85 } },
        children: { b8c6: 'p4' },
        cards: {},
      },
      p4: {
        kind: 'player',
        fen: 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3',
        ply: 4,
        reach: { b4: 0.8 },
        best: { uci: 'f1b5', cp: 26, winStm: 52, deltaWin: 0, pv: ['f1b5'] },
        alts: [],
        next: 'o5',
      },
      o5: {
        kind: 'opponent',
        fen: 'r1bqkbnr/pppp1ppp/2n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R b KQkq - 3 3',
        ply: 5,
        reach: { b4: 0.8 },
        probs: { b4: { a7a6: 0.8 } },
        children: { a7a6: 'p6' },
        cards: {},
      },
      p6: {
        kind: 'player',
        fen: 'r1bqkbnr/1ppp1ppp/p1n5/1B2p3/4P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 0 4',
        ply: 6,
        reach: { b4: 0.65 },
        best: { uci: 'b5a4', cp: 25, winStm: 52, deltaWin: 0, pv: ['b5a4'] },
        alts: [],
        next: null,
      },
    },
  };
}

describe('openingSrs', () => {
  it('computes personal pace ignoring guided views and clamping extremes', () => {
    // Sparse data -> 3000ms default
    expect(computePersonalPaceMs([])).toBe(3000);

    const base = createInitialProgress('chain-rep', 'p0', new Date(1000));
    // Guided samples should be ignored
    const guidedOnly: RepertoireProgressRecord = {
      ...base,
      recentResults: Array.from({ length: 10 }, (_, i) => ({ ok: true, ms: 900, at: i, guided: true })),
    };
    expect(computePersonalPaceMs([guidedOnly])).toBe(3000);

    // Very fast unguided -> clamped to 1800ms
    const fast: RepertoireProgressRecord = {
      ...base,
      recentResults: Array.from({ length: 10 }, (_, i) => ({ ok: true, ms: 1000, at: i })),
    };
    expect(computePersonalPaceMs([fast])).toBe(1800);

    // Very slow unguided -> clamped to 4500ms
    const slow: RepertoireProgressRecord = {
      ...base,
      recentResults: Array.from({ length: 10 }, (_, i) => ({ ok: true, ms: 9000, at: i })),
    };
    expect(computePersonalPaceMs([slow])).toBe(4500);

    // Mid-range unguided -> exact median
    const mid: RepertoireProgressRecord = {
      ...base,
      recentResults: Array.from({ length: 9 }, (_, i) => ({ ok: true, ms: 2400 + i * 100, at: i })),
    };
    expect(computePersonalPaceMs([mid])).toBe(2800);
  });

  it('transitions new -> guided -> unguided pass/miss accurately', () => {
    const now = new Date('2026-12-24T12:00:00Z');
    const paceMs = 3000;

    // 1. Guided teach does not increment attempts or graduate
    const g = applySrsAttempt({
      repId: 'chain-rep',
      nodeKey: 'p0',
      mode: 'guided',
      outcome: 'perfect',
      elapsedMs: 1200,
      paceMs,
      now,
    });
    expect(g.rating).toBe('guided');
    expect(g.needsSessionRetest).toBe(true);
    expect(g.record.stage).toBe('learning');
    expect(g.record.guidedViews).toBe(1);
    expect(g.record.attempts).toBe(0);

    // 2. Unguided fast recall graduates with Easy interval
    const pass = applySrsAttempt({
      existing: g.record,
      repId: 'chain-rep',
      nodeKey: 'p0',
      mode: 'unguided',
      outcome: 'perfect',
      elapsedMs: 1500,
      paceMs,
      now,
    });
    expect(pass.rating).toBe('instant');
    expect(pass.needsSessionRetest).toBe(false);
    expect(pass.record.stage).toBe('graduated');
    expect(pass.record.attempts).toBe(1);
    expect(pass.record.correct).toBe(1);
    expect(pass.nextIntervalLabel).toContain('Next review in');

    // 3. Unguided slow recall -> Hard
    const slow = applySrsAttempt({
      existing: pass.record,
      repId: 'chain-rep',
      nodeKey: 'p0',
      mode: 'unguided',
      outcome: 'perfect',
      elapsedMs: 6500,
      paceMs,
      now: new Date(now.getTime() + 86_400_000),
    });
    expect(slow.rating).toBe('slow');
    expect(slow.needsSessionRetest).toBe(false);

    // 4. Unguided miss -> learning, records lastWrongUci, queues retest
    const miss = applySrsAttempt({
      existing: pass.record,
      repId: 'chain-rep',
      nodeKey: 'p0',
      mode: 'unguided',
      outcome: 'wrong',
      elapsedMs: 4000,
      paceMs,
      playedWrongUci: 'd2d3',
      now: new Date(now.getTime() + 2 * 86_400_000),
    });
    expect(miss.rating).toBe('missed');
    expect(miss.needsSessionRetest).toBe(true);
    expect(miss.record.stage).toBe('learning');
    expect(miss.record.lastWrongUci).toBe('d2d3');
  });

  it('flags trouble spots from repeated misses or hesitation and formats intervals', () => {
    const base = createInitialProgress('chain-rep', 'p0', new Date(0));
    const clean: RepertoireProgressRecord = {
      ...base,
      attempts: 3,
      correct: 3,
      recentResults: [
        { ok: true, ms: 1600, at: 1 },
        { ok: true, ms: 1800, at: 2 },
        { ok: true, ms: 1500, at: 3 },
      ],
    };
    expect(computeTroubleScore(clean, 3000)).toBe(0);
    expect(isTroubleSpot(clean, 3000)).toBe(false);

    const flaky: RepertoireProgressRecord = {
      ...base,
      attempts: 3,
      correct: 1,
      card: { ...base.card, lapses: 2, difficulty: 8 },
      recentResults: [
        { ok: true, ms: 2500, at: 1 },
        { ok: false, ms: 5500, at: 2 },
        { ok: false, ms: 6000, at: 3 },
      ],
    };
    expect(computeTroubleScore(flaky, 3000)).toBeGreaterThanOrEqual(40);
    expect(isTroubleSpot(flaky, 3000)).toBe(true);

    expect(formatInterval(60_000)).toBe('in 1 min');
    expect(formatInterval(6 * 60_000)).toBe('in 6 min');
    expect(formatInterval(3 * 3_600_000)).toBe('in 3 hours');
    expect(formatInterval(6 * 86_400_000)).toBe('in 6 days');
    expect(formatInterval(21 * 86_400_000)).toBe('in 3 weeks');
  });

  it('chains new moves up to MAX_ACTIVE_LEARNING then switches to unguided re-test', () => {
    const rep = makeChainRep();
    const prog = new Map<string, RepertoireProgressRecord>();
    const session = createSrsSessionState();
    const now = Date.now();

    // First card is root p0, guided new move
    const c1 = pickNextSrsCard({
      rep,
      band: 'b4',
      progressMap: prog,
      session,
      paceMs: 3000,
      gameLeakMap: new Map(),
      now,
    });
    expect(c1?.kind).toBe('switch');
    expect(c1?.nextNodeKey).toBe('p0');
    expect(c1?.guided).toBe(true);
    expect(c1?.reason).toBe('new');

    // Teach p0, p2, p4 (MAX_ACTIVE_LEARNING = 3)
    const keys = ['p0', 'p2', 'p4'];
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      const r = applySrsAttempt({
        repId: rep.id,
        nodeKey: k,
        mode: 'guided',
        outcome: 'perfect',
        elapsedMs: 1200,
        paceMs: 3000,
        now: new Date(now),
      });
      prog.set(r.record.id, r.record);
      session.cardsDone++;
      session.retestQueue.set(k, { readyAt: session.cardsDone + 2, wasMiss: false });

      const nxt = pickNextSrsCard({
        rep,
        band: 'b4',
        progressMap: prog,
        session,
        paceMs: 3000,
        gameLeakMap: new Map(),
        currentNodeKey: k,
        now,
      });

      if (i < MAX_ACTIVE_LEARNING - 1) {
        expect(nxt?.kind).toBe('chain');
        expect(nxt?.guided).toBe(true);
        expect(nxt?.reason).toBe('new');
      } else {
        // After 3rd new move, must pause/switch to re-test p0 without arrow
        expect(nxt?.kind).toBe('switch');
        expect(nxt?.nextNodeKey).toBe('p0');
        expect(nxt?.guided).toBe(false);
        expect(nxt?.reason).toBe('retest');
      }
    }
  });

  it('enforces prerequisites, boosts game leaks, and summarizes trouble nodes', () => {
    const rep = makeChainRep();
    const prog = new Map<string, RepertoireProgressRecord>();
    const session = createSrsSessionState();
    const now = Date.now();

    // Teach only p0 -> p4 is NOT eligible yet (p2 unseen)
    const g0 = applySrsAttempt({
      repId: rep.id,
      nodeKey: 'p0',
      mode: 'guided',
      outcome: 'perfect',
      elapsedMs: 1000,
      paceMs: 3000,
      now: new Date(now),
    });
    prog.set(g0.record.id, g0.record);

    const leakMap = new Map([
      ['p4', { opponent: 'Alex', moveNumber: 3, playedAt: now - 1000, playedUci: 'd2d3' }],
    ]);
    const pickWithoutPrereq = pickNextSrsCard({
      rep,
      band: 'b4',
      progressMap: prog,
      session,
      paceMs: 3000,
      gameLeakMap: leakMap,
      now,
    });
    expect(pickWithoutPrereq?.nextNodeKey).not.toBe('p4');

    // Once p2 is seen, leak at p4 jumps to front
    const g2 = applySrsAttempt({
      repId: rep.id,
      nodeKey: 'p2',
      mode: 'guided',
      outcome: 'perfect',
      elapsedMs: 1000,
      paceMs: 3000,
      now: new Date(now),
    });
    prog.set(g2.record.id, g2.record);

    const pickWithPrereq = pickNextSrsCard({
      rep,
      band: 'b4',
      progressMap: prog,
      session,
      paceMs: 3000,
      gameLeakMap: leakMap,
      now,
    });
    expect(pickWithPrereq?.nextNodeKey).toBe('p4');
    expect(pickWithPrereq?.reason).toBe('game_leak');

    // Real-game leak detection & clearing after clean unguided answer
    const game: GameRecord = {
      id: 'g1',
      source: 'lichess',
      white: 'Me',
      black: 'Rival',
      userColor: 'w',
      result: '0-1',
      timeControl: 'rapid',
      pgn: '1. d4 d5 2. c4',
      playedAt: now - 5000,
      analyzed: false,
      userElo: 1400,
      structureHash: 'test-hash',
      summary: 'test game',
    };
    const emptyLeaks = buildActiveGameLeakMap([game], rep, new Map());
    expect(emptyLeaks.get('p0')?.opponent).toBe('Rival');

    const solvedAfter = applySrsAttempt({
      repId: rep.id,
      nodeKey: 'p0',
      mode: 'unguided',
      outcome: 'perfect',
      elapsedMs: 1500,
      paceMs: 3000,
      now: new Date(now),
    });
    const clearedLeaks = buildActiveGameLeakMap([game], rep, new Map([[solvedAfter.record.id, solvedAfter.record]]));
    expect(clearedLeaks.has('p0')).toBe(false);

    // summarizeSrsState counts learned, due, and trouble nodes
    const missRec: RepertoireProgressRecord = {
      ...g2.record,
      attempts: 3,
      correct: 1,
      stage: 'learning',
      lastWrongUci: 'd2d3',
      card: { ...g2.record.card, lapses: 2, difficulty: 8 },
      recentResults: [
        { ok: false, ms: 5000, at: 1 },
        { ok: false, ms: 5500, at: 2 },
        { ok: true, ms: 4000, at: 3 },
      ],
    };
    const summaryMap = new Map<string, RepertoireProgressRecord>([
      [g0.record.id, g0.record], // learning, 0 attempts -> due=1, learned=0
      [missRec.id, missRec], // trouble, 3 attempts -> due=2, learned=1
    ]);
    const summary = summarizeSrsState(rep, summaryMap, 3000, now);
    expect(summary.total).toBe(4);
    expect(summary.learned).toBe(1);
    expect(summary.due).toBe(2);
    expect(summary.troubleCount).toBe(1);
    expect(summary.troubleNodes[0].nodeKey).toBe('p2');
    expect(summary.troubleNodes[0].lastWrongUci).toBe('d2d3');
  });
});
