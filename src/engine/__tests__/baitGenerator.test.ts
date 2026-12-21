import { Chess } from 'chess.js';
import { describe, expect, it } from 'vitest';
import { BAIT_DRILLS, CORE_CORPUS } from '../../data/tacticsCorpus';
import type { GameRecord, MomentRecord, TacticalFingerprint } from '../../types';
import {
  buildNeutralBaitPrompt,
  extractUserGameBaits,
  forgeAntiEinstellungFromItem,
  generateBaitChallenge,
} from '../baitGenerator';
import { applyUciMove } from '../physics';
import type { EngineAnalyzer } from '../puzzleJudge';

const EMPTY_FP: TacticalFingerprint = {
  motifs: ['fork'],
  plyDepth: 3,
  moveRoleSeq: [],
  activePieces: [],
  geometryVectors: [],
  occupiedSquares: [],
};

const SAMPLE_PGN = `
[Event "Test"]
[White "Hero"]
[Black "Villain"]
[Result "0-1"]

1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Ng5 Bc5 5. Bxf7+ Ke7 6. Bd5 Nxd5 7. exd5 Nd4
`;

function getFenAfterPly(pgn: string, plyCount: number): string {
  const full = new Chess();
  full.loadPgn(pgn);
  const hist = full.history({ verbose: true });
  const sim = new Chess();
  for (let i = 0; i < plyCount; i++) sim.move(hist[i]);
  return sim.fen();
}

describe('baitGenerator — unlimited zero-tell Trap or Real', () => {
  it('builds neutral verdict headers strictly from the candidate move without spoiling isSound', () => {
    // Capture of lower/equal value (Qxf7#) from h5 -> 'Sacrifice or blunder?'
    const greedyFen = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
    expect(buildNeutralBaitPrompt(greedyFen, 'h5f7')).toBe('Sacrifice or blunder?');

    // Free pawn capture e4xe5 -> 'Free grab or trap?'
    const pawnCapFen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 2';
    expect(buildNeutralBaitPrompt(pawnCapFen, 'f3e5')).toBe('Sacrifice or blunder?'); // Knight (3) captures Pawn (1)
    expect(
      buildNeutralBaitPrompt(
        'rnbqkbnr/ppp1pppp/8/3p4/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2',
        'e4d5'
      )
    ).toBe('Free grab or trap?');

    // Check without capture (Bb5+)
    const checkFen = 'rnbqkbnr/ppp2ppp/3p4/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R w KQkq - 0 3';
    expect(buildNeutralBaitPrompt(checkFen, 'f1b5')).toBe('Sharp check or empty threat?');

    // Quiet move (Nc3)
    expect(buildNeutralBaitPrompt(checkFen, 'b1c3')).toBe('Real threat or fake trap?');
  });

  it('extracts spoiler-free TRAP and REAL drills from solved Review moments only', () => {
    const game: GameRecord = {
      id: 'g-bait-1',
      source: 'pgn',
      pgn: SAMPLE_PGN,
      white: 'Hero',
      black: 'Villain',
      userColor: 'w',
      result: '0-1',
      playedAt: Date.now(),
      analyzed: true,
      structureHash: 'h1',
      summary: 'Test',
    };

    // Ply 8 is after 4. Ng5 Bc5. Ply 9 is 5. Bxf7+.
    // Ply 10 is after 5...Ke7 -> fenAfterKe7 (6. Bd5 is legal!)
    const fenAfterBxf7 = getFenAfterPly(SAMPLE_PGN, 9);
    const fenAfterKe7 = getFenAfterPly(SAMPLE_PGN, 10);

    const solvedTrap: MomentRecord = {
      id: 'm-trap',
      gameId: game.id,
      moveNumber: 5,
      fen: fenAfterBxf7,
      lens: 'ROLE_REVERSAL',
      sideToPlay: 'b',
      userPlayedUci: 'c4f7',
      bestPvUci: ['e8e7'],
      winDropPct: 22,
      causalSummary: 'Blunder',
      diagnosticPrompt: '',
      diagnosticTargetSquares: [],
      solved: true,
      attempts: 1,
      due: Date.now(),
      depthLayer: 2,
      fingerprint: EMPTY_FP,
    };

    const solvedReal: MomentRecord = {
      id: 'm-real',
      gameId: game.id,
      moveNumber: 6,
      fen: fenAfterKe7,
      lens: 'MISSED_PUNISHMENT',
      sideToPlay: 'w',
      userPlayedUci: 'b1c3',
      bestPvUci: ['f7d5', 'f6d5', 'e4d5'],
      winDropPct: 20,
      causalSummary: 'Missed win',
      diagnosticPrompt: '',
      diagnosticTargetSquares: [],
      solved: true,
      attempts: 1,
      due: Date.now(),
      depthLayer: 2,
      fingerprint: EMPTY_FP,
    };

    const unsolvedSpoiler: MomentRecord = {
      ...solvedReal,
      id: 'm-unsolved',
      fen: getFenAfterPly(SAMPLE_PGN, 6),
      bestPvUci: ['g5f7', 'e8f7'],
      solved: false,
    };

    const baits = extractUserGameBaits([game], [solvedTrap, solvedReal, unsolvedSpoiler]);
    // Unsolved is ignored; solvedTrap + solvedReal produce 2 cards
    expect(baits.some((b) => b.id.includes('m-unsolved'))).toBe(false);

    const trapCard = baits.find((b) => b.id === 'user-bait-trap-m-trap');
    expect(trapCard).toBeDefined();
    expect(trapCard?.isSound).toBe(false);
    expect(trapCard?.temptingUci).toBe('c4f7');
    expect(trapCard?.sourceMeta?.opponent).toBe('Villain');
    expect(new Chess(trapCard!.fen).move({ from: 'c4', to: 'f7' })).toBeTruthy();

    const realCard = baits.find((b) => b.id === 'user-bait-real-m-real');
    expect(realCard).toBeDefined();
    expect(realCard?.isSound).toBe(true);
    expect(realCard?.temptingUci).toBe('f7d5');
  });

  it('dynamically generates both REAL and Stockfish-verified TRAP challenges from library and user pools', async () => {
    const mockAnalyzer: EngineAnalyzer = {
      analyze: async (fen) => {
        const chess = new Chess(fen);
        const legal = chess.moves({ verbose: true });
        const best = legal[0];
        const pv = best ? [`${best.from}${best.to}${best.promotion ?? ''}`] : [];
        // In starting/library FEN -> mover equal/winning (55%); after non-PV move -> opponent crushes (82%)
        const isAfterBlunder = chess.moveNumber() > 0 && !CORE_CORPUS.some((c) => c.fen === fen);
        return {
          bestMove: pv[0] ?? '',
          lines: [
            {
              multipv: 1,
              depth: 9,
              scoreCp: isAfterBlunder ? 320 : 25,
              mate: null,
              pv,
              winProbStm: isAfterBlunder ? 82 : 55,
            },
          ],
        };
      },
    };

    const seen = new Set<string>();
    const real = await generateBaitChallenge({
      libraryPool: CORE_CORPUS,
      userPool: [],
      userBaits: [],
      curatedBaits: BAIT_DRILLS,
      source: 'library',
      roundIdx: 0,
      seenIds: seen,
      wantSound: true,
      analyzer: mockAnalyzer,
    });
    expect(real.isSound).toBe(true);
    expect(real.neutralPrompt.length).toBeGreaterThan(0);
    expect(applyUciMove(new Chess(real.fen), real.temptingUci)).toBeTruthy();

    const trap = await generateBaitChallenge({
      libraryPool: CORE_CORPUS,
      userPool: [],
      userBaits: [],
      curatedBaits: BAIT_DRILLS,
      source: 'library',
      roundIdx: 1,
      seenIds: seen,
      wantSound: false,
      analyzer: mockAnalyzer,
    });
    expect(trap.isSound).toBe(false);
    expect(trap.refutationPvUci.length).toBeGreaterThanOrEqual(1);
    expect(applyUciMove(new Chess(trap.fen), trap.temptingUci)).toBeTruthy();
  });

  it('forges Anti-Einstellung Beat Good Move challenges only when move 2 is good and move 1 crushes', async () => {
    const sample = CORE_CORPUS[0];
    const c = new Chess(sample.fen);
    const legals = c.moves({ verbose: true }).map((m) => `${m.from}${m.to}${m.promotion ?? ''}`);
    const m1 = legals[0];
    const m2 = legals[1];

    const crushingAnalyzer: EngineAnalyzer = {
      analyze: async () => ({
        bestMove: m1,
        lines: [
          { multipv: 1, depth: 10, scoreCp: 480, mate: null, pv: [m1], winProbStm: 86 },
          { multipv: 2, depth: 10, scoreCp: 90, mate: null, pv: [m2], winProbStm: 62 },
        ],
      }),
    };
    const res = await forgeAntiEinstellungFromItem(sample, crushingAnalyzer);
    expect(res).not.toBeNull();
    expect(res!.kind).toBe('beat_good_move');
    expect(res!.temptingUci).toBe(m2);
    expect(res!.betterPvUci?.[0]).toBe(m1);

    // Equal lines must be rejected
    const equalAnalyzer: EngineAnalyzer = {
      analyze: async () => ({
        bestMove: m1,
        lines: [
          { multipv: 1, depth: 10, scoreCp: 100, mate: null, pv: [m1], winProbStm: 63 },
          { multipv: 2, depth: 10, scoreCp: 85, mate: null, pv: [m2], winProbStm: 61 },
        ],
      }),
    };
    expect(await forgeAntiEinstellungFromItem(sample, equalAnalyzer)).toBeNull();

    // Losing move 2 must be rejected (that's a Trap, not Anti-Einstellung)
    const losingSecondAnalyzer: EngineAnalyzer = {
      analyze: async () => ({
        bestMove: m1,
        lines: [
          { multipv: 1, depth: 10, scoreCp: 480, mate: null, pv: [m1], winProbStm: 86 },
          { multipv: 2, depth: 10, scoreCp: -250, mate: null, pv: [m2], winProbStm: 28 },
        ],
      }),
    };
    expect(await forgeAntiEinstellungFromItem(sample, losingSecondAnalyzer)).toBeNull();
  });
});
