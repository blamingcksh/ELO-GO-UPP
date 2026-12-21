import { Chess } from 'chess.js';
import { db } from '../db/database';
import { CORE_CORPUS } from '../data/tacticsCorpus';
import { SAMPLE_GAMES } from '../data/sampleGames';
import type {
  Color,
  GameRecord,
  GameTermination,
  TimeControlClass,
  TimeControlFilter,
} from '../types';
import {
  classifyTimeControl,
  matchesTimeControlFilter,
  parseTimeControlHeader,
} from './clockParser';
import { hashString } from './hash';
import {
  computePawnStructureHash,
  createChessFromPgnStart,
  isStandardChessPgn,
} from './physics';

export interface SyncResult {
  fetched: number;
  toMine: GameRecord[];
  skippedExisting: number;
  skippedAborts: number;
}

export interface SyncOptions {
  limit?: number;
  onlyNew?: boolean;
  timeControlFilter?: TimeControlFilter;
  signal?: AbortSignal;
}

export async function seedCoreCorpus(): Promise<void> {
  if (typeof db.corpus.filter === 'function') {
    const validIds = new Set(CORE_CORPUS.map((c) => c.id));
    await db.corpus.filter((c) => c.source === 'core' && !validIds.has(c.id)).delete();
  }
  await db.corpus.bulkPut(CORE_CORPUS);
}

function parseElo(raw: string | number | undefined): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 100 && raw <= 3600) {
    return Math.round(raw);
  }
  if (typeof raw === 'string') {
    const parsed = parseInt(raw.trim(), 10);
    if (Number.isFinite(parsed) && parsed >= 100 && parsed <= 3600) {
      return parsed;
    }
  }
  return undefined;
}

export function classifyTermination(
  rawTermination?: string,
  statusHint?: string,
  result?: string
): GameTermination {
  const combined = `${rawTermination ?? ''} ${statusHint ?? ''}`.trim().toLowerCase();
  if (
    combined.includes('time forfeit') ||
    combined.includes('outoftime') ||
    combined.includes('timeout') ||
    combined.includes('won on time')
  ) {
    return 'time_forfeit';
  }
  if (combined.includes('checkmate') || /\bmate\b/.test(combined)) {
    return 'checkmate';
  }
  if (combined.includes('resign')) {
    return 'resign';
  }
  if (combined.includes('abandoned')) {
    return 'abandoned';
  }
  if (
    combined.includes('draw') ||
    combined.includes('stalemate') ||
    combined.includes('agreed') ||
    combined.includes('repetition') ||
    combined.includes('insufficient') ||
    combined.includes('50move') ||
    result === '1/2-1/2'
  ) {
    return 'draw';
  }
  return 'unknown';
}

function parseUtcPlayedAt(headers: Record<string, string | undefined>): number | undefined {
  const dateStr = headers.UTCDate ?? headers.Date;
  if (!dateStr || dateStr.includes('?')) return undefined;
  const isoDate = dateStr.trim().replace(/\./g, '-');
  const timeStr =
    headers.UTCTime && !headers.UTCTime.includes('?') ? headers.UTCTime.trim() : '00:00:00';
  const ts = Date.parse(`${isoDate}T${timeStr}Z`);
  return Number.isFinite(ts) ? ts : undefined;
}

function extractStructureFromPgn(pgn: string): {
  structureHash: string;
  plyCount: number;
  white: string;
  black: string;
  result: string;
  movesKey: string;
  timeControl: TimeControlClass;
  rawTimeControl?: string;
  openingName?: string;
  whiteElo?: number;
  blackElo?: number;
  termination: GameTermination;
  rawTermination?: string;
  playedAt?: number;
} {
  const chess = new Chess();
  chess.loadPgn(pgn);
  const headers = chess.getHeaders();
  const history = chess.history({ verbose: true });

  const sim = createChessFromPgnStart(pgn);
  const targetPly = Math.min(history.length, 12);
  for (let i = 0; i < targetPly; i++) {
    sim.move(history[i]);
  }

  const cleanHeader = (val: string | undefined, fallback: string) =>
    !val || val.trim() === '' || val.trim() === '?' ? fallback : val.trim();

  const tcParsed = parseTimeControlHeader(pgn);
  const rawOpening = headers.Opening && headers.Opening !== '?' ? headers.Opening.trim() : undefined;
  const rawEco = headers.ECO && headers.ECO !== '?' ? headers.ECO.trim() : undefined;
  const result = headers.Result || '*';
  const rawTermination =
    headers.Termination && headers.Termination !== '?' ? headers.Termination.trim() : undefined;

  return {
    structureHash: computePawnStructureHash(sim.fen()),
    plyCount: history.length,
    white: cleanHeader(headers.White, 'White'),
    black: cleanHeader(headers.Black, 'Black'),
    result,
    movesKey: history.map((m) => m.san).join(' '),
    timeControl: classifyTimeControl(pgn),
    rawTimeControl: tcParsed.raw,
    openingName: rawOpening ?? rawEco,
    whiteElo: parseElo(headers.WhiteElo),
    blackElo: parseElo(headers.BlackElo),
    termination: classifyTermination(rawTermination, undefined, result),
    rawTermination,
    playedAt: parseUtcPlayedAt(headers),
  };
}

async function upsertIfNew(
  rec: GameRecord,
  forceRequeue = false
): Promise<{ queued: GameRecord | null; skippedExisting: boolean }> {
  const existing = await db.games.get(rec.id);
  if (existing?.analyzed && !forceRequeue) {
    return { queued: null, skippedExisting: true };
  }
  if (existing && !existing.analyzed && !forceRequeue) {
    return { queued: existing, skippedExisting: false };
  }
  await db.games.put(rec);
  return { queued: rec, skippedExisting: false };
}

export async function importSampleGames(): Promise<SyncResult> {
  const toMine: GameRecord[] = [];
  let skippedExisting = 0;

  for (const s of SAMPLE_GAMES) {
    const meta = extractStructureFromPgn(s.pgn);
    const rec: GameRecord = {
      id: s.id,
      source: 'sample',
      pgn: s.pgn,
      white: s.white,
      black: s.black,
      userColor: s.userColor,
      result: s.result,
      playedAt: Date.now(),
      analyzed: false,
      structureHash: meta.structureHash,
      summary: s.description,
      timeControl: meta.timeControl,
      rawTimeControl: meta.rawTimeControl,
    };
    const res = await upsertIfNew(rec, false);
    if (res.skippedExisting) skippedExisting++;
    else if (res.queued) toMine.push(res.queued);
  }

  // If all sample games were already mined, allow explicit re-mine of sample pack
  if (toMine.length === 0 && skippedExisting === SAMPLE_GAMES.length) {
    skippedExisting = 0;
    for (const s of SAMPLE_GAMES) {
      const meta = extractStructureFromPgn(s.pgn);
      const rec: GameRecord = {
        id: s.id,
        source: 'sample',
        pgn: s.pgn,
        white: s.white,
        black: s.black,
        userColor: s.userColor,
        result: s.result,
        playedAt: Date.now(),
        analyzed: false,
        structureHash: meta.structureHash,
        summary: s.description,
        timeControl: meta.timeControl,
        rawTimeControl: meta.rawTimeControl,
      };
      const res = await upsertIfNew(rec, true);
      if (res.queued) toMine.push(res.queued);
    }
  }

  return {
    fetched: SAMPLE_GAMES.length,
    toMine,
    skippedExisting,
    skippedAborts: 0,
  };
}

export async function importFromPgnText(
  rawPgn: string,
  userColorHint?: Color
): Promise<SyncResult> {
  const chunks = rawPgn
    .trim()
    .split(/(?=\[Event\s)/g)
    .map((c) => c.trim())
    .filter(Boolean);

  if (chunks.length === 0) {
    throw new Error('No valid PGN data found.');
  }

  const toMine: GameRecord[] = [];
  let skippedExisting = 0;
  let skippedAborts = 0;

  for (let i = 0; i < chunks.length; i++) {
    const pgn = chunks[i];
    let meta: ReturnType<typeof extractStructureFromPgn>;
    try {
      meta = extractStructureFromPgn(pgn);
    } catch {
      skippedAborts++;
      continue;
    }

    if (meta.plyCount < 6) {
      skippedAborts++;
      continue;
    }

    const stableId = `pgn-${hashString(`${meta.white}|${meta.black}|${meta.movesKey}`)}`;
    const userColor = userColorHint ?? 'w';
    const rec: GameRecord = {
      id: stableId,
      source: 'pgn',
      pgn,
      white: meta.white,
      black: meta.black,
      userColor,
      result: meta.result,
      playedAt: meta.playedAt ?? Date.now() - i * 1000,
      analyzed: false,
      structureHash: meta.structureHash,
      summary: `${meta.white} vs ${meta.black} (${Math.ceil(meta.plyCount / 2)} moves)`,
      timeControl: meta.timeControl,
      rawTimeControl: meta.rawTimeControl,
      openingName: meta.openingName,
      userElo: userColor === 'w' ? meta.whiteElo : meta.blackElo,
      oppElo: userColor === 'w' ? meta.blackElo : meta.whiteElo,
      termination: meta.termination,
    };

    const res = await upsertIfNew(rec);
    if (res.skippedExisting) skippedExisting++;
    else if (res.queued) toMine.push(res.queued);
  }

  if (chunks.length > 0 && toMine.length === 0 && skippedExisting === 0) {
    throw new Error('PGNs had fewer than 6 plies or failed to parse.');
  }

  return {
    fetched: chunks.length,
    toMine,
    skippedExisting,
    skippedAborts,
  };
}

export async function importFromLichess(
  username: string,
  opts: SyncOptions = {}
): Promise<SyncResult> {
  const cleanUser = username.trim();
  if (!cleanUser) throw new Error('Enter a Lichess username.');

  const limit = opts.limit ?? 5;
  const onlyNew = opts.onlyNew ?? false;
  const timeControlFilter = opts.timeControlFilter ?? 'all';
  const fetchMax = Math.min(50, (onlyNew || timeControlFilter !== 'all' ? 30 : limit) + 8);
  const perfParam =
    timeControlFilter === 'rapid_plus'
      ? '&perfType=rapid,classical'
      : timeControlFilter === 'blitz_plus'
        ? '&perfType=blitz,rapid,classical'
        : '';

  const url = `https://lichess.org/api/games/user/${encodeURIComponent(cleanUser)}?max=${fetchMax}&pgnInJson=true&moves=true&clocks=true&opening=true${perfParam}`;
  const res = await fetch(url, {
    headers: { Accept: 'application/x-ndjson' },
    signal: opts.signal,
  });
  if (res.status === 429) {
    throw new Error('Lichess rate limit reached. Wait a few seconds and retry.');
  }
  if (!res.ok) {
    throw new Error(`Lichess API error (${res.status}). Check username.`);
  }
  const text = await res.text();
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    throw new Error(`No recent games found for Lichess user "${cleanUser}".`);
  }

  const toMine: GameRecord[] = [];
  let skippedExisting = 0;
  let skippedAborts = 0;
  let validChecked = 0;

  for (const line of lines) {
    if (onlyNew ? toMine.length >= limit : validChecked >= limit) break;

    const data = JSON.parse(line) as {
      id: string;
      pgn?: string;
      speed?: string;
      variant?: string;
      status?: string;
      opening?: { name?: string };
      createdAt?: number;
      players?: {
        white?: { user?: { name?: string }; rating?: number };
        black?: { user?: { name?: string }; rating?: number };
      };
    };
    if (!data.pgn) {
      skippedAborts++;
      continue;
    }
    if ((data.variant && data.variant !== 'standard') || !isStandardChessPgn(data.pgn)) {
      skippedAborts++;
      continue;
    }

    let meta: ReturnType<typeof extractStructureFromPgn>;
    try {
      meta = extractStructureFromPgn(data.pgn);
    } catch {
      skippedAborts++;
      continue;
    }
    if (meta.plyCount < 6) {
      skippedAborts++;
      continue;
    }

    const tc = classifyTimeControl(data.pgn, data.speed);
    if (!matchesTimeControlFilter(tc, timeControlFilter)) {
      continue;
    }

    validChecked++;
    const whiteName = data.players?.white?.user?.name ?? meta.white;
    const blackName = data.players?.black?.user?.name ?? meta.black;
    const userColor: Color =
      blackName.toLowerCase() === cleanUser.toLowerCase() ? 'b' : 'w';

    const whiteElo = parseElo(data.players?.white?.rating) ?? meta.whiteElo;
    const blackElo = parseElo(data.players?.black?.rating) ?? meta.blackElo;
    const termination = classifyTermination(meta.rawTermination, data.status, meta.result);

    const rec: GameRecord = {
      id: `lichess-${data.id}`,
      source: 'lichess',
      pgn: data.pgn,
      white: whiteName,
      black: blackName,
      userColor,
      result: meta.result,
      playedAt: data.createdAt ?? meta.playedAt ?? Date.now(),
      analyzed: false,
      structureHash: meta.structureHash,
      summary: `Lichess ${whiteName} vs ${blackName} (${Math.ceil(meta.plyCount / 2)} moves)`,
      timeControl: tc,
      rawTimeControl: meta.rawTimeControl,
      openingName: data.opening?.name ?? meta.openingName,
      userElo: userColor === 'w' ? whiteElo : blackElo,
      oppElo: userColor === 'w' ? blackElo : whiteElo,
      termination,
    };

    const up = await upsertIfNew(rec);
    if (up.skippedExisting) skippedExisting++;
    else if (up.queued) toMine.push(up.queued);
  }

  if (validChecked === 0 && skippedAborts === 0 && lines.length > 0 && timeControlFilter !== 'all') {
    throw new Error(
      `No recent ${timeControlFilter === 'rapid_plus' ? 'Rapid/Classical' : 'Blitz+'} games found for "${cleanUser}".`
    );
  }

  return {
    fetched: validChecked,
    toMine,
    skippedExisting,
    skippedAborts,
  };
}

export async function importFromChessCom(
  username: string,
  opts: SyncOptions = {}
): Promise<SyncResult> {
  const cleanUser = username.trim().toLowerCase();
  if (!cleanUser) throw new Error('Enter a Chess.com username.');

  const limit = opts.limit ?? 5;
  const onlyNew = opts.onlyNew ?? false;
  const timeControlFilter = opts.timeControlFilter ?? 'all';

  const archivesRes = await fetch(
    `https://api.chess.com/pub/player/${encodeURIComponent(cleanUser)}/games/archives`,
    { signal: opts.signal }
  );
  if (archivesRes.status === 429) {
    throw new Error('Chess.com rate limit reached. Wait a few seconds and retry.');
  }
  if (!archivesRes.ok) {
    throw new Error(`Chess.com API error (${archivesRes.status}). Check username.`);
  }
  const archivesData = (await archivesRes.json()) as { archives?: string[] };
  const archives = archivesData.archives ?? [];
  if (archives.length === 0) {
    throw new Error(`No Chess.com game archives found for "${cleanUser}".`);
  }

  const toMine: GameRecord[] = [];
  let skippedExisting = 0;
  let skippedAborts = 0;
  let validChecked = 0;

  // Walk backwards across up to 3 latest monthly archives to avoid 1st-of-month empty rollover
  const startArchiveIdx = archives.length - 1;
  const minArchiveIdx = Math.max(0, archives.length - 3);

  for (let aIdx = startArchiveIdx; aIdx >= minArchiveIdx; aIdx--) {
    if (onlyNew ? toMine.length >= limit : validChecked >= limit) break;

    const gamesRes = await fetch(archives[aIdx], { signal: opts.signal });
    if (gamesRes.status === 429) {
      throw new Error('Chess.com rate limit reached. Wait a few seconds and retry.');
    }
    if (!gamesRes.ok) continue;

    const gamesData = (await gamesRes.json()) as {
      games?: Array<{
        uuid?: string;
        url?: string;
        pgn?: string;
        rules?: string;
        time_class?: string;
        end_time?: number;
        white?: { username?: string; rating?: number; result?: string };
        black?: { username?: string; rating?: number; result?: string };
      }>;
    };

    const archiveGames = [...(gamesData.games ?? [])].reverse();
    for (const g of archiveGames) {
      if (onlyNew ? toMine.length >= limit : validChecked >= limit) break;
      if (!g.pgn) {
        skippedAborts++;
        continue;
      }
      if ((g.rules && g.rules !== 'chess') || !isStandardChessPgn(g.pgn)) {
        skippedAborts++;
        continue;
      }

      let meta: ReturnType<typeof extractStructureFromPgn>;
      try {
        meta = extractStructureFromPgn(g.pgn);
      } catch {
        skippedAborts++;
        continue;
      }

      if (meta.plyCount < 6) {
        skippedAborts++;
        continue;
      }

      const tc = classifyTimeControl(g.pgn, g.time_class);
      if (!matchesTimeControlFilter(tc, timeControlFilter)) {
        continue;
      }

      validChecked++;
      const whiteName = g.white?.username ?? meta.white;
      const blackName = g.black?.username ?? meta.black;
      const userColor: Color = blackName.toLowerCase() === cleanUser ? 'b' : 'w';
      const stableId = `chesscom-${g.uuid ?? hashString(`${g.end_time ?? ''}|${whiteName}|${blackName}|${meta.movesKey}`)}`;

      const whiteElo = parseElo(g.white?.rating) ?? meta.whiteElo;
      const blackElo = parseElo(g.black?.rating) ?? meta.blackElo;
      const statusHint = `${g.white?.result ?? ''} ${g.black?.result ?? ''}`.trim();
      const termination = classifyTermination(meta.rawTermination, statusHint, meta.result);

      const rec: GameRecord = {
        id: stableId,
        source: 'chesscom',
        pgn: g.pgn,
        white: whiteName,
        black: blackName,
        userColor,
        result: meta.result,
        playedAt: (g.end_time ?? 0) * 1000 || meta.playedAt || Date.now(),
        analyzed: false,
        structureHash: meta.structureHash,
        summary: `Chess.com ${whiteName} vs ${blackName} (${Math.ceil(meta.plyCount / 2)} moves)`,
        timeControl: tc,
        rawTimeControl: meta.rawTimeControl,
        openingName: meta.openingName,
        userElo: userColor === 'w' ? whiteElo : blackElo,
        oppElo: userColor === 'w' ? blackElo : whiteElo,
        termination,
      };

      const up = await upsertIfNew(rec);
      if (up.skippedExisting) skippedExisting++;
      else if (up.queued) toMine.push(up.queued);
    }
  }

  if (validChecked === 0 && skippedAborts === 0) {
    if (timeControlFilter !== 'all') {
      throw new Error(
        `No recent ${timeControlFilter === 'rapid_plus' ? 'Rapid/Classical' : 'Blitz+'} games found for "${cleanUser}".`
      );
    }
    throw new Error(`No recent PGN games found for "${cleanUser}".`);
  }

  return {
    fetched: validChecked,
    toMine,
    skippedExisting,
    skippedAborts,
  };
}
