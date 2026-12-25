import React from 'react';
import { sfx } from '../engine/soundHaptics';

export const MAIA_ELO_OPTIONS = [1100, 1200, 1300, 1400, 1500, 1600, 1700, 1800, 1900] as const;

export const STOCKFISH_ELO_OPTIONS: Array<number | 'max'> = [
  800,
  1000,
  1200,
  1350,
  1500,
  1650,
  1800,
  2000,
  2200,
  2400,
  2600,
  'max',
];

export function closestSfPreset(target: number): number {
  const numeric = STOCKFISH_ELO_OPTIONS.filter((v): v is number => typeof v === 'number');
  return numeric.reduce((best, cur) =>
    Math.abs(cur - target) < Math.abs(best - target) ? cur : best
  );
}

interface EngineOpponentControlProps {
  engine: 'maia' | 'stockfish';
  maiaReady: boolean;
  maiaElo: number;
  sfElo: number | 'max';
  disableMaia?: boolean;
  onChangeEngine: (next: 'maia' | 'stockfish') => void;
  onChangeMaiaElo: (elo: number) => void;
  onChangeSfElo: (elo: number | 'max') => void;
}

export const EngineOpponentControl: React.FC<EngineOpponentControlProps> = ({
  engine,
  maiaReady,
  maiaElo,
  sfElo,
  disableMaia = false,
  onChangeEngine,
  onChangeMaiaElo,
  onChangeSfElo,
}) => {
  const showMaiaToggle = maiaReady && !disableMaia;
  const usingMaia = showMaiaToggle && engine === 'maia';

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {showMaiaToggle && (
        <div className="inline-flex rounded-full bg-[#18201c] p-0.5 text-[11px]">
          <button
            type="button"
            onClick={() => {
              if (engine !== 'stockfish') sfx.play('toggle');
              onChangeEngine('stockfish');
            }}
            className={`rounded-full px-2.5 py-1 font-medium transition cursor-pointer ${
              engine === 'stockfish' ? 'bg-[#2a3730] text-[#e8ece6]' : 'text-[#a8b5ac]'
            }`}
          >
            Stockfish
          </button>
          <button
            type="button"
            onClick={() => {
              if (engine !== 'maia') sfx.play('toggle');
              onChangeEngine('maia');
            }}
            className={`rounded-full px-2.5 py-1 font-medium transition cursor-pointer ${
              engine === 'maia' ? 'bg-[#7fb069] font-semibold text-[#111614]' : 'text-[#a8b5ac]'
            }`}
          >
            Maia
          </button>
        </div>
      )}

      {usingMaia ? (
        <select
          value={maiaElo}
          onChange={(e) => {
            sfx.play('toggle');
            onChangeMaiaElo(Number(e.target.value));
          }}
          aria-label="Maia opponent Elo"
          title="Maia-2 Elo (Lichess scale: ~1500 ≈ ~1250 Chess.com)"
          className="h-8 rounded-full bg-[#18201c] px-2.5 font-mono text-[11px] font-semibold text-[#d4b483] outline-none ring-1 ring-white/10 transition hover:bg-[#2a3730] focus:ring-[#d4b483]/50 cursor-pointer"
        >
          {MAIA_ELO_OPTIONS.map((elo) => (
            <option key={elo} value={elo} className="bg-[#18201c] text-[#e8ece6]">
              {elo}
            </option>
          ))}
        </select>
      ) : (
        <select
          value={sfElo}
          onChange={(e) => {
            sfx.play('toggle');
            const val = e.target.value;
            onChangeSfElo(val === 'max' ? 'max' : Number(val));
          }}
          aria-label="Stockfish opponent Elo"
          title="Stockfish opponent strength"
          className="h-8 rounded-full bg-[#18201c] px-2.5 font-mono text-[11px] font-semibold text-[#d4b483] outline-none ring-1 ring-white/10 transition hover:bg-[#2a3730] focus:ring-[#d4b483]/50 cursor-pointer"
        >
          {STOCKFISH_ELO_OPTIONS.map((elo) => (
            <option key={elo} value={elo} className="bg-[#18201c] text-[#e8ece6]">
              {elo === 'max' ? 'Max' : elo}
            </option>
          ))}
        </select>
      )}
    </div>
  );
};
