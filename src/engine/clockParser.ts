import type { Color, TimeControlClass, TimeControlFilter, TimePressureTag } from '../types';

export interface ParsedTimeControl {
  raw?: string;
  baseSec: number | null;
  incSec: number;
}

export interface PlyClockMetric {
  clockRemainingSec: number | null;
  thinkSeconds: number | null;
  timePressureTag?: TimePressureTag;
}

/**
 * Parses clock strings like "0:09:58", "0:09:58.4", "09:58", or "09:58.5" into seconds.
 */
export function parseClockToSeconds(raw: string): number | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  const parts = cleaned.split(':');
  if (parts.length < 2 || parts.length > 3) return null;

  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null;

  let total = 0;
  if (parts.length === 3) {
    total = nums[0] * 3600 + nums[1] * 60 + nums[2];
  } else {
    total = nums[0] * 60 + nums[1];
  }
  return Math.round(total * 10) / 10;
}

/**
 * Parses PGN [TimeControl "..."] header into base seconds and increment seconds.
 */
export function parseTimeControlHeader(pgn: string): ParsedTimeControl {
  const match = pgn.match(/\[TimeControl\s+"([^"]+)"\]/i);
  if (!match) {
    return { baseSec: null, incSec: 0 };
  }
  const raw = match[1].trim();
  if (!raw || raw === '-' || raw === '?') {
    return { raw, baseSec: null, incSec: 0 };
  }

  // Daily / correspondence like "1/86400"
  if (raw.includes('/')) {
    const segs = raw.split('/');
    const sec = parseInt(segs[1] ?? '', 10);
    return {
      raw,
      baseSec: Number.isFinite(sec) ? sec : 86400,
      incSec: 0,
    };
  }

  const [basePart, incPart] = raw.split('+');
  const baseSec = Number(basePart);
  const incSec = incPart !== undefined ? Number(incPart) : 0;
  if (!Number.isFinite(baseSec) || baseSec < 0) {
    return { raw, baseSec: null, incSec: 0 };
  }
  return {
    raw,
    baseSec,
    incSec: Number.isFinite(incSec) && incSec >= 0 ? incSec : 0,
  };
}

/**
 * Classifies a game's speed using API speed hint or PGN [TimeControl] header.
 */
export function classifyTimeControl(pgn: string, speedHint?: string): TimeControlClass {
  if (speedHint) {
    const s = speedHint.trim().toLowerCase();
    if (s === 'bullet' || s === 'ultrabullet') return 'bullet';
    if (s === 'blitz') return 'blitz';
    if (s === 'rapid') return 'rapid';
    if (s === 'classical' || s === 'daily' || s === 'correspondence') return 'classical';
  }

  const { baseSec, incSec } = parseTimeControlHeader(pgn);
  if (baseSec === null) return 'unknown';

  const est = baseSec + 40 * incSec;
  if (est < 180) return 'bullet';
  if (est < 600) return 'blitz';
  if (est < 1800) return 'rapid';
  return 'classical';
}

/**
 * Checks whether a classified time control matches the user's sync filter.
 */
export function matchesTimeControlFilter(
  tc: TimeControlClass,
  filter: TimeControlFilter = 'all'
): boolean {
  if (filter === 'all') return true;
  if (filter === 'rapid_plus') return tc === 'rapid' || tc === 'classical';
  return tc === 'blitz' || tc === 'rapid' || tc === 'classical';
}

/**
 * Extracts `[%clk ...]` remaining clock seconds aligned by 0-based mainline ply index.
 */
export function extractPlyClocks(pgn: string): Array<number | null> {
  // Strip header tag lines cleanly
  const bodyLines: string[] = [];
  for (const line of pgn.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) continue;
    // Strip semicolon rest-of-line comments outside braces if any
    bodyLines.push(line);
  }
  const movetext = bodyLines.join('\n');

  const clocks: Array<number | null> = [];
  let i = 0;
  const n = movetext.length;
  let varDepth = 0;

  while (i < n) {
    const ch = movetext[i];

    // Skip whitespace
    if (/\s/.test(ch)) {
      i++;
      continue;
    }

    // Parenthetical variation
    if (ch === '(') {
      varDepth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (varDepth > 0) varDepth--;
      i++;
      continue;
    }

    // Brace comment {...}
    if (ch === '{') {
      const closeIdx = movetext.indexOf('}', i + 1);
      const end = closeIdx === -1 ? n : closeIdx;
      if (varDepth === 0 && clocks.length > 0) {
        const comment = movetext.slice(i + 1, end);
        const clkMatch = comment.match(/\[%clk\s+([0-9:.]+)\]/i);
        if (clkMatch) {
          const sec = parseClockToSeconds(clkMatch[1]);
          if (sec !== null && clocks[clocks.length - 1] === null) {
            clocks[clocks.length - 1] = sec;
          }
        }
      }
      i = closeIdx === -1 ? n : closeIdx + 1;
      continue;
    }

    // Semicolon line comment
    if (ch === ';') {
      const nl = movetext.indexOf('\n', i + 1);
      i = nl === -1 ? n : nl + 1;
      continue;
    }

    // Read token
    let end = i;
    while (end < n && !/[\s(){};]/.test(movetext[end])) {
      end++;
    }
    const token = movetext.slice(i, end);
    i = end;

    if (varDepth > 0 || !token) continue;

    // Skip move numbers (e.g. "1.", "1...", "12.")
    if (/^\d+\.+$/.test(token)) continue;
    // Strip leading move number glued to SAN (e.g. "1.e4" or "1...e5")
    const sanCandidate = token.replace(/^\d+\.+/, '');
    if (!sanCandidate) continue;
    // Skip NAGs ($1, $14)
    if (/^\$\d+$/.test(sanCandidate)) continue;
    // Skip game termination markers
    if (
      sanCandidate === '1-0' ||
      sanCandidate === '0-1' ||
      sanCandidate === '1/2-1/2' ||
      sanCandidate === '*'
    ) {
      continue;
    }

    // Mainline move token
    clocks.push(null);
  }

  return clocks;
}

/**
 * Classifies per-ply time pressure relative to the game's base time and increment.
 */
export function classifyTimePressure(
  thinkSeconds: number | null,
  clockRemainingSec: number | null,
  tc?: ParsedTimeControl
): TimePressureTag | undefined {
  const base = tc?.baseSec ?? null;
  const inc = tc?.incSec ?? 0;

  const timeTroubleThreshold =
    base === null
      ? 45
      : inc > 0
        ? Math.max(20, Math.min(60, Math.max(base * 0.1, inc * 3)))
        : Math.max(10, Math.min(60, base * 0.1));

  if (clockRemainingSec !== null && clockRemainingSec <= timeTroubleThreshold) {
    return 'TIME_TROUBLE';
  }

  const overthinkMinClock = base !== null ? Math.min(60, base * 0.25) : 60;
  if (
    thinkSeconds !== null &&
    clockRemainingSec !== null &&
    clockRemainingSec >= overthinkMinClock &&
    thinkSeconds > clockRemainingSec * 0.2 &&
    thinkSeconds >= 25
  ) {
    return 'OVERTHINK';
  }

  const impulseMaxThink = inc > 0 ? Math.max(4, Math.min(6, inc * 0.5)) : 5;
  const impulseMinClock = base !== null ? Math.max(30, base * 0.35) : 180;
  if (
    thinkSeconds !== null &&
    thinkSeconds <= impulseMaxThink &&
    clockRemainingSec !== null &&
    clockRemainingSec >= impulseMinClock
  ) {
    return 'IMPULSE';
  }

  if (thinkSeconds !== null) {
    return 'NORMAL';
  }
  return undefined;
}

/**
 * Computes per-ply remaining clock, think time, and relative time-pressure tag from a PGN.
 */
export function computePlyClockMetrics(pgn: string): PlyClockMetric[] {
  const clocks = extractPlyClocks(pgn);
  const tc = parseTimeControlHeader(pgn);
  const { baseSec, incSec } = tc;

  return clocks.map((afterClock, idx) => {
    const prevClock = idx >= 2 ? clocks[idx - 2] : baseSec;
    const clockRemainingSec = prevClock ?? afterClock;
    const thinkSeconds =
      prevClock !== null && afterClock !== null
        ? Math.max(0, Math.round((prevClock + incSec - afterClock) * 10) / 10)
        : null;
    const timePressureTag = classifyTimePressure(thinkSeconds, clockRemainingSec, tc);

    return {
      clockRemainingSec,
      thinkSeconds,
      timePressureTag,
    };
  });
}

export interface GameClockSummary {
  move15ClockPct: number | null;
  baseSec: number | null;
  incSec: number;
  overthinkPlies: number[];
}

/**
 * Summarizes Move-15 clock health and non-opening OVERTHINK (>20% remaining clock) user plies.
 */
export function computeGameClockSummary(pgn: string, userColor: Color): GameClockSummary {
  const tc = parseTimeControlHeader(pgn);
  const metrics = computePlyClockMetrics(pgn);
  const userParity = userColor === 'w' ? 0 : 1;

  let move15ClockPct: number | null = null;
  if (tc.baseSec && tc.baseSec > 0 && metrics.length >= 28) {
    const candidatePlies = userColor === 'w' ? [28, 30, 26] : [29, 27, 31];
    for (const p of candidatePlies) {
      const m = metrics[p];
      if (m && m.clockRemainingSec !== null) {
        const rawPct = Math.round((m.clockRemainingSec / tc.baseSec) * 100);
        move15ClockPct = Math.max(0, Math.min(120, rawPct));
        break;
      }
    }
  }

  const overthinkPlies: number[] = [];
  for (let ply = 10; ply < metrics.length; ply++) {
    if (ply % 2 !== userParity) continue;
    if (metrics[ply]?.timePressureTag === 'OVERTHINK') {
      overthinkPlies.push(ply);
    }
  }

  // Sort longest thinks first so surgical MultiPV=2 checks focus on the biggest drains
  overthinkPlies.sort(
    (a, b) => (metrics[b]?.thinkSeconds ?? 0) - (metrics[a]?.thinkSeconds ?? 0)
  );

  return {
    move15ClockPct,
    baseSec: tc.baseSec,
    incSec: tc.incSec,
    overthinkPlies,
  };
}
