import { db } from '../db/database';
import type {
  FsrsCardRecord,
  MiningMode,
  MomentRecord,
  PrecomputedBranchMap,
  PrecomputedLine,
  WoodpeckerSetRecord,
} from '../types';
import { extractFingerprint } from './isomorphism';
import { classifyMaiaMomentInsight, normalizeEloForMaia } from './maiaAdapter';
import { maiaEngine } from './maiaEngine';
import {
  MINING_PRESETS,
  dissectPositionDeep,
  mineGamesDeepAutopsy,
} from './miner';
import { normalizeEngineFen } from './positionCache';
import { getPoolConcurrency, stockfish, type PoolAnalyzeHandle } from './stockfish';

export interface ReanalyzeProgress {
  phase: 'games' | 'moments' | 'fsrs' | 'woodpecker';
  current: number;
  total: number;
  pct: number;
  status: string;
}

export interface ReanalyzeSummary {
  gamesUpdated: number;
  momentsUpdated: number;
  fsrsCardsUpdated: number;
  woodpeckerBoardsUpdated: number;
}

interface DissectedEntry {
  depth: number;
  bestPvUci: string[];
  precomputedLines: PrecomputedLine[];
  precomputedBranches: PrecomputedBranchMap;
}

function splitChunks<T>(items: T[], maxChunks: number): T[][] {
  if (items.length === 0) return [];
  const count = Math.max(1, Math.min(maxChunks, items.length));
  const chunks: T[][] = [];
  const base = Math.floor(items.length / count);
  let rem = items.length % count;
  let offset = 0;
  for (let i = 0; i < count; i++) {
    const size = base + (rem > 0 ? 1 : 0);
    if (rem > 0) rem--;
    chunks.push(items.slice(offset, offset + size));
    offset += size;
  }
  return chunks.filter((c) => c.length > 0);
}

async function runPoolChunks<T>(
  chunks: Array<(slot: PoolAnalyzeHandle) => Promise<T>>,
  signal?: AbortSignal
): Promise<T[]> {
  if (chunks.length === 0) return [];
  if (typeof stockfish.runParallelChunks === 'function') {
    return stockfish.runParallelChunks(chunks, signal);
  }
  const slot: PoolAnalyzeHandle = {
    analyze: (fen, opts) => stockfish.analyze(fen, opts),
  };
  const out: T[] = [];
  for (const chunk of chunks) {
    if (signal?.aborted) throw new DOMException('Re-analysis cancelled', 'AbortError');
    out.push(await chunk(slot));
  }
  return out;
}

/**
 * Re-runs deep MultiPV Stockfish (+ Maia-2 when ready) across ALL stored user data:
 * 1. All stored games & their Review moments (+ sparing positions)
 * 2. Any orphan Review moments whose parent game is missing or under-depth
 * 3. All Repeat (FSRS) cards (reusing freshly mined game moments or dissecting directly)
 * 4. All Woodpecker Sprint set boards
 * Preserves all user progress: solved/attempts/due/failureMode, FSRS schedules/stages, and Woodpecker cycles.
 */
export async function reanalyzeAllStoredData(
  mode: MiningMode = 'fast',
  onProgress?: (p: ReanalyzeProgress) => void,
  signal?: AbortSignal
): Promise<ReanalyzeSummary> {
  if (signal?.aborted) {
    throw new DOMException('Re-analysis cancelled', 'AbortError');
  }

  await stockfish.init();
  await stockfish.setChess960(false);
  const preset = MINING_PRESETS[mode];
  const poolWidth = typeof stockfish.runParallelChunks === 'function' ? getPoolConcurrency() : 1;

  const [allGames, initialMoments, allFsrsCards, allWoodpeckerSets] = await Promise.all([
    db.games.toArray(),
    db.moments.toArray(),
    db.fsrsCards.toArray(),
    db.woodpeckerSets.toArray(),
  ]);

  const totalSteps =
    Math.max(1, allGames.length) +
    Math.max(0, initialMoments.length) +
    Math.max(0, allFsrsCards.length) +
    allWoodpeckerSets.reduce((acc, s) => acc + s.items.length, 0);

  let completedWeight = 0;
  const pct = (bonus = 0) =>
    Math.min(99, Math.round(((completedWeight + bonus) / Math.max(1, totalSteps)) * 100));

  let gamesUpdated = 0;
  let momentsUpdated = 0;
  let fsrsCardsUpdated = 0;
  let woodpeckerBoardsUpdated = 0;

  // --- Phase 1: Re-mine all stored games ---
  if (allGames.length > 0) {
    const mined = await mineGamesDeepAutopsy(
      allGames,
      (mp) => {
        const gameFrac = mp.gameIndex - 1 + mp.ply / Math.max(1, mp.totalPlies);
        onProgress?.({
          phase: 'games',
          current: mp.gameIndex,
          total: allGames.length,
          pct: pct(gameFrac),
          status: mp.status,
        });
      },
      mode,
      signal
    );
    gamesUpdated = allGames.length;
    momentsUpdated += mined.length;
    completedWeight += allGames.length;
  }

  if (signal?.aborted) {
    throw new DOMException('Re-analysis cancelled', 'AbortError');
  }

  // Reload freshly updated moments and index by ID and normalized FEN
  const latestMoments = await db.moments.toArray();
  const momentById = new Map<string, MomentRecord>();
  const dissectedByNormFen = new Map<string, DissectedEntry>();

  for (const m of latestMoments) {
    momentById.set(m.id, m);
    if (m.precomputedLines && m.precomputedLines.length > 0 && (m.analysisDepth ?? 0) >= preset.refineDepth - 1) {
      dissectedByNormFen.set(normalizeEngineFen(m.fen), {
        depth: m.analysisDepth ?? m.precomputedLines[0].depth,
        bestPvUci: m.bestPvUci,
        precomputedLines: m.precomputedLines,
        precomputedBranches: m.precomputedBranches ?? {},
      });
    }
  }

  // --- Phase 2: Dissect any orphan or under-depth Review moments ---
  const gameIdSet = new Set(allGames.map((g) => g.id));
  const orphanMoments = latestMoments.filter(
    (m) =>
      !gameIdSet.has(m.gameId) ||
      !m.precomputedLines?.length ||
      (m.analysisDepth ?? 0) < preset.refineDepth - 2
  );

  const elos = allGames
    .map((g) => g.userElo)
    .filter((v): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 300)
    .sort((a, b) => a - b);
  const medianGameElo = elos.length > 0 ? elos[Math.floor(elos.length / 2)] : null;
  const eloSource = allGames.find((g) => g.source === 'chesscom' || g.source === 'lichess')?.source ?? null;
  const orphanMaiaElo = normalizeEloForMaia(medianGameElo, eloSource);

  if (orphanMoments.length > 0) {
    const maiaAvailable = typeof maiaEngine?.isReady === 'function' && maiaEngine.isReady();
    let done = 0;
    const chunks = splitChunks(orphanMoments, poolWidth);

    await runPoolChunks(
      chunks.map((chunk) => async (slot) => {
        for (const m of chunk) {
          if (signal?.aborted) throw new DOMException('Re-analysis cancelled', 'AbortError');
          const normFen = normalizeEngineFen(m.fen);
          let dissected = dissectedByNormFen.get(normFen);
          if (!dissected) {
            dissected = await dissectPositionDeep(m.fen, {
              mode,
              isSteelman: m.lens === 'STEELMAN_DUEL',
              signal,
              slot,
            });
            if (dissected.precomputedLines.length > 0) {
              dissectedByNormFen.set(normFen, dissected);
            }
          }

          let maiaInsight = m.maiaInsight;
          if (maiaAvailable && !maiaInsight && dissected.bestPvUci.length > 0) {
            try {
              const activePred = await maiaEngine.predict(m.fen, orphanMaiaElo, orphanMaiaElo);
              const playedPred =
                m.lens === 'ROLE_REVERSAL' && m.fenBefore
                  ? await maiaEngine.predict(m.fenBefore, orphanMaiaElo, orphanMaiaElo)
                  : null;
              if (activePred) {
                maiaInsight = classifyMaiaMomentInsight({
                  elo: orphanMaiaElo,
                  bestUci: dissected.bestPvUci[0],
                  playedUci: m.lens === 'STEELMAN_DUEL' || !m.userPlayedUci ? undefined : m.userPlayedUci,
                  activeMoves: activePred.moves,
                  playedContextMoves: playedPred?.moves,
                  topEngineLines: dissected.precomputedLines,
                });
              }
            } catch {
              // keep previous insight if Maia fails
            }
          }

          const updated: MomentRecord = {
            ...m,
            bestPvUci: dissected.bestPvUci.length > 0 ? dissected.bestPvUci : m.bestPvUci,
            fingerprint:
              dissected.bestPvUci.length > 0
                ? extractFingerprint(m.fen, dissected.bestPvUci)
                : m.fingerprint,
            analysisDepth: dissected.depth,
            precomputedLines: dissected.precomputedLines,
            ...(Object.keys(dissected.precomputedBranches).length > 0
              ? { precomputedBranches: dissected.precomputedBranches }
              : {}),
            ...(maiaInsight ? { maiaInsight } : {}),
          };
          await db.moments.put(updated);
          momentById.set(updated.id, updated);
          momentsUpdated++;
          done++;
          onProgress?.({
            phase: 'moments',
            current: done,
            total: orphanMoments.length,
            pct: pct(done),
            status: `Review moments · ${done}/${orphanMoments.length}`,
          });
        }
      }),
      signal
    );
  }
  completedWeight += initialMoments.length;

  if (signal?.aborted) {
    throw new DOMException('Re-analysis cancelled', 'AbortError');
  }

  // --- Phase 3: Refresh all Repeat (FSRS) cards ---
  if (allFsrsCards.length > 0) {
    let done = 0;
    const chunks = splitChunks(allFsrsCards, poolWidth);

    await runPoolChunks(
      chunks.map((chunk) => async (slot) => {
        for (const card of chunk) {
          if (signal?.aborted) throw new DOMException('Re-analysis cancelled', 'AbortError');

          const normFen = normalizeEngineFen(card.originFen);
          const linkedMoment = momentById.get(card.originMomentId);
          let dissected: DissectedEntry | undefined;

          if (
            linkedMoment &&
            normalizeEngineFen(linkedMoment.fen) === normFen &&
            linkedMoment.precomputedLines?.length
          ) {
            dissected = {
              depth: linkedMoment.analysisDepth ?? linkedMoment.precomputedLines[0].depth,
              bestPvUci: linkedMoment.bestPvUci,
              precomputedLines: linkedMoment.precomputedLines,
              precomputedBranches: linkedMoment.precomputedBranches ?? {},
            };
          } else {
            dissected = dissectedByNormFen.get(normFen);
          }

          if (!dissected) {
            dissected = await dissectPositionDeep(card.originFen, { mode, signal, slot });
            if (dissected.precomputedLines.length > 0) {
              dissectedByNormFen.set(normFen, dissected);
            }
          }

          const nextPv = dissected.bestPvUci.length > 0 ? dissected.bestPvUci : card.originPvUci;
          const updatedCard: FsrsCardRecord = {
            ...card,
            originPvUci: nextPv,
            fingerprint:
              dissected.bestPvUci.length > 0
                ? extractFingerprint(card.originFen, nextPv)
                : card.fingerprint,
            analysisDepth: dissected.depth,
            precomputedLines: dissected.precomputedLines,
            ...(Object.keys(dissected.precomputedBranches).length > 0
              ? { precomputedBranches: dissected.precomputedBranches }
              : {}),
          };
          await db.fsrsCards.put(updatedCard);

          // Sync corresponding user_mined corpus entry if present
          if (typeof db.corpus?.get === 'function' && typeof db.corpus?.put === 'function') {
            const minedId = `mined-${card.originMomentId}`;
            const existingCorpus = await db.corpus.get(minedId);
            if (existingCorpus && existingCorpus.source === 'user_mined') {
              await db.corpus.put({
                ...existingCorpus,
                pvUci: nextPv,
                fingerprint: updatedCard.fingerprint,
                motifs: updatedCard.fingerprint.motifs,
              });
            }
          }

          fsrsCardsUpdated++;
          done++;
          onProgress?.({
            phase: 'fsrs',
            current: done,
            total: allFsrsCards.length,
            pct: pct(done),
            status: `Repeat cards · ${done}/${allFsrsCards.length}`,
          });
        }
      }),
      signal
    );
  }
  completedWeight += allFsrsCards.length;

  if (signal?.aborted) {
    throw new DOMException('Re-analysis cancelled', 'AbortError');
  }

  // --- Phase 4: Refresh all Woodpecker Sprint sets ---
  const totalWpBoards = allWoodpeckerSets.reduce((acc, s) => acc + s.items.length, 0);
  if (totalWpBoards > 0) {
    let done = 0;
    for (const wpSet of allWoodpeckerSets) {
      if (signal?.aborted) throw new DOMException('Re-analysis cancelled', 'AbortError');
      const uniqueFens = Array.from(
        new Set(wpSet.items.map((item) => item.fen).filter((f) => !dissectedByNormFen.has(normalizeEngineFen(f))))
      );

      if (uniqueFens.length > 0) {
        const fenChunks = splitChunks(uniqueFens, poolWidth);
        await runPoolChunks(
          fenChunks.map((chunk) => async (slot) => {
            for (const f of chunk) {
              if (signal?.aborted) throw new DOMException('Re-analysis cancelled', 'AbortError');
              const d = await dissectPositionDeep(f, { mode, signal, slot });
              if (d.precomputedLines.length > 0) {
                dissectedByNormFen.set(normalizeEngineFen(f), d);
              }
              done++;
              onProgress?.({
                phase: 'woodpecker',
                current: Math.min(done, totalWpBoards),
                total: totalWpBoards,
                pct: pct(Math.min(done, totalWpBoards)),
                status: `Sprint boards · ${Math.min(done, totalWpBoards)}/${totalWpBoards}`,
              });
            }
          }),
          signal
        );
      }

      const nextItems = wpSet.items.map((item) => {
        const d = dissectedByNormFen.get(normalizeEngineFen(item.fen));
        if (!d) return item;
        return {
          ...item,
          pvUci: d.bestPvUci.length > 0 ? d.bestPvUci.slice(0, 6) : item.pvUci,
          analysisDepth: d.depth,
          precomputedLines: d.precomputedLines,
          ...(Object.keys(d.precomputedBranches).length > 0
            ? { precomputedBranches: d.precomputedBranches }
            : {}),
        };
      });

      const updatedSet: WoodpeckerSetRecord = {
        ...wpSet,
        items: nextItems,
        updatedAt: Date.now(),
      };
      await db.woodpeckerSets.put(updatedSet);
      woodpeckerBoardsUpdated += nextItems.length;
      done = Math.max(done, woodpeckerBoardsUpdated);
      onProgress?.({
        phase: 'woodpecker',
        current: woodpeckerBoardsUpdated,
        total: totalWpBoards,
        pct: pct(woodpeckerBoardsUpdated),
        status: `Sprint boards · ${woodpeckerBoardsUpdated}/${totalWpBoards}`,
      });
    }
  }

  onProgress?.({
    phase: 'woodpecker',
    current: totalWpBoards,
    total: totalWpBoards,
    pct: 100,
    status: 'All data updated',
  });

  return {
    gamesUpdated,
    momentsUpdated,
    fsrsCardsUpdated,
    woodpeckerBoardsUpdated,
  };
}
