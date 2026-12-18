import type { TimeControlClass, TimeControlFilter, TimePressureTag } from '../types';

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
 * Classifies per-ply time pressure based on think duration and remaining clock before moving.
 */
export function classifyTimePressure(
  thinkSeconds: number | null,
  clockRemainingSec: number | null
): TimePressureTag | undefined {
  if (clockRemainingSec !== null && clockRemainingSec <= 45) {
    return 'TIME_TROUBLE';
  }
  if (thinkSeconds !== null && thinkSeconds <= 5 && clockRemainingSec !== null && clockRemainingSec >= 180) {
    return 'IMPULSE';
  }
  if (thinkSeconds !== null) {
    return 'NORMAL';
  }
  return undefined;
}

/**
 * Computes per-ply remaining clock, think time, and time-pressure tag from a PGN.
 */
export function computePlyClockMetrics(pgn: string): PlyClockMetric[] {
  const clocks = extractPlyClocks(pgn);
  const { baseSec, incSec } = parseTimeControlHeader(pgn);

  return clocks.map((afterClock, idx) => {
    const prevClock = idx >= 2 ? clocks[idx - 2] : baseSec;
    const clockRemainingSec = prevClock ?? afterClock;
    const thinkSeconds =
      prevClock !== null && afterClock !== null
        ? Math.max(0, Math.round((prevClock + incSec - afterClock) * 10) / 10)
        : null;
    const timePressureTag = classifyTimePressure(thinkSeconds, clockRemainingSec);

    return {
      clockRemainingSec,
      thinkSeconds,
      timePressureTag,
    };
  });
}
