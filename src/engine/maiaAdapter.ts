import type { GameRecord, MaiaMomentInsight, MaiaMomentTag, PrecomputedLine } from '../types';

export const MAIA_DEFAULT_MODEL_URL =
  'https://huggingface.co/cemoss17/maia2-onnx/resolve/main/maia2_rapid.onnx';

export const MAIA_CACHE_NAME = 'elo-go-upp-maia-v1';

/**
 * Normalizes a player rating onto Maia-2's Lichess Rapid rating range [1100, 1900].
 * Applies a +250 offset for Chess.com ratings (which sit roughly 200-300 pts below Lichess Rapid).
 */
export function normalizeEloForMaia(
  elo: number | null | undefined,
  source?: GameRecord['source'] | null
): number {
  if (typeof elo !== 'number' || !Number.isFinite(elo)) {
    return 1500;
  }
  const offset = source === 'chesscom' ? 250 : 0;
  return Math.max(1100, Math.min(1900, Math.round(elo + offset)));
}

export interface RawOnnxSessionLike {
  readonly inputNames?: readonly string[];
  readonly outputNames?: readonly string[];
  run(feeds: Record<string, unknown>): Promise<Record<string, unknown>>;
}

/**
 * Adapts @indiefoundry/maia2-onnx's expected tensor names (elo_self/elo_oppo -> logits_move/logits_value)
 * to whichever input/output names the loaded Maia-2 ONNX graph actually declares
 * (e.g. CSSLab/cemoss17's elos_self/elos_oppo -> logits_maia/logits_value).
 */
export function createSchemaAdaptiveMaiaSession<T extends RawOnnxSessionLike>(rawSession: T) {
  const inputs = new Set(rawSession.inputNames ?? []);
  const outputs = new Set(rawSession.outputNames ?? []);

  const selfKey = inputs.has('elos_self') ? 'elos_self' : 'elo_self';
  const oppoKey = inputs.has('elos_oppo') ? 'elos_oppo' : 'elo_oppo';
  const moveOutKey = outputs.has('logits_maia') ? 'logits_maia' : 'logits_move';

  return {
    async run(feeds: Record<string, unknown>): Promise<Record<string, unknown>> {
      const adaptedFeeds: Record<string, unknown> = {};
      if ('boards' in feeds) adaptedFeeds.boards = feeds.boards;
      if ('elo_self' in feeds) adaptedFeeds[selfKey] = feeds.elo_self;
      if ('elo_oppo' in feeds) adaptedFeeds[oppoKey] = feeds.elo_oppo;

      const out = await rawSession.run(adaptedFeeds);
      const logitsMove = out.logits_move ?? out[moveOutKey] ?? out.logits_maia;
      const logitsValue = out.logits_value;

      return {
        ...out,
        ...(logitsMove !== undefined ? { logits_move: logitsMove } : {}),
        ...(logitsValue !== undefined ? { logits_value: logitsValue } : {}),
      };
    },
  };
}

/**
 * Classifies how human-likely / practical a mined moment is by pairing Stockfish MultiPV lines
 * with Maia-2 move probabilities.
 */
export function classifyMaiaMomentInsight(params: {
  elo: number;
  bestUci: string;
  playedUci?: string;
  activeMoves: Array<{ uci: string; prob: number }>;
  playedContextMoves?: Array<{ uci: string; prob: number }>;
  topEngineLines?: PrecomputedLine[];
}): MaiaMomentInsight {
  const { elo, bestUci, playedUci, activeMoves, playedContextMoves } = params;
  const bestHit = bestUci ? activeMoves.find((m) => m.uci === bestUci) : undefined;
  const bestMoveProb = bestHit ? bestHit.prob : 0;

  let playedMoveProb: number | undefined;
  if (playedUci) {
    const sourceMoves = playedContextMoves ?? activeMoves;
    const playedHit = sourceMoves.find((m) => m.uci === playedUci);
    playedMoveProb = playedHit ? playedHit.prob : 0;
  }

  let tag: MaiaMomentTag | undefined;
  if (playedMoveProb !== undefined && playedMoveProb >= 0.2) {
    tag = 'COMMON_TRAP';
  } else if (bestUci && bestMoveProb < 0.03) {
    tag = 'ENGINE_ONLY';
  } else if (
    playedMoveProb !== undefined &&
    playedMoveProb < 0.05 &&
    (activeMoves[0]?.prob ?? 0) >= 0.25 &&
    activeMoves[0]?.uci === bestUci
  ) {
    tag = 'BLINDSPOT';
  } else if (bestMoveProb >= 0.15) {
    tag = 'FINDABLE_TACTIC';
  }

  return {
    elo,
    bestMoveProb,
    ...(playedMoveProb !== undefined ? { playedMoveProb } : {}),
    topHumanMoves: activeMoves.slice(0, 4).map((m) => ({ uci: m.uci, prob: m.prob })),
    ...(tag ? { tag } : {}),
  };
}
