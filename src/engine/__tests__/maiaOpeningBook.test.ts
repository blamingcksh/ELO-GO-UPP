import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { lookupMaiaOpeningBook, sampleOpeningBookMove } from '../maiaOpeningBook';

function fenAfter(moves: string[]): string {
  const c = new Chess();
  for (const m of moves) {
    if (!c.move(m)) {
      throw new Error(`Invalid test move ${m}`);
    }
  }
  return c.fen();
}

describe('maiaOpeningBook', () => {
  it('compiles all lines cleanly and returns realistic starting moves', () => {
    const startFen = new Chess().fen();
    const moves = lookupMaiaOpeningBook(startFen, 1500);
    expect(moves).not.toBeNull();
    expect(moves!.length).toBeGreaterThanOrEqual(4);

    const sum = moves!.reduce((acc, m) => acc + m.prob, 0);
    expect(sum).toBeCloseTo(1, 5);

    expect(moves![0].uci).toBe('e2e4');
    expect(moves![1].uci).toBe('d2d4');
    const nf3Idx = moves!.findIndex((m) => m.uci === 'g1f3');
    expect(nf3Idx).toBeGreaterThan(0);
  });

  it('replies naturally after 1.e4 without Nf6 in the top 3', () => {
    const moves = lookupMaiaOpeningBook(fenAfter(['e4']), 1500);
    expect(moves).not.toBeNull();

    const top3 = moves!.slice(0, 3).map((m) => m.uci);
    expect(top3).toContain('e7e5');
    expect(top3).toContain('c7c5');
    expect(top3).not.toContain('g8f6');
  });

  it('replies after 1.e4 e5 2.Nf3 with development instead of retreating a knight', () => {
    const moves = lookupMaiaOpeningBook(fenAfter(['e4', 'e5', 'Nf3']), 1500);
    expect(moves).not.toBeNull();

    const top3 = moves!.slice(0, 3).map((m) => m.uci);
    expect(top3[0]).toBe('b8c6');
    expect(top3).toContain('g8f6');
    expect(top3).toContain('d7d6');
    expect(moves!.some((m) => m.uci === 'g8e7')).toBe(false);
  });

  it('matches transpositions across different move orders', () => {
    const a = lookupMaiaOpeningBook(fenAfter(['d4', 'Nf6', 'Nf3', 'd5']), 1500);
    const b = lookupMaiaOpeningBook(fenAfter(['Nf3', 'd5', 'd4', 'Nf6']), 1500);
    expect(a).not.toBeNull();
    expect(b).toEqual(a);
  });

  it('scales probabilities toward advanced lines at higher Elo', () => {
    const fen = fenAfter(['e4']);
    const low = lookupMaiaOpeningBook(fen, 1100)!;
    const high = lookupMaiaOpeningBook(fen, 1900)!;

    const ratio = (moves: typeof low) => {
      const c5 = moves.find((m) => m.uci === 'c7c5')?.prob ?? 0;
      const e5 = moves.find((m) => m.uci === 'e7e5')?.prob ?? 1;
      return c5 / e5;
    };

    expect(ratio(high)).toBeGreaterThan(ratio(low));
  });

  it('samples deterministically at temperature 0 and returns valid moves otherwise', () => {
    const moves = lookupMaiaOpeningBook(fenAfter(['e4']), 1500)!;
    expect(sampleOpeningBookMove(moves, { temperature: 0 })).toBe(moves[0].uci);

    const valid = new Set(moves.map((m) => m.uci));
    const sampled = sampleOpeningBookMove(moves, { temperature: 0.85, topK: 6, rng: () => 0.42 });
    expect(sampled).not.toBeNull();
    expect(valid.has(sampled!)).toBe(true);
    expect(sampleOpeningBookMove([])).toBeNull();
  });

  it('returns null for deep middlegame positions so Maia-2 ONNX takes over', () => {
    const middlegameFen = 'r1b2rk1/2q1bppp/p2p1n2/np2p3/3PP3/5N1P/PPBN1PP1/R1BQR1K1 w - - 0 13';
    expect(lookupMaiaOpeningBook(middlegameFen, 1500)).toBeNull();
  });
});
