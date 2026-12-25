import { describe, expect, it } from 'vitest';
import type { CompiledRepertoire, RepertoireProgressRecord } from '../../types';
import {
  computeRepertoireEfd,
  createInitialProgress,
  decodeResponseCard,
  gradeOpeningMove,
  isNodeLocked,
  pickMistakeDeviation,
  reconstructPathToNode,
  recommendBandForElo,
} from '../openingTrainer';
import { runRepertoireDoctor } from '../openingClosedLoop';

function makeRep(): CompiledRepertoire {
  return {
    schemaVersion: 1,
    id: 'test-rep',
    name: 'Test GM Rep',
    color: 'w',
    primaryBand: 'b4',
    deltaMaxWinPct: 0.5,
    budget: 500,
    root: 'n0',
    playerNodes: 3,
    opponentNodes: 1,
    bands: {
      b4: { efd: 1.7, coverageCurve: { m4: 80 } },
    },
    nodes: {
      n0: {
        kind: 'player',
        fen: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
        ply: 0,
        reach: { b4: 1 },
        best: { uci: 'e2e4', cp: 25, winStm: 52.3, deltaWin: 0, pv: ['e2e4', 'e7e5'] },
        alts: [{ uci: 'd2d4', cp: 22, deltaWin: 0.3 }],
        explanation: 'Takes central space.',
        next: 'n1',
      },
      n1: {
        kind: 'opponent',
        fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
        ply: 1,
        reach: { b4: 1 },
        probs: {
          b4: { e7e5: 0.6, c7c5: 0.35, h7h5: 0.05 },
          b1: { e7e5: 0.75, c7c5: 0.15, h7h5: 0.1 },
        },
        children: { e7e5: 'n2', c7c5: 'n3' },
        cards: {
          h7h5: ['d2d4', 145, 1, 'd2d4 g8f6 b1c3'],
        },
      },
      n2: {
        kind: 'player',
        fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
        ply: 2,
        reach: { b4: 0.6 },
        best: { uci: 'g1f3', cp: 24, winStm: 52.2, deltaWin: 0, pv: ['g1f3'] },
        alts: [],
        next: null,
      },
      n3: {
        kind: 'player',
        fen: 'rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
        ply: 2,
        reach: { b4: 0.35 },
        best: { uci: 'g1f3', cp: 26, winStm: 52.4, deltaWin: 0, pv: ['g1f3'] },
        alts: [],
        next: null,
      },
    },
  };
}

describe('openingTrainer', () => {
  it('decodes compact response cards accurately', () => {
    const decoded = decodeResponseCard(['d2d4', 145, 1, 'd2d4 g8f6 b1c3']);
    expect(decoded.replyUci).toBe('d2d4');
    expect(decoded.deltaWinPct).toBe(14.5);
    expect(decoded.tagName).toBe('HANGS_MATERIAL');
    expect(decoded.pvUci).toEqual(['d2d4', 'g8f6', 'b1c3']);
  });

  it('grades perfect, sound alternatives, overrides, and mistakes in 0ms', () => {
    const node = makeRep().nodes.n0;
    if (node.kind !== 'player') throw new Error('expected player node');

    expect(gradeOpeningMove(node, 'e2e4').kind).toBe('perfect');
    expect(gradeOpeningMove(node, 'd2d4').kind).toBe('sound_alt');
    expect(gradeOpeningMove(node, 'h2h4').kind).toBe('wrong');
    expect(gradeOpeningMove(node, 'd2d4', 'd2d4').kind).toBe('perfect');
    expect(gradeOpeningMove(node, 'e2e4', 'd2d4').kind).toBe('sound_alt');
  });

  it('locks only after stability >= 21d + 3 fast unguided results (ignoring guided views)', () => {
    const base = createInitialProgress('test-rep', 'n0', new Date('2026-12-23T12:00:00Z'));
    const syntheticLocked: Pick<RepertoireProgressRecord, 'card' | 'recentResults'> = {
      card: { ...base.card, stability: 24 },
      recentResults: [
        { ok: true, ms: 1800, at: 1 },
        { ok: true, ms: 2200, at: 2 },
        { ok: true, ms: 2900, at: 3 },
      ],
    };
    expect(isNodeLocked(syntheticLocked)).toBe(true);

    // Guided results must NOT count toward locking
    expect(
      isNodeLocked({
        ...syntheticLocked,
        recentResults: [
          { ok: true, ms: 900, at: 1, guided: true },
          { ok: true, ms: 1800, at: 2 },
          { ok: true, ms: 2200, at: 3 },
        ],
      })
    ).toBe(false);

    // Slow median fails default 3000ms threshold but passes custom normalized pace limit
    const slower: Pick<RepertoireProgressRecord, 'card' | 'recentResults'> = {
      ...syntheticLocked,
      recentResults: [
        { ok: true, ms: 3500, at: 1 },
        { ok: true, ms: 3400, at: 2 },
        { ok: true, ms: 2100, at: 3 },
      ],
    };
    expect(isNodeLocked(slower, 3000)).toBe(false);
    expect(isNodeLocked(slower, 4000)).toBe(true);
  });

  it('computes full and locked EFD exactly via DP and reconstructs highest-reach paths', () => {
    const rep = makeRep();
    expect(computeRepertoireEfd(rep, 'b4')).toBeCloseTo(1.95, 2);
    expect(computeRepertoireEfd(rep, 'b4', new Set(['n0']))).toBeCloseTo(1.0, 2);
    expect(computeRepertoireEfd(rep, 'b4', new Set(['n0', 'n2']))).toBeCloseTo(1.6, 2);
    expect(reconstructPathToNode(rep, 'n3', 'b4')).toEqual(['e2e4', 'c7c5']);
  });

  it('picks mistake deviations, recommends Elo bands, and runs Repertoire Doctor', () => {
    const rep = makeRep();
    const mistake = pickMistakeDeviation(rep, 'n1', () => 0);
    expect(mistake).not.toBeNull();
    expect(mistake!.uci).toBe('h7h5');
    expect(mistake!.decoded.deltaWinPct).toBe(14.5);
    expect(pickMistakeDeviation(rep, 'n0')).toBeNull();

    const smallDeltaRep = makeRep();
    if (smallDeltaRep.nodes.n1.kind === 'opponent') {
      smallDeltaRep.nodes.n1.cards = { h7h5: ['d2d4', 20, 0, 'd2d4'] };
    }
    expect(pickMistakeDeviation(smallDeltaRep, 'n1')).toBeNull();

    expect(recommendBandForElo(950, 'chesscom')).toBe('b1');
    expect(recommendBandForElo(1300, 'chesscom')).toBe('b2');
    expect(recommendBandForElo(1900, 'lichess')).toBe('b3');
    expect(recommendBandForElo(2500, 'lichess')).toBe('b4');

    const report = runRepertoireDoctor([], 'w');
    expect(report.gamesCount).toBe(0);
    expect(report.recommendation).toContain('White · 1.e4');
  });
});
