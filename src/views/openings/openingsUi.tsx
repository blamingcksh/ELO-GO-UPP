import React, { useEffect, useRef, useState } from 'react';
import { Chess, type Square } from 'chess.js';
import type { DrawShape } from 'chessground/draw';
import type { Key } from 'chessground/types';
import { Check, ChevronDown, Info } from 'lucide-react';
import type { CompiledRepertoire } from '../../types';

export const FRIENDLY_REP_NAMES: Record<string, string> = {
  'white-e4-compact': 'White · 1.e4',
  'black-e5-two-knights-berlin': 'Black vs 1.e4 (…e5)',
  'black-d4-nimzo-qgd-ragozin': 'Black vs 1.d4 (Nimzo / QGD)',
};

export function friendlyRepName(id: string, fallback: string): string {
  return FRIENDLY_REP_NAMES[id] ?? fallback;
}

export interface PracticeOptions {
  opponentBlunders: boolean;
  showIdealSquares: boolean;
}

export const DEFAULT_PRACTICE_OPTIONS: PracticeOptions = {
  opponentBlunders: false,
  showIdealSquares: false,
};

const OPTS_STORAGE_KEY = 'elo_go_upp_opening_opts';

export function loadPracticeOptions(): PracticeOptions {
  try {
    const raw = window.localStorage.getItem(OPTS_STORAGE_KEY);
    if (!raw) return DEFAULT_PRACTICE_OPTIONS;
    const parsed = JSON.parse(raw) as Partial<PracticeOptions>;
    return {
      opponentBlunders:
        typeof parsed.opponentBlunders === 'boolean'
          ? parsed.opponentBlunders
          : DEFAULT_PRACTICE_OPTIONS.opponentBlunders,
      showIdealSquares:
        typeof parsed.showIdealSquares === 'boolean'
          ? parsed.showIdealSquares
          : DEFAULT_PRACTICE_OPTIONS.showIdealSquares,
    };
  } catch {
    return DEFAULT_PRACTICE_OPTIONS;
  }
}

export function savePracticeOptions(opts: PracticeOptions): void {
  try {
    window.localStorage.setItem(OPTS_STORAGE_KEY, JSON.stringify(opts));
  } catch {
    // ignore storage errors
  }
}

export function parseBlueprintShapes(rep: CompiledRepertoire, fen: string): DrawShape[] {
  const blueprints = rep.blueprints ?? [];
  if (blueprints.length === 0) return [];
  let chess: Chess;
  try {
    chess = new Chess(fen);
  } catch {
    return [];
  }
  const shapes: DrawShape[] = [];
  const bp = blueprints[0];
  const targetColor = rep.color === 'w' ? 'w' : 'b';
  for (const home of bp.pieceHomes.slice(0, 5)) {
    const [sym, sq] = home.split('@');
    if (!sym || !sq || sq.length !== 2) continue;
    const isWhite = sym === sym.toUpperCase();
    if ((isWhite && targetColor !== 'w') || (!isWhite && targetColor !== 'b')) continue;
    const cur = chess.get(sq as Square);
    if (cur && cur.color === targetColor && cur.type === sym.toLowerCase()) {
      shapes.push({ orig: sq as Key, brush: 'green' });
    } else {
      shapes.push({ orig: sq as Key, brush: 'yellow' });
    }
  }
  return shapes;
}

interface ToggleRowProps {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}

export const ToggleRow: React.FC<ToggleRowProps> = ({
  label,
  description,
  checked,
  onChange,
}) => (
  <button
    type="button"
    role="switch"
    aria-checked={checked}
    onClick={() => onChange(!checked)}
    className="flex w-full items-center justify-between gap-3 rounded-xl px-2.5 py-2 text-left transition hover:bg-[#212c26] cursor-pointer"
  >
    <div className="min-w-0">
      <div className="text-xs font-medium text-[#e8ece6]">{label}</div>
      {description && <div className="text-[11px] text-[#85948b]">{description}</div>}
    </div>
    <span
      className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
        checked ? 'bg-[#7fb069]' : 'bg-[#2a3730]'
      }`}
    >
      <span
        className={`inline-block h-3.5 w-3.5 rounded-full bg-[#e8ece6] shadow transition-transform ${
          checked ? 'translate-x-[18px]' : 'translate-x-[3px]'
        }`}
      />
    </span>
  </button>
);

interface InfoTooltipProps {
  text: string;
  label?: string;
}

export const InfoTooltip: React.FC<InfoTooltipProps> = ({
  text,
  label = 'More info about rating levels',
}) => {
  const [open, setOpen] = useState(false);
  const [pinned, setPinned] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open && !pinned) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setOpen(false);
        setPinned(false);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
        setPinned(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [open, pinned]);

  const visible = open || pinned;

  return (
    <span
      ref={wrapRef}
      className="relative inline-flex items-center"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={label}
        aria-expanded={visible}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onClick={() => setPinned((p) => !p)}
        className="flex h-6 w-6 items-center justify-center rounded-full text-[#85948b] transition hover:bg-[#212c26] hover:text-[#e8ece6] cursor-pointer"
      >
        <Info className="h-3.5 w-3.5" />
      </button>
      {visible && (
        <span
          role="tooltip"
          className="absolute right-0 top-full z-40 mt-2 w-72 max-w-[calc(100vw-2rem)] rounded-xl bg-[#212c26] p-3 text-xs leading-relaxed text-[#d6dfd9] shadow-2xl ring-1 ring-white/10"
        >
          {text}
        </span>
      )}
    </span>
  );
};

export interface PillOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
  dotColor?: 'w' | 'b';
}

interface PillSelectProps<T extends string> {
  ariaLabel: string;
  value: T;
  options: Array<PillOption<T>>;
  onChange: (value: T) => void;
  mono?: boolean;
  align?: 'left' | 'right';
}

export function PillSelect<T extends string>({
  ariaLabel,
  value,
  options,
  onChange,
  mono = false,
  align = 'left',
}: PillSelectProps<T>) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const active = options.find((o) => o.value === value) ?? options[0];

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    const onPointerDown = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('mousedown', onPointerDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('mousedown', onPointerDown);
    };
  }, [open]);

  return (
    <div ref={wrapRef} className="relative inline-flex">
      <button
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex h-9 items-center gap-2 rounded-full bg-[#18201c] px-3.5 text-xs text-[#e8ece6] ring-1 ring-white/10 transition hover:bg-[#212c26] focus:outline-none focus:ring-[#7fb069]/50 cursor-pointer ${
          mono ? 'font-mono font-medium' : 'font-semibold'
        }`}
      >
        {active?.dotColor && (
          <span
            className={`h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-white/25 ${
              active.dotColor === 'b' ? 'bg-[#111614]' : 'bg-[#e8ece6]'
            }`}
          />
        )}
        <span className="whitespace-nowrap">{active?.label}</span>
        {active?.hint && (
          <span className="whitespace-nowrap text-[11px] font-normal text-[#85948b]">
            {active.hint}
          </span>
        )}
        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 text-[#85948b] transition-transform ${
            open ? 'rotate-180' : ''
          }`}
        />
      </button>

      {open && (
        <div
          role="listbox"
          aria-label={ariaLabel}
          className={`absolute top-full z-40 mt-2 min-w-[12rem] rounded-2xl bg-[#212c26] p-1.5 text-xs shadow-2xl ring-1 ring-white/10 ${
            align === 'right' ? 'right-0' : 'left-0'
          }`}
        >
          {options.map((opt) => {
            const selected = opt.value === value;
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={selected}
                onClick={() => {
                  onChange(opt.value);
                  setOpen(false);
                }}
                className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition cursor-pointer ${
                  selected
                    ? 'bg-[#2a3730] font-semibold text-[#7fb069]'
                    : 'text-[#e8ece6] hover:bg-[#2a3730]'
                } ${mono ? 'font-mono' : ''}`}
              >
                <span className="inline-flex items-center gap-2 whitespace-nowrap">
                  {opt.dotColor && (
                    <span
                      className={`h-2.5 w-2.5 shrink-0 rounded-full ring-1 ring-white/25 ${
                        opt.dotColor === 'b' ? 'bg-[#111614]' : 'bg-[#e8ece6]'
                      }`}
                    />
                  )}
                  <span>{opt.label}</span>
                  {opt.hint && (
                    <span className="text-[11px] font-normal text-[#85948b]">{opt.hint}</span>
                  )}
                </span>
                {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
