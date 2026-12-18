import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { CORE_CORPUS } from '../../data/tacticsCorpus';
import type { Color } from '../../types';
import { applyUciMove } from '../physics';
import { buildVizPrompt, type VizPromptKind } from '../vizPrompts';

describe('vizPrompts — non-giveaway geometry visualization questions', () => {
  it('generates valid non-giveaway prompts across all 52 CORE_CORPUS seeds with variety', () => {
    const seenKinds = new Set<VizPromptKind>();

    CORE_CORPUS.forEach((item, idx) => {
      const sim = new Chess(item.fen);
      const orientation = sim.turn() as Color;
      const pvUsed: string[] = [];

      for (const uci of item.pvUci.slice(0, 4)) {
        const mv = applyUciMove(sim, uci);
        if (!mv) break;
        pvUsed.push(uci);
      }

      const res = buildVizPrompt({
        startFen: item.fen,
        finalFen: sim.fen(),
        orientation,
        pvUci: pvUsed,
        roundIdx: idx,
      });

      seenKinds.add(res.kind);
      expect(res.targetSquares.length).toBeGreaterThanOrEqual(1);
      for (const sq of res.targetSquares) {
        expect(sq).toMatch(/^[a-h][1-8]$/);
      }
      expect(res.prompt).not.toMatch(/end up|land on with the final move|Where is their King/i);
      expect(res.revealNote.length).toBeGreaterThan(0);
    });

    expect(seenKinds.size).toBeGreaterThanOrEqual(3);
  });

  it('produces CHECK_ESCAPE when finalFen is in check with legal escapes', () => {
    // Black King on h8 checked by Rook on h1? Better: Black King e8 in check from Queen on e2, 1-2 escapes
    const startFen = '4k3/8/8/8/8/8/8/4Q2K w - - 0 1';
    const finalFen = '4k3/8/8/8/8/8/4Q3/7K b - - 1 1';
    // Black King in check on e8: legal squares d8, f8, d7, f7 (4 squares)
    const res = buildVizPrompt({
      startFen,
      finalFen,
      orientation: 'w',
      pvUci: ['e1e2'],
      roundIdx: 0,
    });
    expect(res.kind).toBe('CHECK_ESCAPE');
    expect(res.targetSquares.sort()).toEqual(['d7', 'd8', 'f7', 'f8']);
    expect(res.proofShapes.length).toBe(4);
  });

  it('produces varied geometry prompts and avoids single-square last-move giveaways', () => {
    // 1. Ruy Lopez (1. e4 e5 2. Nf3 Nc6 3. Bb5): Bb5 lands on b5 (single undefended piece), so b5 giveaway is skipped
    const ruyStart = new Chess().fen();
    const ruySim = new Chess(ruyStart);
    const ruySeq = ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5'];
    for (const u of ruySeq) applyUciMove(ruySim, u);
    const ruyQ = buildVizPrompt({
      startFen: ruyStart,
      finalFen: ruySim.fen(),
      orientation: 'w',
      pvUci: ruySeq,
      roundIdx: 0,
    });
    expect(ruyQ.targetSquares.length).toBeGreaterThanOrEqual(1);
    if (ruyQ.targetSquares.length === 1) {
      expect(ruyQ.targetSquares[0]).not.toBe('b5');
    }

    // 2. Active Italian / tactical position after 1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Ng5
    // Produces multiple prompt kinds (NEXT_CHECK_SQUARE, NEXT_CAPTURE_TARGET, DEFENDER_OF_PIECE, ATTACKER_OF_PIECE, etc.)
    const richSim = new Chess(ruyStart);
    const richSeq = ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'g8f6', 'f3g5'];
    for (const u of richSeq) applyUciMove(richSim, u);
    const richFinal = richSim.fen();

    const kinds = new Set<VizPromptKind>();
    for (let r = 0; r < 8; r++) {
      const q = buildVizPrompt({
        startFen: ruyStart,
        finalFen: richFinal,
        orientation: 'w',
        pvUci: richSeq,
        roundIdx: r,
      });
      kinds.add(q.kind);
      expect(q.targetSquares.length).toBeGreaterThanOrEqual(1);
      if (q.targetSquares.length === 1) {
        expect(q.targetSquares[0]).not.toBe('g5');
      }
    }
    expect(kinds.size).toBeGreaterThanOrEqual(3);
  });
});
