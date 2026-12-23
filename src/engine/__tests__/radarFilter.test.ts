import { describe, expect, it } from 'vitest';
import type { CorpusItem, TacticalFingerprint } from '../../types';
import { evaluateSpotLoosePosition, selectSpotLooseCandidate } from '../radarFilter';

const EMPTY_FP: TacticalFingerprint = {
  motifs: ['fork'],
  plyDepth: 3,
  moveRoleSeq: [],
  activePieces: [],
  geometryVectors: [],
  occupiedSquares: [],
};

function makeItem(id: string, fen: string): CorpusItem {
  return {
    id,
    fen,
    pvUci: ['e2e4', 'e7e5'],
    rating: 1400,
    motifs: ['fork'],
    title: id,
    fingerprint: EMPTY_FP,
    source: 'core',
  };
}

// Early opening where only the 4 unattacked corner rooks (a1, h1, a8, h8) are undefended
const CORNER_ROOKS_OPENING = 'r1bqkbnr/pppp1ppp/2n5/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 2 3';

// Sparse endgame with only 2 major/minor pieces (rooks)
const SPARSE_ENDGAME = '8/5pk1/6p1/3R4/8/4r3/5PPP/6K1 w - - 0 40';

// Rich middlegame from puzzle pool: 8 major/minor pieces, loose Bd6 (attacked), Qh5, Qd3
const CASTLED_ACTIVE_MIDDLEGAME = '5rk1/p5p1/3bRr1p/1Pp4q/3p4/1P1Q1N2/P4PPP/4R1K1 b - - 0 22';

// Position from puzzle pool where White corner rook on a1 is genuinely attacked (by Bf6)
const ATTACKED_CORNER_ROOK = 'q5k1/Pr1Q1pp1/5bb1/3p4/8/3pB2P/5PP1/R5K1 w - - 2 32';

describe('radarFilter (Spot Loose)', () => {
  it('rejects opening positions where only unattacked home-corner rooks are undefended', () => {
    const ev = evaluateSpotLoosePosition(CORNER_ROOKS_OPENING);
    expect(ev.hasUnattackedHomeCornerRook).toBe(true);
    expect(ev.hasNonCornerTarget).toBe(false);
    expect(ev.tier).toBe(0);
  });

  it('demotes sparse endgames below Tier 1/2', () => {
    const ev = evaluateSpotLoosePosition(SPARSE_ENDGAME);
    expect(ev.majorMinorCount).toBeLessThan(5);
    expect(ev.tier).toBe(3);
  });

  it('accepts castled active middlegames with loose pieces as Tier 1 and prefers them over openings', () => {
    const mid = evaluateSpotLoosePosition(CASTLED_ACTIVE_MIDDLEGAME);
    expect(mid.hasUnattackedHomeCornerRook).toBe(false);
    expect(mid.majorMinorCount).toBe(8);
    expect(mid.activeTargetCount).toBe(3);
    expect(mid.targets).toEqual(expect.arrayContaining(['d6', 'h5', 'd3']));
    expect(mid.tier).toBe(1);

    const openItem = makeItem('open', CORNER_ROOKS_OPENING);
    const richItem = makeItem('rich', CASTLED_ACTIVE_MIDDLEGAME);
    const picked = selectSpotLooseCandidate({
      activePool: [openItem, richItem],
      libraryPool: [openItem, richItem],
      seenIds: new Set(),
      random: () => 0.1,
    });
    expect(picked?.item.id).toBe('rich');
  });

  it('falls back to library Tier 1 when userPool only has corner-rook openings', () => {
    const openItem = makeItem('open', CORNER_ROOKS_OPENING);
    const richItem = makeItem('rich', CASTLED_ACTIVE_MIDDLEGAME);
    const picked = selectSpotLooseCandidate({
      activePool: [openItem],
      libraryPool: [richItem],
      seenIds: new Set(),
      random: () => 0.1,
    });
    expect(picked?.item.id).toBe('rich');
  });

  it('does NOT penalize a corner rook when it is genuinely attacked', () => {
    const ev = evaluateSpotLoosePosition(ATTACKED_CORNER_ROOK);
    expect(ev.targets).toContain('a1');
    expect(ev.hasUnattackedHomeCornerRook).toBe(false);
    expect(ev.attackedTargetCount).toBeGreaterThanOrEqual(1);
    expect(ev.tier).toBe(1);
  });
});
