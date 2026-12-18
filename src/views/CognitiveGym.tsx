import React, { useEffect, useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';
import { loadLazyPuzzlePool } from '../data/puzzlePool';
import { CORE_CORPUS } from '../data/tacticsCorpus';
import { updateCalibration } from '../db/database';
import { sfx } from '../engine/soundHaptics';
import type { CorpusItem, SkillProfileRecord } from '../types';
import { BaitDrill } from './gym/BaitDrill';
import { RadarDrill } from './gym/RadarDrill';
import { VizDrill } from './gym/VizDrill';

type GymMode = 'viz' | 'radar' | 'bait';

interface CognitiveGymProps {
  profile: SkillProfileRecord;
  onRefreshData: () => Promise<void>;
}

export const CognitiveGym: React.FC<CognitiveGymProps> = ({ profile, onRefreshData }) => {
  const [mode, setMode] = useState<GymMode>('viz');
  const [pool, setPool] = useState<CorpusItem[]>(CORE_CORPUS);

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
        <div className="inline-flex rounded-sm border border-[#c8a15a]/20 bg-[#16110d] p-0.5">
          {(
            [
              { id: 'viz', label: `Look Ahead · ${profile.calibration.vizPlyDepth}` },
              { id: 'radar', label: `Spot Loose · ${profile.calibration.radarSeconds}s` },
              { id: 'bait', label: `Trap or Real · ${profile.calibration.baitSeconds}s` },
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

        {mode === 'viz' && (
          <div className="flex items-center gap-2">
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
          </div>
        )}
      </div>

      {mode === 'viz' && <VizDrill pool={pool} profile={profile} onRefreshData={onRefreshData} />}
      {mode === 'radar' && <RadarDrill pool={pool} profile={profile} onRefreshData={onRefreshData} />}
      {mode === 'bait' && <BaitDrill profile={profile} onRefreshData={onRefreshData} />}
    </div>
  );
};
