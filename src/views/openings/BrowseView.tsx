import React, { useEffect, useMemo, useState } from 'react';
import { Chess } from 'chess.js';
import type { Key } from 'chessground/types';
import { ArrowLeft, ArrowRight, RotateCcw } from 'lucide-react';
import { ChessBoard } from '../../components/ChessBoard';
import { bandLabel } from '../../engine/openingClosedLoop';
import {
  formatMoveSequence,
  formatUciMove,
  useNotationStyle,
} from '../../engine/notation';
import { sfx } from '../../engine/soundHaptics';
import type { CompiledRepertoire, OpeningBandId } from '../../types';

interface BrowseViewProps {
  rep: CompiledRepertoire;
  band: OpeningBandId;
}

interface HistoryEntry {
  key: string;
  uci?: string;
}

export const BrowseView: React.FC<BrowseViewProps> = ({ rep, band }) => {
  const notationStyle = useNotationStyle();
  const [history, setHistory] = useState<HistoryEntry[]>([{ key: rep.root }]);

  useEffect(() => {
    setHistory([{ key: rep.root }]);
  }, [rep.id, rep.root]);

  const current = history[history.length - 1];
  const node = rep.nodes[current.key];
  const fen = node?.fen ?? new Chess().fen();

  const lastMove = useMemo<[Key, Key] | undefined>(() => {
    if (!current.uci || current.uci.length < 4) return undefined;
    return [current.uci.slice(0, 2) as Key, current.uci.slice(2, 4) as Key];
  }, [current.uci]);

  const moveSteps = useMemo(() => {
    const rootFen = rep.nodes[rep.root]?.fen ?? new Chess().fen();
    const ucis = history.slice(1).map((h) => h.uci).filter((u): u is string => Boolean(u));
    return formatMoveSequence(rootFen, ucis, notationStyle);
  }, [rep, history, notationStyle]);

  const stepTo = (nextKey: string, uci: string) => {
    if (!rep.nodes[nextKey]) return;
    sfx.play('toggle');
    setHistory((prev) => [...prev, { key: nextKey, uci }]);
  };

  const goBack = () => {
    if (history.length <= 1) return;
    sfx.play('toggle');
    setHistory((prev) => prev.slice(0, -1));
  };

  const reset = () => {
    sfx.play('toggle');
    setHistory([{ key: rep.root }]);
  };

  const sortedReplies = useMemo(() => {
    if (!node || node.kind !== 'opponent') return [];
    const pmap = node.probs[band] ?? node.probs[rep.primaryBand] ?? {};
    return Object.entries(node.children)
      .filter(([, childKey]) => Boolean(rep.nodes[childKey]))
      .map(([uci, childKey]) => ({ uci, childKey, prob: pmap[uci] ?? 0 }))
      .sort((a, b) => b.prob - a.prob);
  }, [node, band, rep.primaryBand, rep.nodes]);

  return (
    <div className="grid grid-cols-1 items-start gap-7 lg:grid-cols-[540px_minmax(0,1fr)]">
      <div className="flex w-full flex-col items-center">
        <ChessBoard
          fen={fen}
          orientation={rep.color}
          mode="viewOnly"
          lastMove={lastMove}
          sizeClass="w-full max-w-[540px]"
        />
      </div>

      <section className="kyoto-surface flex min-w-0 flex-col gap-3.5 p-4 sm:p-5">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-sm font-semibold text-[#e8ece6]">Browse moves</h2>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={goBack}
              disabled={history.length <= 1}
              className="flex h-8 items-center gap-1 rounded-full bg-[#212c26] px-3 text-xs font-medium text-[#d6dfd9] transition hover:bg-[#2a3730] disabled:opacity-35 cursor-pointer"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back
            </button>
            <button
              type="button"
              onClick={reset}
              disabled={history.length <= 1}
              className="flex h-8 items-center gap-1 rounded-full bg-[#212c26] px-3 text-xs font-medium text-[#a8b5ac] transition hover:bg-[#2a3730] hover:text-[#e8ece6] disabled:opacity-35 cursor-pointer"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Reset
            </button>
          </div>
        </div>

        {/* Breadcrumb */}
        <div className="kyoto-inset flex flex-wrap items-center gap-x-1.5 gap-y-1 px-3 py-2 font-mono text-xs text-[#c5d1c9]">
          {moveSteps.length === 0 ? (
            <span className="text-[#85948b]">Starting position</span>
          ) : (
            moveSteps.map((step) => (
              <span key={step.ply} className="whitespace-nowrap">
                {step.prefix && <span className="text-[#85948b]">{step.prefix}</span>}
                {step.label}
              </span>
            ))
          )}
        </div>

        {/* Player node details */}
        {node?.kind === 'player' && (
          <div className="kyoto-inset space-y-3 p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="text-sm font-semibold text-[#e8ece6]">
                Main move:{' '}
                <span className="font-mono text-[#7fb069]">
                  {formatUciMove(node.fen, node.best.uci, notationStyle)}
                </span>
              </div>
              <span className="rounded-full bg-[#7fb069]/15 px-2 py-0.5 text-[10px] font-semibold text-[#9ad082]">
                Your turn
              </span>
            </div>
            {node.explanation && (
              <p className="text-xs leading-relaxed text-[#a8b5ac]">{node.explanation}</p>
            )}
            {node.alts.length > 0 && (
              <div className="space-y-1">
                <div className="text-[11px] font-medium text-[#85948b]">Also good</div>
                <div className="flex flex-wrap gap-1.5">
                  {node.alts.map((alt) => (
                    <span
                      key={alt.uci}
                      className="rounded-full bg-[#18201c] px-2.5 py-1 font-mono text-[11px] text-[#d4b483]"
                    >
                      {formatUciMove(node.fen, alt.uci, notationStyle)}
                    </span>
                  ))}
                </div>
              </div>
            )}
            {node.next && rep.nodes[node.next] ? (
              <button
                type="button"
                onClick={() => stepTo(node.next!, node.best.uci)}
                className="flex h-9 items-center gap-1.5 rounded-full bg-[#7fb069] px-4 text-xs font-semibold text-[#111614] transition hover:bg-[#91bf7c] cursor-pointer"
              >
                Play this move
                <ArrowRight className="h-3.5 w-3.5" />
              </button>
            ) : (
              <div className="text-xs text-[#85948b]">End of this prepared line.</div>
            )}
          </div>
        )}

        {/* Opponent node replies */}
        {node?.kind === 'opponent' && (
          <div className="space-y-2">
            <div className="text-xs font-medium text-[#a8b5ac]">
              Common replies at {bandLabel(band)}
            </div>
            {sortedReplies.length === 0 ? (
              <div className="kyoto-inset p-4 text-xs text-[#85948b]">
                End of this prepared line.
              </div>
            ) : (
              <div className="flex flex-col gap-1.5">
                {sortedReplies.map(({ uci, childKey, prob }) => (
                  <button
                    key={uci}
                    type="button"
                    onClick={() => stepTo(childKey, uci)}
                    className="kyoto-inset flex items-center justify-between px-3.5 py-2.5 text-left transition hover:bg-[#212c26] cursor-pointer"
                  >
                    <span className="font-mono text-xs font-semibold text-[#e8ece6]">
                      {formatUciMove(node.fen, uci, notationStyle)}
                    </span>
                    <span className="font-mono text-xs text-[#7fb069]">
                      {Math.round(prob * 100)}% of players
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </section>
    </div>
  );
};
