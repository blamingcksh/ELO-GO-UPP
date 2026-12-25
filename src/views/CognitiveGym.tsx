import React, { useEffect, useMemo, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { loadLazyPuzzlePool } from '../data/puzzlePool';
import { CORE_CORPUS } from '../data/tacticsCorpus';
import { updateCalibration } from '../db/database';
import { extractUserGameBaits } from '../engine/baitGenerator';
import { sfx } from '../engine/soundHaptics';
import { extractUserGameGymPositions, type GymPoolSource } from '../engine/userGymPool';
import type {
  CorpusItem,
  FsrsCardRecord,
  GameRecord,
  MomentRecord,
  SkillProfileRecord,
  SparringPositionRecord,
  WoodpeckerSetRecord,
} from '../types';
import { WoodpeckerSprint } from './WoodpeckerSprint';
import { BaitDrill } from './gym/BaitDrill';
import { ConversionDrill } from './gym/ConversionDrill';
import { RadarDrill } from './gym/RadarDrill';
import { StoplightDrill } from './gym/StoplightDrill';
import { VizDrill } from './gym/VizDrill';

export type GymMode = 'viz' | 'radar' | 'bait' | 'convert' | 'stoplight' | 'sprint';

interface CognitiveGymProps {
  profile: SkillProfileRecord;
  games: GameRecord[];
  moments: MomentRecord[];
  sparringPositions?: SparringPositionRecord[];
  woodpeckerSets?: WoodpeckerSetRecord[];
  fsrsCards?: FsrsCardRecord[];
  targetRating?: number;
  userElo?: number | null;
  eloSource?: GameRecord['source'] | null;
  initialMode?: GymMode;
  onRefreshData: () => Promise<void>;
}

export const CognitiveGym: React.FC<CognitiveGymProps> = ({
  profile,
  games,
  moments,
  sparringPositions = [],
  woodpeckerSets = [],
  fsrsCards = [],
  targetRating = 1400,
  userElo = null,
  eloSource = null,
  initialMode,
  onRefreshData,
}) => {
  const [mode, setMode] = useState<GymMode>(initialMode ?? 'viz');

  useEffect(() => {
    if (initialMode) {
      setMode(initialMode);
    }
  }, [initialMode]);
  const [pool, setPool] = useState<CorpusItem[]>(CORE_CORPUS);
  const [poolSource, setPoolSource] = useState<GymPoolSource>('mix');
  const userPool = useMemo(() => extractUserGameGymPositions(games, moments), [games, moments]);
  const userBaits = useMemo(() => extractUserGameBaits(games, moments), [games, moments]);
  const hasUserContent = userPool.length > 0 || userBaits.length > 0;
  const effectiveSource: GymPoolSource =
    !hasUserContent && poolSource === 'my_games' ? 'library' : poolSource;

  useEffect(() => {
    let cancelled = false;
    loadLazyPuzzlePool().then((lazy) => {
      if (cancelled || lazy.length === 0) return;
      const seen = new Set(CORE_CORPUS.map((c) => c.id));
      const merged = [...CORE_CORPUS];
      for (const item of lazy) {
        if (!seen.has(item.id)) {
          merged.push(item);
          seen.add(item.id);
        }
      }
      setPool(merged);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const cycleFog = async () => {
    sfx.play('toggle');
    const order: Array<'ghost' | 'blind' | 'none'> = ['ghost', 'blind', 'none'];
    const idx = order.indexOf(profile.calibration.vizFogMode);
    await updateCalibration({ vizFogMode: order[(idx + 1) % order.length] });
    await onRefreshData();
  };

  const stepDepth = async (delta: number) => {
    const next = Math.max(3, Math.min(8, profile.calibration.vizPlyDepth + delta));
    if (next === profile.calibration.vizPlyDepth) return;
    sfx.play('toggle');
    await updateCalibration({ vizPlyDepth: next });
    await onRefreshData();
  };

  return (
    <div className="space-y-4">
      {/* Clean Kyoto Drill Switch */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap rounded-full bg-[#18201c] p-1">
          {(
            [
              { id: 'viz', label: 'Look Ahead' },
              { id: 'radar', label: 'Spot Loose' },
              { id: 'bait', label: 'Trap / Real' },
              { id: 'convert', label: 'Convert' },
              { id: 'stoplight', label: 'Stoplight' },
              { id: 'sprint', label: 'Sprint' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                if (mode !== tab.id) sfx.play('toggle');
                setMode(tab.id);
              }}
              className={`rounded-full px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                mode === tab.id
                  ? 'bg-[#7fb069] font-semibold text-[#111614]'
                  : 'text-[#c5d1c9] hover:text-[#e8ece6]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {hasUserContent && (
            <div
              role="group"
              aria-label="Gym board source"
              className="inline-flex rounded-full bg-[#18201c] p-1 text-[11px]"
            >
              {(
                [
                  { id: 'mix', label: 'Mix', title: 'Blend your games with puzzle library' },
                  {
                    id: 'my_games',
                    label: 'Mine',
                    title: `Only your games (${userPool.length + userBaits.length})`,
                  },
                  { id: 'library', label: 'Library', title: 'Built-in puzzle library only' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  title={opt.title}
                  onClick={() => {
                    if (effectiveSource !== opt.id) sfx.play('toggle');
                    setPoolSource(opt.id);
                  }}
                  className={`rounded-full px-2.5 py-1 font-medium transition cursor-pointer ${
                    effectiveSource === opt.id
                      ? 'bg-[#2a3730] text-[#e8ece6]'
                      : 'text-[#a8b5ac] hover:text-[#e8ece6]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {mode === 'viz' && (
            <>
              <div className="inline-flex items-center rounded-full bg-[#18201c] p-0.5 text-xs">
                <button
                  type="button"
                  disabled={profile.calibration.vizPlyDepth <= 3}
                  onClick={() => stepDepth(-1)}
                  aria-label="Decrease ply"
                  className="flex h-7 w-7 items-center justify-center rounded-full font-mono text-[#c5d1c9] hover:bg-[#2a3730] hover:text-[#e8ece6] disabled:opacity-35 cursor-pointer"
                >
                  −
                </button>
                <span className="px-2 font-mono text-[11px] font-semibold text-[#d4b483]">
                  {profile.calibration.vizPlyDepth} ply
                </span>
                <button
                  type="button"
                  disabled={profile.calibration.vizPlyDepth >= 8}
                  onClick={() => stepDepth(1)}
                  aria-label="Increase ply"
                  className="flex h-7 w-7 items-center justify-center rounded-full font-mono text-[#c5d1c9] hover:bg-[#2a3730] hover:text-[#e8ece6] disabled:opacity-35 cursor-pointer"
                >
                  +
                </button>
              </div>

              <button
                type="button"
                onClick={cycleFog}
                title="Cycle board veil"
                className="flex h-8 items-center gap-1.5 rounded-full bg-[#18201c] px-3 text-xs font-medium text-[#c5d1c9] transition hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
              >
                {profile.calibration.vizFogMode === 'blind' ? (
                  <EyeOff className="h-3.5 w-3.5 text-[#d4b483]" />
                ) : (
                  <Eye className="h-3.5 w-3.5 text-[#7fb069]" />
                )}
                <span>
                  Veil:{' '}
                  {profile.calibration.vizFogMode === 'ghost'
                    ? 'Blur'
                    : profile.calibration.vizFogMode === 'blind'
                      ? 'Hidden'
                      : 'Clear'}
                </span>
              </button>
            </>
          )}
        </div>
      </div>

      {mode === 'viz' && (
        <VizDrill
          libraryPool={pool}
          userPool={userPool}
          poolSource={effectiveSource}
          profile={profile}
          onRefreshData={onRefreshData}
        />
      )}
      {mode === 'radar' && (
        <RadarDrill
          libraryPool={pool}
          userPool={userPool}
          poolSource={effectiveSource}
          profile={profile}
          onRefreshData={onRefreshData}
        />
      )}
      {mode === 'bait' && (
        <BaitDrill
          libraryPool={pool}
          userPool={userPool}
          userBaits={userBaits}
          poolSource={effectiveSource}
          profile={profile}
          userElo={userElo}
          eloSource={eloSource}
          onRefreshData={onRefreshData}
        />
      )}
      {mode === 'convert' && (
        <ConversionDrill
          sparringPositions={sparringPositions}
          userElo={userElo}
          eloSource={eloSource}
          onRefreshData={onRefreshData}
        />
      )}
      {mode === 'stoplight' && (
        <StoplightDrill
          moments={moments}
          userPool={userPool}
          libraryPool={pool}
          targetRating={userElo ?? 1400}
          onRefreshData={onRefreshData}
        />
      )}
      {mode === 'sprint' && (
        <WoodpeckerSprint
          moments={moments}
          woodpeckerSets={woodpeckerSets}
          fsrsCards={fsrsCards}
          targetRating={targetRating}
          onRefreshData={onRefreshData}
        />
      )}
    </div>
  );
};
