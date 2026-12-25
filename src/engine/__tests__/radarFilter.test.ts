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

// Same rich middlegame as CASTLED_ACTIVE_MIDDLEGAME plus an unattacked home-corner rook on a8
const UNCASTLED_ROOK_PLUS_LOOSE_PIECE = 'r4rk1/p5p1/3bRr1p/1Pp4q/3p4/1P1Q1N2/P4PPP/4R1K1 b - - 0 22';

// Position where White corner rook on a1 is genuinely attacked (by Bf6)
const ATTACKED_CORNER_ROOK = 'q5k1/Pr1Q1pp1/5bb1/3p4/8/3pB2P/5PP1/R5K1 w - - 2 32';

describe('radarFilter (Spot Loose)', () => {
  it('strips unattacked home-corner rooks from targets so pure corner-rook openings score tier 0', () => {
    const ev = evaluateSpotLoosePosition(CORNER_ROOKS_OPENING);
    expect(ev.hasUnattackedHomeCornerRook).toBe(true);
    expect(ev.targets).toEqual([]);
    expect(ev.tier).toBe(0);
  });

  it('rescues real middlegames that still have an unattacked home-corner rook by stripping only the rook', () => {
    const ev = evaluateSpotLoosePosition(UNCASTLED_ROOK_PLUS_LOOSE_PIECE);
    expect(ev.targets).not.toContain('a1');
    expect(ev.targets).not.toContain('a8');
    expect(ev.tier).toBeGreaterThanOrEqual(1);
    expect(ev.tier).toBeLessThanOrEqual(2);
    expect(ev.targets.length).toBeGreaterThanOrEqual(1);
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

  it('falls back to library when strictActiveOnly is false, and returns null when strictActiveOnly is true', () => {
    const openItem = makeItem('open', CORNER_ROOKS_OPENING);
    const richItem = makeItem('rich', CASTLED_ACTIVE_MIDDLEGAME);

    const fallback = selectSpotLooseCandidate({
      activePool: [openItem],
      libraryPool: [richItem],
      seenIds: new Set(),
      strictActiveOnly: false,
      random: () => 0.1,
    });
    expect(fallback?.item.id).toBe('rich');

    const strict = selectSpotLooseCandidate({
      activePool: [openItem],
      libraryPool: [richItem],
      seenIds: new Set(),
      strictActiveOnly: true,
      random: () => 0.1,
    });
    expect(strict).toBeNull();
  });

  it('does NOT strip or penalize a corner rook when it is genuinely attacked', () => {
    const ev = evaluateSpotLoosePosition(ATTACKED_CORNER_ROOK);
    expect(ev.targets).toContain('a1');
    expect(ev.hasUnattackedHomeCornerRook).toBe(false);
    expect(ev.attackedTargetCount).toBeGreaterThanOrEqual(1);
    expect(ev.tier).toBe(1);
  });
});
