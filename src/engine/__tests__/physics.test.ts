import { describe, expect, it } from 'vitest';
import {
  analyzeCausalDiff,
  classifyMotifs,
  classifyStructureLabel,
  computeBoardPhysics,
  pvUciToSan,
  uciToSan,
  withFlippedTurn,
} from '../physics';

describe('physics: computeBoardPhysics', () => {
  it('detects undefended hanging pieces and lower-value attacker threats', () => {
    // Black knight on d5 is under-defended (defended only by Qd8, attacked by Bc4 and Qd1)
    const fen = 'r2q1rk1/ppp2ppp/2n5/3np3/2B5/2P2N2/PP3PPP/R1BQ1RK1 w - - 0 10';
    const phys = computeBoardPhysics(fen, 'w');
    expect(phys.enemyHangingSquares).toContain('d5');
    expect(phys.hangingSquares).not.toContain('c4');
  });

  it('excludes King-defended pieces from strictly undefendedSquares', () => {
    // Black pawn on h7 is attacked by Bd3 & Ng5, but defended by Kg8 -> NOT strictly undefended;
    // White Ng5 has 0 defenders -> IS strictly undefended!
    const fen = 'r1b2rk1/pp2qppp/2n1p3/3pP1N1/3P4/2PB4/PP3PPP/R2Q1RK1 w - - 0 13';
    const phys = computeBoardPhysics(fen, 'w');
    expect(phys.enemyUndefendedSquares).not.toContain('h7');
    expect(phys.undefendedSquares).toContain('g5');
  });

  it('detects an overloaded defender uniquely guarding two attacked pieces', () => {
    // Ra5 attacks a8 and Rc1 attacks c7; Black Queen on c8 is the SOLE defender of BOTH a8 and c7
    const fen = 'r1q3k1/2b2ppp/8/R7/8/8/5PPP/2R3K1 w - - 0 30';
    const phys = computeBoardPhysics(fen, 'w');
    expect(phys.overloadedSquares).toContain('c8');
  });

  it('measures open king files and king ring pressure around exposed enemy king', () => {
    // Black king on g8 with open g- and h-files; White Q on h6 and R on g3 both attack the king ring
    const fen = '5rk1/5p2/7Q/8/8/6R1/5P1P/7K w - - 0 30';
    const phys = computeBoardPhysics(fen, 'w');
    expect(phys.openKingFiles).toBe(2);
    expect(phys.enemyKingAttackers).toBeGreaterThanOrEqual(2);
  });
});

describe('physics: classifyMotifs', () => {
  it('tags knight fork attacking king and rook simultaneously', () => {
    // White knight on d5 jumps to c7+ forking Black king on e8 and rook on a8
    const fen = 'r3k3/ppp2ppp/8/3N4/8/8/PPP2PPP/4K3 w - - 0 20';
    const motifs = classifyMotifs(fen, ['d5c7', 'e8d8', 'c7a8']);
    expect(motifs).toContain('fork');
  });

  it('tags back-rank checkmate and endgame technique on sparse boards', () => {
    const fen = '6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 30';
    const motifs = classifyMotifs(fen, ['e1e8']);
    expect(motifs).toContain('back_rank');
    expect(motifs).toContain('endgame_technique');
  });

  it('tags hanging_capture when capturing an undefended enemy piece', () => {
    const fen = 'r2q1rk1/ppp2ppp/2n5/3np3/2B5/2P2N2/PP3PPP/R1BQ1RK1 w - - 0 10';
    const motifs = classifyMotifs(fen, ['c4d5']);
    expect(motifs).toContain('hanging_capture');
  });

  it('does NOT falsely tag pin when a bishop moves off the enemy king diagonal', () => {
    // Enemy king on g8, White bishop moves from c1 to e3 (dx=2, dy=5 -> NOT on g8 diagonal!)
    const fen = 'r1bq1rk1/pppp1ppp/2n2n2/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQ - 4 4';
    const motifs = classifyMotifs(fen, ['c1e3']);
    expect(motifs).not.toContain('pin');
  });

  it('tags pin when a bishop aligns diagonally with the enemy king', () => {
    const fen = 'r1bqk2r/pppn1ppp/4pn2/8/3P4/5N2/PPP2PPP/RNBQKB1R w KQkq - 0 6';
    const motifs = classifyMotifs(fen, ['f1b5']);
    expect(motifs).toContain('pin');
  });

  it('does NOT falsely tag pin with 2 blockers or empty ray, and accurately detects true skewers', () => {
    // Two blockers (e4 + e5 pawns in front of Ke8 -> 2 blockers, NOT pin!)
    const twoBlockersFen = '4k3/8/8/4p3/4p3/8/8/R5K1 w - - 0 30';
    expect(classifyMotifs(twoBlockersFen, ['a1e1'])).not.toContain('pin');

    // Empty ray check (Ra1->e1 directly checking Ke8 with nothing behind) -> NOT pin and NOT skewer
    const plainCheckFen = '4k3/8/8/8/8/8/8/R5K1 w - - 0 30';
    const plainCheckMotifs = classifyMotifs(plainCheckFen, ['a1e1', 'e8d7']);
    expect(plainCheckMotifs).not.toContain('pin');
    expect(plainCheckMotifs).not.toContain('skewer');

    // True skewer: White rook moves a1->e1 checking Ke7 with Black Queen behind on e8
    const skewerFen = '4q3/4k3/8/8/8/8/8/R5K1 w - - 0 30';
    const skewerMotifs = classifyMotifs(skewerFen, ['a1e1', 'e7d7', 'e1e8']);
    expect(skewerMotifs).toContain('skewer');
  });
});

describe('physics: analyzeCausalDiff & helpers', () => {
  it('produces targeted causal hints and flags newly hanging pieces after a blunder', () => {
    // White moves Qe2->e4? Let's test a forced back-rank mate vs a passive blunder leaving rook hanging
    const fen = '6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 30';
    const analysis = analyzeCausalDiff(fen, 'e1e5', ['e1e8']);
    expect(analysis.causalBreakdown.some((line) => line.includes('Forced checkmate'))).toBe(true);
    expect(analysis.hint1.toLowerCase()).toContain('back row');
    expect(analysis.hint2).toContain('e8');
  });

  it('flips turn and strips en passant with withFlippedTurn, returning null when in check', () => {
    const normal = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3 0 1';
    const flipped = withFlippedTurn(normal);
    expect(flipped).not.toBeNull();
    expect(flipped!.split(' ')[1]).toBe('w');
    expect(flipped!.split(' ')[3]).toBe('-');

    // White king on e1 is in check from Black rook on e8
    const inCheckFen = '4r1k1/5ppp/8/8/8/8/5PPP/4K3 w - - 0 30';
    expect(withFlippedTurn(inCheckFen)).toBeNull();
  });

  it('converts UCI lines to SAN and classifies pawn structures', () => {
    const start = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
    expect(uciToSan(start, 'e2e4')).toBe('e4');
    expect(pvUciToSan(start, ['e2e4', 'c7c5', 'g1f3'])).toBe('e4 c5 Nf3');
    expect(
      classifyStructureLabel('rnbqkbnr/pp1ppppp/8/2p5/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2')
    ).toContain('e4-c5');
  });
});
