import { Chess } from 'chess.js';
import type {
  Color,
  CompactResponseCard,
  CompiledRepertoire,
  CustomRepertoirePatch,
  GameRecord,
  OpeningBandId,
  RepertoireOpponentNode,
  RepertoireProgressRecord,
} from '../types';
import { applyUciMove, createChessFromPgnStart, moveToUci } from './physics';
import { normalizePositionFen } from './openingLeaks';
import { decodeResponseCard } from './openingTrainer';
import { stockfish } from './stockfish';

export interface GameRepertoireAudit {
  gameId: string;
  opponent: string;
  userColor: Color;
  result: string;
  repId: string;
  inBookPlies: number;
  exitReason: 'user_deviation' | 'opponent_deviation' | 'completed';
  exitFen: string;
  exitNodeKey: string;
  exitMoveUci?: string;
  expectedMoveUci?: string;
  compiledCard?: CompactResponseCard;
  exitMoveNumber: number;
  openingAccuracyPct?: number;
}

/**
 * Walks a synced game against a compiled (or overlaid) repertoire DAG to pinpoint
 * exactly where you or your opponent left theory. Respects user `overrideMoveUci` choices.
 */
export function auditGameAgainstRepertoire(
  game: GameRecord,
  rep: CompiledRepertoire,
  progressMap?: Map<string, RepertoireProgressRecord>
): GameRepertoireAudit | null {
  if (game.userColor !== rep.color) return null;
  let chess: Chess;
  try {
    chess = createChessFromPgnStart(game.pgn);
    chess.loadPgn(game.pgn);
  } catch {
    return null;
  }
  const history = chess.history({ verbose: true });
  if (history.length === 0) return null;

  const sim = new Chess();
  const opponent = game.userColor === 'w' ? game.black || 'Opponent' : game.white || 'Opponent';
  let nodeKey = rep.root;
  let inBookPlies = 0;

  for (let ply = 0; ply < history.length && ply < 24; ply++) {
    const node = rep.nodes[nodeKey];
    if (!node) break;
    const mv = history[ply];
    const uci = moveToUci(mv);

    if (node.kind === 'player') {
      const overrideUci = progressMap?.get(`${rep.id}|${nodeKey}`)?.overrideMoveUci;
      const okSet = new Set([
        node.best.uci,
        ...node.alts.map((a) => a.uci),
        ...(overrideUci ? [overrideUci] : []),
      ]);
      if (!okSet.has(uci)) {
        return {
          gameId: game.id,
          opponent,
          userColor: game.userColor,
          result: game.result,
          repId: rep.id,
          inBookPlies,
          exitReason: 'user_deviation',
          exitFen: sim.fen(),
          exitNodeKey: nodeKey,
          exitMoveUci: uci,
          expectedMoveUci: overrideUci || node.best.uci,
          exitMoveNumber: Math.floor(ply / 2) + 1,
          openingAccuracyPct: game.openingReport?.openingAccuracyPct,
        };
      }
      inBookPlies++;
      applyUciMove(sim, uci);
      if (!node.next) break;
      nodeKey = node.next;
    } else {
      const oppNode = node as RepertoireOpponentNode;
      const childKey = oppNode.children[uci];
      if (!childKey || !rep.nodes[childKey]) {
        const card = oppNode.cards[uci];
        return {
          gameId: game.id,
          opponent,
          userColor: game.userColor,
          result: game.result,
          repId: rep.id,
          inBookPlies,
          exitReason: 'opponent_deviation',
          exitFen: sim.fen(),
          exitNodeKey: nodeKey,
          exitMoveUci: uci,
          expectedMoveUci: card ? card[0] : undefined,
          compiledCard: card,
          exitMoveNumber: Math.floor(ply / 2) + 1,
          openingAccuracyPct: game.openingReport?.openingAccuracyPct,
        };
      }
      inBookPlies++;
      applyUciMove(sim, uci);
      nodeKey = childKey;
    }
  }

  return {
    gameId: game.id,
    opponent,
    userColor: game.userColor,
    result: game.result,
    repId: rep.id,
    inBookPlies,
    exitReason: 'completed',
    exitFen: sim.fen(),
    exitNodeKey: nodeKey,
    exitMoveNumber: Math.floor(inBookPlies / 2) + 1,
    openingAccuracyPct: game.openingReport?.openingAccuracyPct,
  };
}

/**
 * Creates a `CustomRepertoirePatch` in 0 ms directly from a compiled SF19-d22 response card.
 */
export function createPatchFromCompiledCard(
  audit: GameRepertoireAudit,
  card: CompactResponseCard
): CustomRepertoirePatch | null {
  if (audit.exitReason !== 'opponent_deviation' || !audit.exitMoveUci) return null;
  const decoded = decodeResponseCard(card);
  if (!decoded.replyUci) return null;
  const sim = new Chess(audit.exitFen);
  const mv = applyUciMove(sim, audit.exitMoveUci);
  if (!mv) return null;
  const afterFen = sim.fen();
  return {
    nodeKey: normalizePositionFen(afterFen),
    fen: afterFen,
    ply: (audit.exitMoveNumber - 1) * 2 + (audit.userColor === 'w' ? 2 : 1),
    opponentMoveUci: audit.exitMoveUci,
    replyUci: decoded.replyUci,
    pvUci: decoded.pvUci.slice(0, 6),
    deltaWinPct: decoded.deltaWinPct,
    source: 'compiled_card',
    createdAt: Date.now(),
    gameId: audit.gameId,
  };
}

/**
 * Generates a device-grade Auto-Patch node using browser Stockfish (depth 16-18)
 * when a real opponent played an unseen deviation in a synced game.
 */
export async function generateDevicePatch(
  audit: GameRepertoireAudit,
  depth = 16
): Promise<CustomRepertoirePatch | null> {
  if (audit.exitReason !== 'opponent_deviation' || !audit.exitMoveUci) return null;
  const sim = new Chess(audit.exitFen);
  const mv = applyUciMove(sim, audit.exitMoveUci);
  if (!mv || sim.isGameOver()) return null;

  const afterFen = sim.fen();
  const res = await stockfish.analyze(afterFen, {
    depth,
    multiPv: 2,
    movetime: 2500,
  });
  const top = res.lines[0];
  if (!top || !top.pv[0]) return null;

  return {
    nodeKey: normalizePositionFen(afterFen),
    fen: afterFen,
    ply: (audit.exitMoveNumber - 1) * 2 + (audit.userColor === 'w' ? 2 : 1),
    opponentMoveUci: audit.exitMoveUci,
    replyUci: top.pv[0],
    pvUci: top.pv.slice(0, 6),
    deltaWinPct: 0,
    source: 'device_patch',
    createdAt: Date.now(),
    gameId: audit.gameId,
  };
}

export interface RepertoireDoctorReport {
  color: Color;
  gamesCount: number;
  scorePct: number;
  avgOpeningAccPct: number | null;
  medianFlawlessMove: number | null;
  topFirstMoves: Array<{ san: string; count: number; scorePct: number }>;
  recommendation: string;
}

export function runRepertoireDoctor(
  games: GameRecord[],
  color: Color
): RepertoireDoctorReport {
  const subset = games.filter((g) => g.userColor === color);
  if (subset.length === 0) {
    return {
      color,
      gamesCount: 0,
      scorePct: 0,
      avgOpeningAccPct: null,
      medianFlawlessMove: null,
      topFirstMoves: [],
      recommendation:
        color === 'w'
          ? 'Start with White · 1.e4 to build a reliable opening core.'
          : 'Start with Black vs 1.e4 (…e5) or Black vs 1.d4 (Nimzo / QGD).',
    };
  }

  let decided = 0;
  let scoreSum = 0;
  const firstMoveAcc = new Map<string, { count: number; decided: number; score: number }>();

  for (const g of subset) {
    const sc =
      g.result === '1-0'
        ? color === 'w'
          ? 1
          : 0
        : g.result === '0-1'
          ? color === 'b'
            ? 1
            : 0
          : g.result === '1/2-1/2'
            ? 0.5
            : null;
    if (sc !== null) {
      decided++;
      scoreSum += sc;
    }

    try {
      const c = new Chess();
      c.loadPgn(g.pgn);
      const hist = c.history({ verbose: true });
      const idx = color === 'w' ? 0 : 1;
      const mv = hist[idx];
      if (mv) {
        const cur = firstMoveAcc.get(mv.san) ?? { count: 0, decided: 0, score: 0 };
        cur.count++;
        if (sc !== null) {
          cur.decided++;
          cur.score += sc;
        }
        firstMoveAcc.set(mv.san, cur);
      }
    } catch {
      // skip invalid PGN
    }
  }

  const scored = subset.filter((g) => g.openingReport && g.openingReport.openingMovesEvaluated > 0);
  const avgOpeningAccPct =
    scored.length > 0
      ? Math.round(
          (scored.reduce((s, g) => s + g.openingReport!.openingAccuracyPct, 0) / scored.length) * 10
        ) / 10
      : null;
  const medianFlawlessMove =
    scored.length > 0
      ? (() => {
          const arr = scored.map((g) => g.openingReport!.flawlessMoves).sort((a, b) => a - b);
          const mid = Math.floor(arr.length / 2);
          return arr.length % 2 === 1 ? arr[mid] : Math.round(((arr[mid - 1] + arr[mid]) / 2) * 10) / 10;
        })()
      : null;

  const topFirstMoves = Array.from(firstMoveAcc.entries())
    .map(([san, st]) => ({
      san,
      count: st.count,
      scorePct: st.decided > 0 ? Math.round((st.score / st.decided) * 100) : 50,
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 3);

  const scorePct = decided > 0 ? Math.round((scoreSum / decided) * 100) : 0;
  const weak =
    medianFlawlessMove !== null && medianFlawlessMove < 6
      ? 'Keep practicing moves 1–6 — Practice automatically brings back early slips.'
      : avgOpeningAccPct !== null && avgOpeningAccPct < 92
        ? 'Keep reviewing in Practice — turn on “Mix in opponent blunders” to sharpen punishment.'
        : 'Strong foundation — bump Opponents up a level to face tougher replies.';

  return {
    color,
    gamesCount: subset.length,
    scorePct,
    avgOpeningAccPct,
    medianFlawlessMove,
    topFirstMoves,
    recommendation: weak,
  };
}

export function bandLabel(band: OpeningBandId): string {
  switch (band) {
    case 'b1':
      return '1000–1400';
    case 'b2':
      return '1400–1800';
    case 'b3':
      return '1800–2200';
    case 'b4':
      return '2400+ Master';
  }
}

export function bandTooltip(): string {
  return (
    'Ratings use Lichess Rapid. Chess.com Rapid is roughly 250 lower ' +
    '(e.g. Lichess 1400 ≈ Chess.com 1150). 2400+ Master ≈ FIDE titled players. ' +
    'This adjusts which opponent replies you face based on real games at that level.'
  );
}
