import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { Rating } from 'ts-fsrs';
import {
  computeVisualOverlap,
  extractFingerprint,
  findIsomorphicSibling,
  flipColors,
  mirrorFiles,
} from '../isomorphism';
import {
  buildGoCommand,
  cpToWinProb,
  parseInfoLine,
  scoreCpForColor,
  winProbForColor,
} from '../stockfish';
import { CORE_CORPUS } from '../../data/tacticsCorpus';
import { RAW_CORPUS_SEEDS } from '../../data/corpusSeeds';
import { computeStrictGrade, formatNextDue } from '../fsrsManager';
import type { CorpusItem } from '../../types';

describe('isomorphism: flipColors', () => {
  it('flips piece colors, side to move, ranks, castling rights, and PV legally', () => {
    const fen = 'r1bqkbnr/pppp1ppp/2n5/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 2 4';
    const pv = ['f3g5', 'd7d5', 'e4d5'];
    const flipped = flipColors(fen, pv);

    expect(flipped).not.toBeNull();
    expect(flipped!.fen.split(' ')[1]).toBe('b');
    expect(flipped!.fen.split(' ')[2]).toBe('KQkq');
    expect(flipped!.pvUci).toEqual(['f6g4', 'd2d4', 'e5d4']);

    // Every flipped move must be legal on the flipped board
    const chess = new Chess(flipped!.fen);
    for (const uci of flipped!.pvUci) {
      const mv = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4) });
      expect(mv).not.toBeNull();
    }
  });

  it('swaps asymmetric castling rights (K -> k, q -> Q) and en passant rank (3 <-> 6)', () => {
    // White to move with Kingside castling only, Black just pushed e7-e5 (ep e6)
    const fen = 'r3k2r/pppp1ppp/8/3Pp3/8/8/PPP2PPP/4K2R w Kq e6 0 1';
    const flipped = flipColors(fen, ['d5e6']);

    expect(flipped).not.toBeNull();
    const parts = flipped!.fen.split(' ');
    expect(parts[1]).toBe('b');
    // K -> k, q -> Q => sorted KQkq order => Qk
    expect(parts[2]).toBe('Qk');
    expect(parts[3]).toBe('e3');
    expect(flipped!.pvUci).toEqual(['d4e3']);
  });

  it('preserves promotion piece letter across rank flip', () => {
    const fen = '8/4P3/8/8/8/5k2/8/4K3 w - - 0 50';
    const flipped = flipColors(fen, ['e7e8q']);

    expect(flipped).not.toBeNull();
    expect(flipped!.pvUci).toEqual(['e2e1q']);
  });
});

describe('isomorphism: mirrorFiles', () => {
  it('mirrors a-h files, en passant square, and PV legally when castling is absent', () => {
    // White pawn on b5 captures en passant on c6; mirrored => g5 captures on f6
    const fen = '4k3/8/8/1Pp5/8/8/8/4K3 w - c6 0 40';
    const mirrored = mirrorFiles(fen, ['b5c6']);

    expect(mirrored).not.toBeNull();
    const parts = mirrored!.fen.split(' ');
    expect(parts[1]).toBe('w');
    expect(parts[2]).toBe('-');
    expect(parts[3]).toBe('f6');
    expect(mirrored!.pvUci).toEqual(['g5f6']);

    const chess = new Chess(mirrored!.fen);
    expect(chess.move({ from: 'g5', to: 'f6' })).not.toBeNull();
  });

  it('refuses to mirror positions with castling rights to preserve chess legality', () => {
    const fen = 'r3k2r/pppppppp/8/8/8/8/PPPPPPPP/R3K2R w KQkq - 0 1';
    expect(mirrorFiles(fen, ['e1g1'])).toBeNull();
  });

  it('double mirror is an exact identity on FEN and PV', () => {
    const fen = '6k1/5ppp/8/3N4/8/8/5PPP/6K1 w - - 0 30';
    const pv = ['d5e7', 'g8h8'];
    const once = mirrorFiles(fen, pv);
    expect(once).not.toBeNull();
    const twice = mirrorFiles(once!.fen, once!.pvUci);
    expect(twice).toEqual({ fen, pvUci: pv });
  });
});

describe('isomorphism: visual overlap & sibling matcher', () => {
  it('reports 1.0 visual overlap for identical FENs and low overlap for distinct boards', () => {
    const fenA = '6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 30';
    const fenB = 'r1bqkb1r/pppp1ppp/2n2n2/4p3/2B1P3/5N2/PPPP1PPP/RNBQK2R w KQkq - 4 4';
    expect(computeVisualOverlap(fenA, fenA)).toBeCloseTo(1, 5);
    expect(computeVisualOverlap(fenA, fenB)).toBeLessThan(0.45);
  });

  it('picks structurally matching sibling while honoring excludeIds', () => {
    const sourceFen = '6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 30';
    const sourcePv = ['e1e8'];
    const targetFp = extractFingerprint(sourceFen, sourcePv, ['back_rank']);

    const item1: CorpusItem = {
      id: 'c-same-motif',
      fen: '2r3k1/5ppp/8/8/8/8/2R2PPP/2R3K1 w - - 0 30',
      pvUci: ['c2c8', 'c8c8', 'c1c8'],
      rating: 1100,
      motifs: ['back_rank'],
      title: 'Back Rank',
      fingerprint: extractFingerprint(
        '2r3k1/5ppp/8/8/8/8/2R2PPP/2R3K1 w - - 0 30',
        ['c2c8', 'c8c8', 'c1c8'],
        ['back_rank']
      ),
      source: 'core',
    };

    const item2: CorpusItem = {
      id: 'c-different-motif',
      fen: '4k3/8/8/3B4/8/8/4P3/4K3 w - - 0 42',
      pvUci: ['e2e4', 'e8e7', 'e1e2'],
      rating: 1100,
      motifs: ['endgame_technique'],
      title: 'Endgame',
      fingerprint: extractFingerprint(
        '4k3/8/8/3B4/8/8/4P3/4K3 w - - 0 42',
        ['e2e4', 'e8e7', 'e1e2'],
        ['endgame_technique']
      ),
      source: 'core',
    };

    const match = findIsomorphicSibling(targetFp, sourceFen, [item2, item1], []);
    expect(match?.item.id).toBe('c-same-motif');

    const excludedMatch = findIsomorphicSibling(targetFp, sourceFen, [item2, item1], ['c-same-motif']);
    expect(excludedMatch?.item.id).toBe('c-different-motif');
  });

  it('uses targetRating as a tie-breaker among structurally identical siblings', () => {
    const sourceFen = '6k1/5ppp/8/8/8/8/5PPP/4R1K1 w - - 0 30';
    const targetFp = extractFingerprint(sourceFen, ['e1e8'], ['back_rank']);
    const lowRated: CorpusItem = {
      id: 'c-low',
      fen: '2r3k1/5ppp/8/8/8/8/2R2PPP/2R3K1 w - - 0 30',
      pvUci: ['c2c8', 'c8c8', 'c1c8'],
      rating: 900,
      motifs: ['back_rank'],
      title: 'Low',
      fingerprint: extractFingerprint(
        '2r3k1/5ppp/8/8/8/8/2R2PPP/2R3K1 w - - 0 30',
        ['c2c8', 'c8c8', 'c1c8'],
        ['back_rank']
      ),
      source: 'core',
    };
    const highRated: CorpusItem = { ...lowRated, id: 'c-high', rating: 1900, title: 'High' };

    expect(findIsomorphicSibling(targetFp, sourceFen, [lowRated, highRated], [], 1850)?.item.id).toBe('c-high');
    expect(findIsomorphicSibling(targetFp, sourceFen, [highRated, lowRated], [], 950)?.item.id).toBe('c-low');
  });
});

describe('stockfish: parseInfoLine & POV conversions', () => {
  it('parses centipawn + WDL + multipv + pv correctly', () => {
    const raw =
      'info depth 14 seldepth 21 multipv 2 score cp 145 wdl 620 310 70 nodes 12345 pv e2e4 e7e5 g1f3';
    const parsed = parseInfoLine(raw);

    expect(parsed).not.toBeNull();
    expect(parsed!.depth).toBe(14);
    expect(parsed!.multipv).toBe(2);
    expect(parsed!.scoreCp).toBe(145);
    expect(parsed!.mate).toBeNull();
    expect(parsed!.wdl).toEqual([620, 310, 70]);
    expect(parsed!.pv).toEqual(['e2e4', 'e7e5', 'g1f3']);
    // WDL winProb = (620 + 0.5*310) / 1000 * 100 = 77.5
    expect(parsed!.winProbStm).toBeCloseTo(77.5, 4);
  });

  it('parses positive and negative mate scores cleanly', () => {
    const mateWin = parseInfoLine('info depth 18 multipv 1 score mate 3 pv h5f7 e8d8 f7e8');
    const mateLoss = parseInfoLine('info depth 18 multipv 1 score mate -2 pv g1h1 d5g2');

    expect(mateWin?.mate).toBe(3);
    expect(mateWin?.winProbStm).toBe(99.9);
    expect(mateLoss?.mate).toBe(-2);
    expect(mateLoss?.winProbStm).toBe(0.1);
  });

  it('falls back to logistic cp curve when WDL is absent and ignores non-PV info lines', () => {
    const noWdl = parseInfoLine('info depth 10 score cp 0 pv d2d4 d7d5');
    expect(noWdl?.winProbStm).toBeCloseTo(cpToWinProb(0), 5);
    expect(noWdl?.winProbStm).toBeCloseTo(50, 5);

    expect(parseInfoLine('info string NNUE evaluation using nn-123.nnue')).toBeNull();
    expect(parseInfoLine('bestmove e2e4 ponder e7e5')).toBeNull();
    expect(parseInfoLine('info depth 14 score cp 300 lowerbound pv e2e4 e7e5')).toBeNull();
    expect(parseInfoLine('info depth 14 score cp 120 upperbound pv e2e4 e7e5')).toBeNull();
  });

  it('converts winProb and scoreCp cleanly between White and Black POV', () => {
    const line = { scoreCp: 200, mate: null, winProbStm: 75 };
    expect(winProbForColor(line, 'w', 'w')).toBe(75);
    expect(winProbForColor(line, 'w', 'b')).toBe(25);
    expect(scoreCpForColor(line, 'b', 'b')).toBe(200);
    expect(scoreCpForColor(line, 'b', 'w')).toBe(-200);
  });

  it('buildGoCommand honors both depth and movetime budgets cleanly', () => {
    expect(buildGoCommand({ depth: 10, movetime: 140 })).toBe('go depth 10 movetime 140');
    expect(buildGoCommand({ movetime: 250 })).toBe('go movetime 250');
    expect(buildGoCommand({ depth: 14 })).toBe('go depth 14');
    expect(buildGoCommand({})).toBe('go depth 12');
  });
});

describe('tacticsCorpus: motif preservation', () => {
  it('preserves curated RAW_CORPUS_SEEDS motifs on CORE_CORPUS fingerprints', () => {
    for (let i = 0; i < RAW_CORPUS_SEEDS.length; i++) {
      expect(CORE_CORPUS[i].fingerprint.motifs).toEqual(RAW_CORPUS_SEEDS[i].motifs);
    }
  });
});

describe('fsrsManager: computeStrictGrade', () => {
  it('grades Again on failed solve, hint usage, or 1-ply first-try miss', () => {
    expect(
      computeStrictGrade({
        solvedFirstTry: false,
        hintsUsed: 2,
        timeTakenSec: 12,
        timeLimitSec: 25,
      })
    ).toBe(Rating.Again);

    expect(
      computeStrictGrade({
        solvedFirstTry: true,
        hintsUsed: 1,
        timeTakenSec: 5,
        timeLimitSec: 25,
      })
    ).toBe(Rating.Again);

    expect(
      computeStrictGrade({
        solvedFirstTry: false,
        hintsUsed: 0,
        targetUserPlies: 1,
        timeTakenSec: 5,
        timeLimitSec: 25,
      })
    ).toBe(Rating.Again);
  });

  it('grades Hard on multi-ply second-try clean recovery or slow >80% clock usage', () => {
    expect(
      computeStrictGrade({
        solvedFirstTry: false,
        hintsUsed: 0,
        targetUserPlies: 2,
        timeTakenSec: 5,
        timeLimitSec: 25,
      })
    ).toBe(Rating.Hard);

    expect(
      computeStrictGrade({
        solvedFirstTry: true,
        hintsUsed: 0,
        timeTakenSec: 22,
        timeLimitSec: 25,
      })
    ).toBe(Rating.Hard);
  });

  it('grades Easy for fast clean solves and Good for normal clean solves', () => {
    expect(
      computeStrictGrade({
        solvedFirstTry: true,
        hintsUsed: 0,
        timeTakenSec: 4,
        timeLimitSec: 25,
        targetUserPlies: 1,
      })
    ).toBe(Rating.Easy);

    expect(
      computeStrictGrade({
        solvedFirstTry: true,
        hintsUsed: 0,
        timeTakenSec: 15,
        timeLimitSec: 25,
      })
    ).toBe(Rating.Good);
  });

  it('formats next due times cleanly', () => {
    const now = 1_700_000_000_000;
    expect(formatNextDue(now + 30_000, now)).toBe('Now');
    expect(formatNextDue(now + 15 * 60_000, now)).toBe('in 15m');
    expect(formatNextDue(now + 5 * 3600_000, now)).toBe('in 5h');
    expect(formatNextDue(now + 4 * 86400_000, now)).toBe('in 4d');
  });
});
