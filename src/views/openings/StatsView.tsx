import React, { useMemo, useState } from 'react';
import { Play, RotateCcw } from 'lucide-react';
import { formatUciMove, useNotationStyle } from '../../engine/notation';
import { bandLabel, runRepertoireDoctor } from '../../engine/openingClosedLoop';
import type { TroubleNodeSummary } from '../../engine/openingSrs';
import { computeRepertoireEfd } from '../../engine/openingTrainer';
import { computeTransferAnalytics } from '../../engine/transferAnalytics';
import type {
  CompiledRepertoire,
  GameRecord,
  OpeningBandId,
  RepertoireProgressRecord,
  ReviewLogRecord,
} from '../../types';

interface StatsViewProps {
  rep: CompiledRepertoire;
  band: OpeningBandId;
  games: GameRecord[];
  progressRows: RepertoireProgressRecord[];
  reviewLogs?: ReviewLogRecord[];
  userPatchesCount: number;
  paceMs: number;
  troubleNodes: TroubleNodeSummary[];
  onPracticeNode: (nodeKey: string) => void;
  onResetAllProgress?: () => Promise<void> | void;
}

export const StatsView: React.FC<StatsViewProps> = ({
  rep,
  band,
  games,
  progressRows,
  reviewLogs = [],
  userPatchesCount,
  paceMs,
  troubleNodes,
  onPracticeNode,
  onResetAllProgress,
}) => {
  const notationStyle = useNotationStyle();
  const [confirmReset, setConfirmReset] = useState(false);

  const lockedKeys = useMemo(() => {
    const s = new Set<string>();
    for (const r of progressRows) {
      if (r.repId === rep.id && r.locked) s.add(r.nodeKey);
    }
    return s;
  }, [progressRows, rep.id]);

  const fullEfd = useMemo(() => computeRepertoireEfd(rep, band), [rep, band]);
  const lockedEfd = useMemo(
    () => computeRepertoireEfd(rep, band, lockedKeys),
    [rep, band, lockedKeys]
  );

  const bandStats = rep.bands[band];
  const doctorWhite = useMemo(() => runRepertoireDoctor(games, 'w'), [games]);
  const doctorBlack = useMemo(() => runRepertoireDoctor(games, 'b'), [games]);
  const openingAnalytics = useMemo(
    () =>
      computeTransferAnalytics({
        reviewLogs,
        trainingSessions: [],
        games,
        moments: [],
      }),
    [reviewLogs, games]
  );

  return (
    <div className="space-y-4">
      <section className="kyoto-surface space-y-4 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <h2 className="text-base font-semibold text-[#e8ece6]">Detailed stats</h2>
            <p className="text-xs text-[#a8b5ac]">
              Against <span className="font-mono text-[#d4b483]">{bandLabel(band)}</span> opponents (Lichess Rapid scale).
            </p>
          </div>
          {onResetAllProgress && (
            confirmReset ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="h-8 rounded-full border border-[#2a3730] px-3 text-xs text-[#a8b5ac] transition hover:text-[#e8ece6] cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={async () => {
                    await onResetAllProgress();
                    setConfirmReset(false);
                  }}
                  className="h-8 rounded-full bg-[#c96a5d] px-3.5 text-xs font-semibold text-[#111614] transition hover:bg-[#d87c6f] cursor-pointer"
                >
                  Confirm reset
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setConfirmReset(true)}
                className="flex h-8 items-center gap-1.5 rounded-full border border-[#2a3730] px-3 text-xs text-[#a8b5ac] transition hover:border-[#c96a5d]/60 hover:text-[#e8ece6] cursor-pointer"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                Reset all opening progress
              </button>
            )
          )}
        </div>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-4">
          <div className="kyoto-inset space-y-1 p-4">
            <div className="text-xs text-[#85948b]">Personal pace</div>
            <div className="font-mono text-2xl font-semibold text-[#92c2f7]">
              {(paceMs / 1000).toFixed(1)}s
            </div>
            <div className="text-[11px] text-[#85948b]">avg recall speed</div>
          </div>

          <div className="kyoto-inset space-y-1 p-4">
            <div className="text-xs text-[#85948b]">Moves you’d stay in book</div>
            <div className="font-mono text-2xl font-semibold text-[#7fb069]">
              {lockedEfd.toFixed(1)}
            </div>
            <div className="text-[11px] text-[#85948b]">
              max possible {fullEfd.toFixed(1)}
            </div>
          </div>

          <div className="kyoto-inset space-y-1 p-4">
            <div className="text-xs text-[#85948b]">Games still in your prep</div>
            <div className="font-mono text-2xl font-semibold text-[#d4b483]">
              {bandStats?.coverageCurve.m8 ?? '—'}%{' '}
              <span className="text-sm font-normal text-[#85948b]">at move 8</span>
            </div>
            <div className="font-mono text-[11px] text-[#a8b5ac]">
              {bandStats?.coverageCurve.m12 ?? '—'}% at move 12
            </div>
          </div>

          <div className="kyoto-inset space-y-1 p-4">
            <div className="text-xs text-[#85948b]">Moves in this opening</div>
            <div className="font-mono text-2xl font-semibold text-[#e8ece6]">
              {rep.playerNodes}
            </div>
            <div className="text-[11px] text-[#85948b]">
              {openingAnalytics.retention30d?.openingsPct !== null &&
              openingAnalytics.retention30d?.openingsPct !== undefined
                ? `30d retention ${openingAnalytics.retention30d.openingsPct}%`
                : `${userPatchesCount} added ${userPatchesCount === 1 ? 'fix' : 'fixes'} from your games`}
            </div>
          </div>
        </div>
      </section>

      <section className="kyoto-surface space-y-3 p-5">
        <div className="space-y-0.5">
          <h3 className="text-sm font-semibold text-[#e8ece6]">Problem moves (Trouble spots)</h3>
          <p className="text-xs text-[#a8b5ac]">
            Moves you’ve missed or hesitated on — Practice automatically brings these back sooner.
          </p>
        </div>

        {troubleNodes.length === 0 ? (
          <div className="kyoto-inset p-5 text-center text-xs text-[#a8b5ac]">
            No trouble spots yet — nice and clean!
          </div>
        ) : (
          <div className="space-y-2">
            {troubleNodes.map((t) => {
              const moveNo = Math.floor(t.ply / 2) + 1;
              return (
                <div
                  key={t.nodeKey}
                  className="kyoto-inset flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
                >
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-[#e8ece6]">
                      <span className="font-mono text-[#85948b]">Move {moveNo} · </span>
                      <span className="font-mono font-semibold text-[#7fb069]">
                        {formatUciMove(t.fen, t.bestUci, notationStyle)}
                      </span>
                    </div>
                    <div className="font-mono text-[11px] text-[#85948b]">
                      {t.correct}/{t.attempts} right ({t.accuracyPct}%)
                      {t.medianMs > 0 ? ` · avg ${(t.medianMs / 1000).toFixed(1)}s` : ''}
                      {t.lastWrongUci
                        ? ` · often played ${formatUciMove(t.fen, t.lastWrongUci, notationStyle)}`
                        : ''}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => onPracticeNode(t.nodeKey)}
                    className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[#7fb069] px-3.5 text-xs font-semibold text-[#111614] transition hover:bg-[#91bf7c] cursor-pointer"
                  >
                    <Play className="h-3 w-3" />
                    Practice now
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="kyoto-surface space-y-3 p-5">
        <h3 className="text-sm font-semibold text-[#e8ece6]">
          What you actually play in your games
        </h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          {[doctorWhite, doctorBlack].map((doc) => (
            <div key={doc.color} className="kyoto-inset space-y-2 p-4 text-xs">
              <div className="flex items-center justify-between font-semibold text-[#e8ece6]">
                <span className="inline-flex items-center gap-2">
                  <span
                    className={`h-2.5 w-2.5 rounded-full ring-1 ring-white/25 ${
                      doc.color === 'w' ? 'bg-[#e8ece6]' : 'bg-[#111614]'
                    }`}
                  />
                  {doc.color === 'w' ? 'As White' : 'As Black'}
                </span>
                <span className="font-mono text-[#d4b483]">
                  {doc.gamesCount} {doc.gamesCount === 1 ? 'game' : 'games'}
                </span>
              </div>
              {doc.topFirstMoves.length > 0 && (
                <div className="font-mono text-[11px] text-[#c5d1c9]">
                  {doc.topFirstMoves
                    .map((m) => `${m.san} (${m.count}× · ${m.scorePct}% score)`)
                    .join(' · ')}
                </div>
              )}
              <div className="leading-relaxed text-[#a8b5ac]">{doc.recommendation}</div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
};
