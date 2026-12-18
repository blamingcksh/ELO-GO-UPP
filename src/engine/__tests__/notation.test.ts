import { Chess } from 'chess.js';
import { afterEach, describe, expect, it } from 'vitest';
import { BAIT_DRILLS } from '../../data/tacticsCorpus';
import type { Motif } from '../../types';
import {
  formatDrillTitle,
  formatMotifLabel,
  formatMove,
  formatOpeningLeakLine,
  formatPostMoveUci,
  formatPvLine,
  formatUciMove,
  localizeChessText,
  notation,
  PIECE_ICONS,
} from '../notation';

describe('notation engine', () => {
  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  afterEach(() => {
    notation.setStyle('visual');
  });

  it('formats standard moves, captures, checks, checkmates, promotions, and castling in visual and san modes', () => {
    const chess = new Chess(START_FEN);
    const knightMv = chess.move('Nf3');
    expect(formatMove(knightMv, { style: 'visual' })).toBe(`${PIECE_ICONS.n} g1 → f3`);
    expect(formatMove(knightMv, { style: 'san' })).toBe('Nf3');

    // Scholar's Mate final move (Queen captures f7# checkmate)
    const mateFen = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
    const mateChess = new Chess(mateFen);
    const mateMv = mateChess.move('Qxf7#');
    expect(
      formatMove(mateMv, {
        style: 'visual',
        inCheck: mateChess.inCheck(),
        isCheckmate: mateChess.isCheckmate(),
      })
    ).toBe(`${PIECE_ICONS.q} h5 × f7 Mate`);
    expect(formatMove(mateMv, { style: 'san' })).toBe('Qxf7#');

    // Capture with Check (without extra captured piece icon)
    const checkFen = '4k3/5p2/8/8/8/8/8/4KR2 w - - 0 1';
    const checkChess = new Chess(checkFen);
    const checkMv = checkChess.move('Rxf7');
    expect(
      formatMove(checkMv, {
        style: 'visual',
        inCheck: checkChess.inCheck(),
        isCheckmate: checkChess.isCheckmate(),
      })
    ).toBe(`${PIECE_ICONS.r} f1 × f7`);

    // Check move
    const giveCheckFen = '4k3/8/8/8/8/8/8/3K3R w - - 0 1';
    expect(formatUciMove(giveCheckFen, 'h1e1', 'visual')).toBe(`${PIECE_ICONS.r} h1 → e1 Check`);

    // Pawn promotion
    const promoFen = '8/4P3/8/8/8/8/k7/4K3 w - - 0 1';
    expect(formatUciMove(promoFen, 'e7e8q', 'visual')).toBe(`${PIECE_ICONS.p} e7 → e8 =${PIECE_ICONS.q}`);

    // Kingside & queenside castling
    const castleFen = 'r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1';
    expect(formatUciMove(castleFen, 'e1g1', 'visual')).toBe(`${PIECE_ICONS.k} Castle Short`);
    expect(formatUciMove(castleFen, 'e1c1', 'visual')).toBe(`${PIECE_ICONS.k} Castle Long`);
    expect(formatUciMove(castleFen, 'e1g1', 'san')).toBe('O-O');

    // En passant capture
    const epFen = '4k3/8/8/3pP3/8/8/8/4K3 w - d6 0 1';
    expect(formatUciMove(epFen, 'e5d6', 'visual')).toBe(`${PIECE_ICONS.p} e5 × d6`);
  });

  it('formats post-move UCI (ROLE_REVERSAL / STEELMAN_DUEL) and PV lines', () => {
    const afterBg4 = new Chess('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 1 2');
    // Suppose White played e2e4 earlier:
    expect(formatPostMoveUci(afterBg4.fen(), 'e2e4', 'e4', 'visual')).toBe(`${PIECE_ICONS.p} e2 → e4`);
    expect(formatPostMoveUci(afterBg4.fen(), 'e2e4', 'e4', 'san')).toBe('e4');

    const pv = ['e2e4', 'e7e5', 'g1f3'];
    expect(formatPvLine(START_FEN, pv, 'visual')).toBe(
      `${PIECE_ICONS.p} e2 → e4 · ${PIECE_ICONS.p} e7 → e5 · ${PIECE_ICONS.n} g1 → f3`
    );
    expect(formatPvLine(START_FEN, pv, 'san')).toBe('e4 e5 Nf3');
  });

  it('compacts long Opening Leak lines in visual mode while keeping the leak move intact', () => {
    const longMoves = ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'f8c5'];
    const sim = new Chess(START_FEN);
    for (const u of longMoves) sim.move({ from: u.slice(0, 2), to: u.slice(2, 4) });

    const out = formatOpeningLeakLine(
      {
        movesUci: longMoves,
        lineSan: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5',
        fen: sim.fen(),
        moveNumber: 4,
        topPlayedMove: { uci: 'b1c3', san: 'Nc3' },
      },
      'visual'
    );
    expect(out.prefixText).toContain('Move 4 · …');
    expect(out.prefixText).toContain(`${PIECE_ICONS.b} f8 → c5`);
    expect(out.playedMoveText).toBe(`${PIECE_ICONS.n} b1 → c3`);

    const sanOut = formatOpeningLeakLine(
      {
        movesUci: longMoves,
        lineSan: '1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5',
        fen: sim.fen(),
        moveNumber: 4,
        topPlayedMove: { uci: 'b1c3', san: 'Nc3' },
      },
      'san'
    );
    expect(sanOut.prefixText).toBe('1. e4 e5 2. Nf3 Nc6 3. Bc4 Bc5 ');
    expect(sanOut.playedMoveText).toBe('Nc3');
  });

  it('localizes BaitDrill titles and explanations cleanly across all 36 BAIT_DRILLS', () => {
    const bait06 = BAIT_DRILLS.find((b) => b.id === 'bait-06')!;
    const localized06 = localizeChessText(bait06.title, bait06.fen, bait06.refutationPvUci, 'visual');
    expect(localized06).toContain(`${PIECE_ICONS.n} d4 → e2 Check`);
    expect(localized06).not.toContain('undefined');

    const bait07 = BAIT_DRILLS.find((b) => b.id === 'bait-07')!;
    const localized07 = localizeChessText(
      bait07.explanation,
      bait07.fen,
      [bait07.temptingUci, ...bait07.refutationPvUci],
      'visual'
    );
    expect(localized07).toContain(`${PIECE_ICONS.n} c6 × e5`);
    expect(localized07).toContain(`${PIECE_ICONS.n} e5 × c4`);
    expect(localized07).not.toContain('1...');
    expect(localized07).not.toContain('2...');

    for (const bait of BAIT_DRILLS) {
      const pv = bait.isSound
        ? bait.refutationPvUci.length > 0
          ? bait.refutationPvUci
          : [bait.temptingUci]
        : [bait.temptingUci, ...bait.refutationPvUci];
      const titleOut = localizeChessText(bait.title, bait.fen, pv, 'visual');
      const expOut = localizeChessText(bait.explanation, bait.fen, pv, 'visual');
      expect(titleOut.length).toBeGreaterThan(0);
      expect(expOut.length).toBeGreaterThan(0);
      expect(titleOut).not.toMatch(/undefined|NaN/);
      expect(expOut).not.toMatch(/undefined|NaN/);
    }
  });

  it('maps all 13 motifs and drill titles to plain English without underscores', () => {
    const allMotifs: Motif[] = [
      'fork',
      'pin',
      'skewer',
      'discovered_attack',
      'deflection',
      'overloaded_defender',
      'back_rank',
      'hanging_capture',
      'quiet_attack_setup',
      'zwischenzug',
      'king_hunt',
      'tempo_sacrifice',
      'endgame_technique',
    ];
    for (const m of allMotifs) {
      const label = formatMotifLabel(m);
      expect(label.length).toBeGreaterThan(2);
      expect(label).not.toContain('_');
    }
    expect(formatMotifLabel('zwischenzug')).toBe('In-between move');
    expect(formatMotifLabel('overloaded_defender')).toBe('Busy defender');
    expect(formatDrillTitle('ROLE REVERSAL (Move 14)')).toBe('Punish Yourself (Move 14)');
    expect(formatDrillTitle('Endgame Conversion')).toBe('Endgame Finish');
  });

  it('manages notation style store defaults, toggling, and subscriptions', () => {
    expect(notation.getStyle()).toBe('visual');
    const seen: string[] = [];
    const unsub = notation.onStyleChange((s) => seen.push(s));
    notation.toggleStyle();
    expect(notation.getStyle()).toBe('san');
    notation.toggleStyle();
    expect(notation.getStyle()).toBe('visual');
    unsub();
    expect(seen).toEqual(['visual', 'san', 'visual']);
  });
});
