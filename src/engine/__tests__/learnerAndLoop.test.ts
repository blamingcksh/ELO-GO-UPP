import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { CORE_ENDGAMES } from '../../data/coreEndgames';
import { DEFAULT_SKILL_PROFILE } from '../../db/database';
import type {
  CompiledRepertoire,
  CustomRepertoireRecord,
  GameRecord,
  MomentRecord,
  RepertoireProgressRecord,
} from '../../types';
import {
  ensureBrainPillars,
  getCognitiveScaffolds,
  getWeakestPillar,
  seedBrainPillars,
} from '../learnerModel';
import { auditGameAgainstRepertoire, createPatchFromCompiledCard } from '../openingClosedLoop';
import { normalizePositionFen } from '../openingLeaks';
import { applyOpeningOverlay, extractHighReachDeviationCards } from '../openingOverlay';
import { createInitialProgress } from '../openingTrainer';
import { buildWoodpeckerSet } from '../woodpecker';

function makeOverlayTestRep(): CompiledRepertoire {
  const rootFen = new Chess().fen();
  const c1 = new Chess(rootFen);
  c1.move('e4');
  const oppFen = c1.fen();
  const c2 = new Chess(oppFen);
  c2.move('e5');
  const p2Fen = c2.fen();

  return {
    schemaVersion: 2,
    id: 'rep-test-w',
    name: 'Test White',
    color: 'w',
    primaryBand: 'b4',
    deltaMaxWinPct: 0.5,
    budget: 50,
    root: normalizePositionFen(rootFen),
    playerNodes: 2,
    opponentNodes: 1,
    bands: { b4: { efd: 2, coverageCurve: {} } },
    nodes: {
      [normalizePositionFen(rootFen)]: {
        kind: 'player',
        fen: rootFen,
        ply: 0,
        reach: { b4: 1 },
        best: { uci: 'e2e4', cp: 25, winStm: 52, deltaWin: 0, pv: ['e2e4'] },
        alts: [],
        next: normalizePositionFen(oppFen),
      },
      [normalizePositionFen(oppFen)]: {
        kind: 'opponent',
        fen: oppFen,
        ply: 1,
        reach: { b4: 1 },
        probs: { b4: { e7e5: 0.8, h7h5: 0.05 } },
        children: { e7e5: normalizePositionFen(p2Fen) },
        cards: {
          h7h5: ['d2d4', 120, 1, 'd2d4 g8f6 b1c3'],
        },
      },
      [normalizePositionFen(p2Fen)]: {
        kind: 'player',
        fen: p2Fen,
        ply: 2,
        reach: { b4: 0.8 },
        best: { uci: 'g1f3', cp: 25, winStm: 52, deltaWin: 0, pv: ['g1f3'] },
        alts: [],
        next: null,
      },
    },
  };
}

describe('learnerModel & closed loops', () => {
  it('seeds 6 brain pillars, identifies weakest pillar, and suggests cognitive scaffolds', () => {
    const pillars = seedBrainPillars(1450);
    expect(pillars.boardVision.rating).toBe(1450);
    expect(pillars.openingMastery.rd).toBe(220);

    const modified = { ...pillars, impulseControl: { ...pillars.impulseControl, rating: 1210 } };
    expect(getWeakestPillar(modified)).toBe('impulseControl');

    const profile = {
      ...DEFAULT_SKILL_PROFILE,
      pillars: modified,
      failureHistogram: { ...DEFAULT_SKILL_PROFILE.failureHistogram, 'Hope Chess': 4 },
    };
    const impulseMoment: MomentRecord = {
      id: 'm-imp',
      gameId: 'g1',
      moveNumber: 8,
      fen: new Chess().fen(),
      lens: 'ROLE_REVERSAL',
      sideToPlay: 'w',
      userPlayedUci: 'e2e4',
      bestPvUci: ['d2d4'],
      winDropPct: 18,
      causalSummary: '',
      diagnosticPrompt: '',
      diagnosticTargetSquares: [],
      solved: false,
      attempts: 0,
      due: 0,
      depthLayer: 1,
      timePressureTag: 'IMPULSE',
      fingerprint: {
        motifs: ['fork'],
        plyDepth: 1,
        moveRoleSeq: [],
        activePieces: ['n'],
        geometryVectors: [],
        occupiedSquares: [],
      },
    };
    const scaffolds = getCognitiveScaffolds([], [impulseMoment, impulseMoment, impulseMoment], profile);
    expect(scaffolds.suggestThinkLock).toBe(true);
    expect(scaffolds.suggestCommitMode).toBe(true);
    expect(scaffolds.weakPillar).toBe('impulseControl');

    const seededFromProfile = ensureBrainPillars(DEFAULT_SKILL_PROFILE, [], []);
    expect(seededFromProfile.calculation.rating).toBe(1200);
  });

  it('merges custom patches via applyOpeningOverlay, builds 0ms card patches, and honors overrides in audit', () => {
    const rep = makeOverlayTestRep();
    const game: GameRecord = {
      id: 'g-dev',
      source: 'lichess',
      white: 'Hero',
      black: 'Villain',
      userColor: 'w',
      result: '1-0',
      playedAt: Date.now(),
      analyzed: true,
      structureHash: 'h',
      summary: 's',
      pgn: '1. e4 h5 2. d4',
    };

    const audit = auditGameAgainstRepertoire(game, rep);
    expect(audit?.exitReason).toBe('opponent_deviation');
    expect(audit?.compiledCard).toEqual(['d2d4', 120, 1, 'd2d4 g8f6 b1c3']);

    const patch = createPatchFromCompiledCard(audit!, audit!.compiledCard!);
    expect(patch).not.toBeNull();
    expect(patch!.source).toBe('compiled_card');
    expect(patch!.replyUci).toBe('d2d4');

    const customReps: CustomRepertoireRecord[] = [
      {
        id: `custom-${rep.id}`,
        repId: rep.id,
        color: 'w',
        name: 'Custom',
        patches: [patch!],
        updatedAt: Date.now(),
      },
    ];
    const overlay = applyOpeningOverlay(rep, customReps);
    expect(overlay.overlayNodeKeys.has(patch!.nodeKey)).toBe(true);

    // Once overlaid, the game no longer exits on 1...h5
    const afterAudit = auditGameAgainstRepertoire(game, overlay.rep);
    expect(afterAudit?.exitReason).toBe('completed');

    // Overriding player's root move e2e4 -> d2d4 prevents false user_deviation
    const d4Game: GameRecord = { ...game, id: 'g-d4', pgn: '1. d4 d5' };
    const overrideProg: RepertoireProgressRecord = {
      ...createInitialProgress(rep.id, rep.root),
      overrideMoveUci: 'd2d4',
    };
    const progMap = new Map([[overrideProg.id, overrideProg]]);
    const overrideAudit = auditGameAgainstRepertoire(d4Game, rep, progMap);
    expect(overrideAudit?.exitReason).not.toBe('user_deviation');

    // High-reach deviation cards extract 1...h5 (delta 12%)
    const devCards = extractHighReachDeviationCards(rep, 'b4', new Map(), 5);
    expect(devCards).toHaveLength(1);
    expect(devCards[0].opponentMoveUci).toBe('h7h5');
  });

  it('excludes STEELMAN_DUEL from Woodpecker sets and preserves precomputed lines', () => {
    const startFen = new Chess().fen();
    const steelman: MomentRecord = {
      id: 'm-steel',
      gameId: 'g1',
      moveNumber: 12,
      fen: startFen,
      lens: 'STEELMAN_DUEL',
      sideToPlay: 'w',
      userPlayedUci: 'e2e4',
      bestPvUci: ['e2e4', 'e7e5'],
      winDropPct: 10,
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
    const tactic: MomentRecord = {
      ...steelman,
      id: 'm-tac',
      lens: 'MISSED_PUNISHMENT',
      analysisDepth: 18,
      precomputedLines: [
        { uci: 'e2e4', pv: ['e2e4', 'e7e5'], scoreCp: 120, mate: null, winProbStm: 65, depth: 18 },
      ],
    };

    const wp = buildWoodpeckerSet({
      moments: [steelman, tactic],
      libraryPool: [],
      targetRating: 1400,
      size: 5,
    });
    expect(wp.items).toHaveLength(1);
    expect(wp.items[0].id).toBe('wp-m-m-tac');
    expect(wp.items[0].analysisDepth).toBe(18);
    expect(wp.items[0].precomputedLines).toHaveLength(1);
  });

  it('keeps every CORE_ENDGAMES position legal, non-check, non-terminal, and aligned to userColor', () => {
    for (const eg of CORE_ENDGAMES) {
      const c = new Chess(eg.fen);
      expect(c.isGameOver(), eg.id).toBe(false);
      expect(c.inCheck(), eg.id).toBe(false);
      expect(c.turn(), eg.id).toBe(eg.userColor);
    }
  });
});
