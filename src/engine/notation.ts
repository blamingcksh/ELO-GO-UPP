import { useSyncExternalStore } from 'react';
import { Chess, type PieceSymbol, type Square } from 'chess.js';
import type { Color, Motif } from '../types';
import { applyUciMove } from './physics';

export type NotationStyle = 'visual' | 'san';

const STORAGE_KEY = 'elo_go_upp_notation';

class NotationStore {
  private style: NotationStyle = 'visual';
  private listeners = new Set<() => void>();

  constructor() {
    try {
      if (typeof localStorage !== 'undefined') {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved === 'san' || saved === 'visual') {
          this.style = saved;
        }
      }
    } catch {
      // Ignore storage access failures (private browsing / node tests)
    }
  }

  getStyle(): NotationStyle {
    return this.style;
  }

  setStyle(next: NotationStyle): void {
    if (this.style === next) return;
    this.style = next;
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(STORAGE_KEY, next);
      }
    } catch {
      // Ignore storage failures
    }
    for (const cb of this.listeners) cb();
  }

  toggleStyle(): NotationStyle {
    const next: NotationStyle = this.style === 'visual' ? 'san' : 'visual';
    this.setStyle(next);
    return next;
  }

  subscribe(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  onStyleChange(cb: (style: NotationStyle) => void): () => void {
    const wrapped = () => cb(this.style);
    this.listeners.add(wrapped);
    cb(this.style);
    return () => {
      this.listeners.delete(wrapped);
    };
  }
}

export const notation = new NotationStore();

export function useNotationStyle(): NotationStyle {
  return useSyncExternalStore(
    (cb) => notation.subscribe(cb),
    () => notation.getStyle(),
    () => 'visual'
  );
}

export const PIECE_ICONS: Record<PieceSymbol, string> = {
  p: '♟\uFE0E',
  n: '♞\uFE0E',
  b: '♝\uFE0E',
  r: '♜\uFE0E',
  q: '♛\uFE0E',
  k: '♚\uFE0E',
};

export interface FormatMoveInput {
  piece: PieceSymbol;
  from: string;
  to: string;
  captured?: PieceSymbol;
  promotion?: PieceSymbol;
  flags?: string;
  san: string;
}

export interface FormatMoveOptions {
  style?: NotationStyle;
  inCheck?: boolean;
  isCheckmate?: boolean;
}

function inferPieceFromSan(san?: string): PieceSymbol {
  if (!san) return 'p';
  const ch = san[0];
  if (ch === 'N') return 'n';
  if (ch === 'B') return 'b';
  if (ch === 'R') return 'r';
  if (ch === 'Q') return 'q';
  if (ch === 'K' || san.startsWith('O-O')) return 'k';
  return 'p';
}

export function formatMove(mv: FormatMoveInput, opts?: FormatMoveOptions): string {
  const style = opts?.style ?? notation.getStyle();
  if (style === 'san') {
    return mv.san;
  }

  const isMate = opts?.isCheckmate ?? mv.san.endsWith('#');
  const isCheck = !isMate && (opts?.inCheck ?? mv.san.endsWith('+'));
  const suffix = isMate ? ' Mate' : isCheck ? ' Check' : '';

  if (mv.flags?.includes('q') || mv.san.startsWith('O-O-O')) {
    return `${PIECE_ICONS.k} Castle Long${suffix}`;
  }
  if (mv.flags?.includes('k') || mv.san.startsWith('O-O')) {
    return `${PIECE_ICONS.k} Castle Short${suffix}`;
  }

  const isCapture =
    Boolean(mv.captured) ||
    Boolean(mv.flags?.includes('c')) ||
    Boolean(mv.flags?.includes('e')) ||
    mv.san.includes('x');
  const arrow = isCapture ? '×' : '→';
  const promo = mv.promotion ? ` =${PIECE_ICONS[mv.promotion]}` : '';

  return `${PIECE_ICONS[mv.piece]} ${mv.from} ${arrow} ${mv.to}${promo}${suffix}`;
}

export function formatUciMove(fen: string, uci: string, style?: NotationStyle): string {
  const resolvedStyle = style ?? notation.getStyle();
  if (!uci || uci.length < 4) return uci;
  try {
    const chess = new Chess(fen);
    const mv = applyUciMove(chess, uci);
    if (!mv) return uci;
    return formatMove(mv, {
      style: resolvedStyle,
      inCheck: chess.inCheck(),
      isCheckmate: chess.isCheckmate(),
    });
  } catch {
    return uci;
  }
}

export function formatPostMoveUci(
  fenAfter: string,
  uci: string,
  san?: string,
  style?: NotationStyle
): string {
  const resolvedStyle = style ?? notation.getStyle();
  if (resolvedStyle === 'san') {
    return san || uci;
  }
  if (!uci || uci.length < 4) {
    return san || uci;
  }

  if (san?.startsWith('O-O-O')) {
    return formatMove({ piece: 'k', from: 'e1', to: 'c1', flags: 'q', san }, { style: 'visual' });
  }
  if (san?.startsWith('O-O')) {
    return formatMove({ piece: 'k', from: 'e1', to: 'g1', flags: 'k', san }, { style: 'visual' });
  }

  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const promo = (uci.length > 4 ? uci[4] : undefined) as PieceSymbol | undefined;

  let piece: PieceSymbol = promo ? 'p' : inferPieceFromSan(san);
  let flags = '';
  let inCheck = san?.endsWith('+') ?? false;
  let isCheckmate = san?.endsWith('#') ?? false;

  try {
    const afterChess = new Chess(fenAfter);
    const pieceOnTo = afterChess.get(to as Square);
    if (pieceOnTo) {
      piece = promo ? 'p' : pieceOnTo.type;
      if (piece === 'k' && from[0] === 'e' && to[0] === 'g') flags = 'k';
      else if (piece === 'k' && from[0] === 'e' && to[0] === 'c') flags = 'q';
    }
    inCheck = afterChess.inCheck();
    isCheckmate = afterChess.isCheckmate();
  } catch {
    // Keep inferred metadata if fenAfter cannot be parsed
  }

  return formatMove(
    {
      piece,
      from,
      to,
      promotion: promo,
      captured: san?.includes('x') ? 'p' : undefined,
      flags,
      san: san ?? '',
    },
    { style: 'visual', inCheck, isCheckmate }
  );
}

export function formatPvLine(
  fen: string,
  pvUci: string[],
  style?: NotationStyle,
  opts?: { maxMoves?: number }
): string {
  const resolvedStyle = style ?? notation.getStyle();
  const limit = opts?.maxMoves ?? pvUci.length;
  const slice = pvUci.slice(0, limit);
  try {
    const chess = new Chess(fen);
    const out: string[] = [];
    for (const uci of slice) {
      const mv = applyUciMove(chess, uci);
      if (!mv) break;
      out.push(
        formatMove(mv, {
          style: resolvedStyle,
          inCheck: chess.inCheck(),
          isCheckmate: chess.isCheckmate(),
        })
      );
    }
    if (out.length === 0) return slice.join(' ');
    return resolvedStyle === 'visual' ? out.join(' · ') : out.join(' ');
  } catch {
    return slice.join(' ');
  }
}

export interface FormattedSequenceStep {
  ply: number;
  moveNumber: number;
  color: Color;
  prefix: string;
  label: string;
}

export function formatMoveSequence(
  startFen: string,
  movesUci: string[],
  style?: NotationStyle
): FormattedSequenceStep[] {
  const resolvedStyle = style ?? notation.getStyle();
  const steps: FormattedSequenceStep[] = [];
  try {
    const sim = new Chess(startFen);
    for (let i = 0; i < movesUci.length; i++) {
      const moveNumber = sim.moveNumber();
      const mv = applyUciMove(sim, movesUci[i]);
      if (!mv) break;
      const prefix = mv.color === 'w' ? `${moveNumber}.` : i === 0 ? `${moveNumber}...` : '';
      steps.push({
        ply: i + 1,
        moveNumber,
        color: mv.color,
        prefix,
        label: formatMove(mv, {
          style: resolvedStyle,
          inCheck: sim.inCheck(),
          isCheckmate: sim.isCheckmate(),
        }),
      });
    }
  } catch {
    // Return partial or empty steps on invalid FEN
  }
  return steps;
}

export function formatOpeningLeakLine(
  leak: {
    movesUci: string[];
    lineSan: string;
    fen: string;
    moveNumber: number;
    topPlayedMove: { uci: string; san: string };
  },
  style?: NotationStyle
): { prefixText: string; playedMoveText: string } {
  const resolvedStyle = style ?? notation.getStyle();
  if (resolvedStyle === 'san') {
    return {
      prefixText: leak.lineSan ? `${leak.lineSan} ` : `${leak.moveNumber}. `,
      playedMoveText: leak.topPlayedMove.san,
    };
  }

  const startFen = new Chess().fen();
  const seq = formatMoveSequence(startFen, leak.movesUci, 'visual');
  let prefixText = '';
  if (seq.length > 0 && seq.length <= 3) {
    prefixText = `${seq.map((s) => s.label).join(' · ')} · `;
  } else if (seq.length > 3) {
    const tail = seq.slice(-2).map((s) => s.label).join(' · ');
    prefixText = `Move ${leak.moveNumber} · … ${tail} · `;
  } else {
    prefixText = `Move ${leak.moveNumber} · `;
  }

  return {
    prefixText,
    playedMoveText: formatUciMove(leak.fen, leak.topPlayedMove.uci, 'visual'),
  };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function localizeChessText(
  text: string,
  fen: string,
  pvUci: string[],
  style?: NotationStyle
): string {
  const resolvedStyle = style ?? notation.getStyle();
  if (resolvedStyle === 'san' || !text || pvUci.length === 0) {
    return text;
  }

  const replacements = new Map<string, string>();
  try {
    const sim = new Chess(fen);
    for (const uci of pvUci) {
      const mv = applyUciMove(sim, uci);
      if (!mv) break;
      const visual = formatMove(mv, {
        style: 'visual',
        inCheck: sim.inCheck(),
        isCheckmate: sim.isCheckmate(),
      });
      replacements.set(mv.san, visual);
      const stripped = mv.san.replace(/[+#]+$/, '');
      if (stripped && !replacements.has(stripped)) {
        replacements.set(stripped, visual);
      }
    }
  } catch {
    return text;
  }

  if (replacements.size === 0) return text;

  const keys = Array.from(replacements.keys()).sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    `(?:\\b\\d+\\.{1,3}\\s*)?(?<![A-Za-z0-9])(${keys.map(escapeRegExp).join('|')})(?![A-Za-z0-9+#=])`,
    'g'
  );

  return text.replace(pattern, (_match, sanKey: string) => replacements.get(sanKey) ?? _match);
}

const MOTIF_LABELS: Record<Motif, string> = {
  fork: 'Double attack',
  pin: 'Pinned piece',
  skewer: 'Line-up attack',
  discovered_attack: 'Reveal attack',
  deflection: 'Pull defender away',
  overloaded_defender: 'Busy defender',
  back_rank: 'Back-row trap',
  hanging_capture: 'Free piece',
  quiet_attack_setup: 'Quiet buildup',
  zwischenzug: 'In-between move',
  king_hunt: 'King chase',
  tempo_sacrifice: 'Speed sacrifice',
  endgame_technique: 'Endgame finish',
};

export function formatMotifLabel(motif: Motif): string {
  return MOTIF_LABELS[motif] ?? motif.replace(/_/g, ' ');
}

export function formatDrillTitle(title: string): string {
  return title
    .replace(/ROLE REVERSAL/gi, 'Punish Yourself')
    .replace(/MISSED PUNISHMENT/gi, 'Missed Win')
    .replace(/INITIATIVE DROP/gi, 'Keep Attacking')
    .replace(/STEELMAN DUEL/gi, 'Tough Reply')
    .replace(/Endgame Conversion/gi, 'Endgame Finish')
    .replace(/Zwischenzug/gi, 'In-Between Move')
    .replace(/Overloaded Defender/gi, 'Busy Defender');
}
