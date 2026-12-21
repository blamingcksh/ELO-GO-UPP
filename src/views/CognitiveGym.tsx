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
  GameRecord,
  MomentRecord,
  SkillProfileRecord,
  SparringPositionRecord,
} from '../types';
import { BaitDrill } from './gym/BaitDrill';
import { ConversionDrill } from './gym/ConversionDrill';
import { RadarDrill } from './gym/RadarDrill';
import { StoplightDrill } from './gym/StoplightDrill';
import { VizDrill } from './gym/VizDrill';

export type GymMode = 'viz' | 'radar' | 'bait' | 'convert' | 'stoplight';

interface CognitiveGymProps {
  profile: SkillProfileRecord;
  games: GameRecord[];
  moments: MomentRecord[];
  sparringPositions?: SparringPositionRecord[];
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
    <div className="space-y-5">
      {/* Mode Switch */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="inline-flex flex-wrap rounded-sm border border-[#c8a15a]/20 bg-[#16110d] p-0.5">
          {(
            [
              { id: 'viz', label: `Look Ahead · ${profile.calibration.vizPlyDepth}` },
              { id: 'radar', label: `Spot Loose · ${profile.calibration.radarSeconds}s` },
              { id: 'bait', label: `Trap or Real · ${profile.calibration.baitSeconds}s` },
              {
                id: 'convert',
                label:
                  sparringPositions.length > 0
                    ? `Convert · ${sparringPositions.length}`
                    : 'Convert',
              },
              { id: 'stoplight', label: 'Stoplight' },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                if (mode !== tab.id) sfx.play('toggle');
                setMode(tab.id);
              }}
              className={`rounded-xs px-3 py-1.5 text-xs font-medium transition cursor-pointer ${
                mode === tab.id
                  ? 'bg-[#2a2018] text-[#f4ead8]'
                  : 'text-[#8c7b67] hover:text-[#dfd2bc]'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasUserContent && (
            <div
              role="group"
              aria-label="Gym board source"
              className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#16110d] p-0.5 text-[11px]"
            >
              {(
                [
                  {
                    id: 'mix',
                    label: 'Mix',
                    title: 'Blend your uploaded games (~1 in 3) with the 1,552-puzzle library',
                  },
                  {
                    id: 'my_games',
                    label: 'My Games',
                    title: `Only positions from your uploaded games (${userPool.length + userBaits.length} ready)`,
                  },
                  {
                    id: 'library',
                    label: 'Library',
                    title: 'Built-in 1,552-puzzle library only',
                  },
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
                  className={`rounded-xs px-2.5 py-1 font-medium transition cursor-pointer ${
                    effectiveSource === opt.id
                      ? 'bg-[#2a2018] text-[#dfbe7a]'
                      : 'text-[#8c7b67] hover:text-[#dfd2bc]'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          )}

          {mode === 'viz' && (
            <>
              <div className="inline-flex items-center rounded-sm border border-[#c8a15a]/20 bg-[#1b1511] text-xs">
                <button
                  type="button"
                  disabled={profile.calibration.vizPlyDepth <= 3}
                  onClick={() => stepDepth(-1)}
                  aria-label="Decrease steps"
                  className="px-2 py-1 font-mono text-[#b7a690] hover:text-[#dfbe7a] disabled:opacity-35 cursor-pointer"
                >
                  -
                </button>
                <span className="px-1.5 font-mono text-[11px] text-[#dfbe7a]">
                  {profile.calibration.vizPlyDepth} steps
                </span>
                <button
                  type="button"
                  disabled={profile.calibration.vizPlyDepth >= 8}
                  onClick={() => stepDepth(1)}
                  aria-label="Increase steps"
                  className="px-2 py-1 font-mono text-[#b7a690] hover:text-[#dfbe7a] disabled:opacity-35 cursor-pointer"
                >
                  +
                </button>
              </div>

              <button
                type="button"
                onClick={cycleFog}
                title="Tap to cycle veil"
                className="flex items-center gap-1.5 rounded-sm border border-[#c8a15a]/25 bg-[#1b1511] px-3 py-1.5 text-xs font-medium text-[#dfbe7a] transition hover:border-[#c8a15a]/55 cursor-pointer"
              >
                {profile.calibration.vizFogMode === 'blind' ? (
                  <EyeOff className="h-3.5 w-3.5" />
                ) : (
                  <Eye className="h-3.5 w-3.5" />
                )}
                <span>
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
    </div>
  );
};
