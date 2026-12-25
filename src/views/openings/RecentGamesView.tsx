import React, { useMemo, useState } from 'react';
import { createEmptyCard } from 'ts-fsrs';
import { Play, Sparkles, Zap } from 'lucide-react';
import { db } from '../../db/database';
import { formatUciMove, useNotationStyle } from '../../engine/notation';
import {
  auditGameAgainstRepertoire,
  createPatchFromCompiledCard,
  generateDevicePatch,
  type GameRepertoireAudit,
} from '../../engine/openingClosedLoop';
import { sfx } from '../../engine/soundHaptics';
import type {
  CompiledRepertoire,
  CustomRepertoirePatch,
  CustomRepertoireRecord,
  GameRecord,
  RepertoireProgressRecord,
} from '../../types';

interface RecentGamesViewProps {
  games: GameRecord[];
  rep: CompiledRepertoire;
  progressMap: Map<string, RepertoireProgressRecord>;
  customReps: CustomRepertoireRecord[];
  onCustomRepsChange: (next: CustomRepertoireRecord[]) => void;
  onSaveProgress: (rec: RepertoireProgressRecord) => Promise<void>;
  onPracticeNode: (nodeKey: string) => void;
}

export const RecentGamesView: React.FC<RecentGamesViewProps> = ({
  games,
  rep,
  progressMap,
  customReps,
  onCustomRepsChange,
  onSaveProgress,
  onPracticeNode,
}) => {
  const notationStyle = useNotationStyle();
  const [patchingGameId, setPatchingGameId] = useState<string | null>(null);
  const [patchMsg, setPatchMsg] = useState<string | null>(null);

  const audits = useMemo<GameRepertoireAudit[]>(() => {
    const out: GameRepertoireAudit[] = [];
    for (const g of games) {
      const a = auditGameAgainstRepertoire(g, rep, progressMap);
      if (a && a.exitReason !== 'completed') out.push(a);
    }
    return out.slice(0, 12);
  }, [games, rep, progressMap]);

  const persistPatchAndSeedSrs = async (audit: GameRepertoireAudit, patch: CustomRepertoirePatch) => {
    const id = `custom-${rep.id}`;
    const existing = customReps.find((c) => c.id === id);
    const nextRec: CustomRepertoireRecord = {
      id,
      repId: rep.id,
      color: rep.color,
      name: `${rep.name} (Added fixes)`,
      patches: [...(existing?.patches ?? []).filter((p) => p.nodeKey !== patch.nodeKey), patch],
      updatedAt: Date.now(),
    };
    await db.customRepertoires.put(nextRec);
    onCustomRepsChange([...customReps.filter((c) => c.id !== id), nextRec]);

    const now = new Date();
    const progId = `${rep.id}|${patch.nodeKey}`;
    const existingProg = progressMap.get(progId);
    await onSaveProgress({
      id: progId,
      repId: rep.id,
      nodeKey: patch.nodeKey,
      card: existingProg?.card ?? createEmptyCard(now),
      recentResults: existingProg?.recentResults ?? [],
      attempts: existingProg?.attempts ?? 0,
      correct: existingProg?.correct ?? 0,
      locked: false,
      due: now.getTime(),
      stage: 'learning',
      source: 'custom_patch',
    });

    sfx.play('solve');
    const oppMove = audit.exitMoveUci
      ? formatUciMove(audit.exitFen, audit.exitMoveUci, notationStyle)
      : 'that move';
    const replyMove = formatUciMove(patch.fen, patch.replyUci, notationStyle);
    const srcLabel = patch.source === 'compiled_card' ? 'GM reply' : 'fix';
    setPatchMsg(
      `Saved ${srcLabel} for move ${audit.exitMoveNumber}: against ${oppMove}, play ${replyMove} (added to Practice).`
    );
  };

  const handleFindBestReply = async (audit: GameRepertoireAudit) => {
    if (patchingGameId) return;
    setPatchingGameId(audit.gameId);
    setPatchMsg(null);
    try {
      const patch = audit.compiledCard
        ? createPatchFromCompiledCard(audit, audit.compiledCard)
        : await generateDevicePatch(audit, 16);
      if (!patch) {
        setPatchMsg('Could not find a reply for that position.');
        return;
      }
      await persistPatchAndSeedSrs(audit, patch);
    } finally {
      setPatchingGameId(null);
    }
  };

  return (
    <section className="kyoto-surface space-y-4 p-5">
      <div className="space-y-1">
        <h2 className="text-base font-semibold text-[#e8ece6]">Check my recent games</h2>
        <p className="text-xs text-[#a8b5ac]">
          Where you or your opponent first left your prepared moves in this opening.
        </p>
      </div>

      {patchMsg && (
        <div className="rounded-xl bg-[#7fb069]/18 px-3.5 py-2.5 text-xs font-medium text-[#9ad082]">
          {patchMsg}
        </div>
      )}

      {audits.length === 0 ? (
        <div className="kyoto-inset p-6 text-center text-xs text-[#a8b5ac]">
          No recent games left this opening early — sync your games or play a few more!
        </div>
      ) : (
        <div className="space-y-2">
          {audits.map((a) => (
            <div
              key={a.gameId}
              className="kyoto-inset flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs"
            >
              <div className="min-w-0 space-y-0.5">
                <div className="text-[#e8ece6]">
                  vs <span className="font-semibold">{a.opponent}</span> —{' '}
                  <span className={a.exitReason === 'user_deviation' ? 'text-[#f08c75]' : 'text-[#d4b483]'}>
                    {a.exitReason === 'user_deviation' ? 'you' : 'opponent'}
                  </span>{' '}
                  left the book at move <span className="font-mono">{a.exitMoveNumber}</span>
                </div>
                {a.exitMoveUci && (
                  <div className="font-mono text-[11px] text-[#85948b]">
                    Played {formatUciMove(a.exitFen, a.exitMoveUci, notationStyle)}
                    {a.exitReason === 'user_deviation' && a.expectedMoveUci
                      ? ` · prepared ${formatUciMove(a.exitFen, a.expectedMoveUci, notationStyle)}`
                      : ''}
                  </div>
                )}
              </div>

              {a.exitReason === 'user_deviation' ? (
                <button
                  type="button"
                  onClick={() => {
                    sfx.play('toggle');
                    onPracticeNode(a.exitNodeKey);
                  }}
                  className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[#7fb069] px-3.5 text-xs font-semibold text-[#111614] transition hover:bg-[#91bf7c] cursor-pointer"
                >
                  <Play className="h-3 w-3" />
                  Practice this
                </button>
              ) : (
                <button
                  type="button"
                  disabled={patchingGameId === a.gameId}
                  onClick={() => void handleFindBestReply(a)}
                  className="flex h-8 shrink-0 items-center gap-1.5 rounded-full bg-[#212c26] px-3.5 text-xs font-semibold text-[#d4b483] transition hover:bg-[#2a3730] disabled:opacity-45 cursor-pointer"
                >
                  {a.compiledCard ? (
                    <Zap className="h-3 w-3 text-[#7fb069]" />
                  ) : (
                    <Sparkles className="h-3 w-3" />
                  )}
                  {patchingGameId === a.gameId
                    ? 'Checking…'
                    : a.compiledCard
                      ? 'Save GM reply'
                      : 'Find best reply'}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
