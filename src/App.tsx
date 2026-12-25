import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Brain,
  Crosshair,
  Home,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { SettingsModal } from './components/SettingsModal';
import { UpdatePrompt } from './components/UpdatePrompt';
import { DEFAULT_SKILL_PROFILE, db, ensureSkillProfile } from './db/database';
import { boardTheme, useBoardTheme } from './engine/boardTheme';
import { hashString } from './engine/hash';
import { seedCoreCorpus } from './engine/importer';
import { maiaEngine } from './engine/maiaEngine';
import { notation, useNotationStyle } from './engine/notation';
import type { OpeningLeakNode } from './engine/openingLeaks';
import { computeRapidForensics } from './engine/rapidForensics';
import { ensureOpeningProgressVersion } from './engine/openingLoader';
import {
  composeDailySession,
  loadActiveWorkout,
  saveActiveWorkout,
  type PersistedWorkoutState,
  type WorkoutDuration,
} from './engine/sessionComposer';
import { sfx } from './engine/soundHaptics';
import { stockfish, type EngineState } from './engine/stockfish';
import type {
  CustomRepertoireRecord,
  FsrsCardRecord,
  GameRecord,
  MomentRecord,
  NoveltyRecord,
  RepertoireProgressRecord,
  ReviewLogRecord,
  SkillProfileRecord,
  SparringPositionRecord,
  StructureDepthRecord,
  TrainingSessionRecord,
  WoodpeckerSetRecord,
} from './types';
import { AutopsyArena } from './views/AutopsyArena';
import { CognitiveGym, type GymMode } from './views/CognitiveGym';
import { CommandDeck, type NavTab } from './views/CommandDeck';
import { DailyWorkoutView } from './views/DailyWorkoutView';
import { IsomorphicQueue } from './views/IsomorphicQueue';
import { NoveltyForge } from './views/NoveltyForge';
import { OpeningsArena } from './views/OpeningsArena';

export function App() {
  const [tab, setTab] = useState<NavTab>('deck');
  const [engineState, setEngineState] = useState<EngineState>(stockfish.getState());
  const [engineError, setEngineError] = useState<string | undefined>(undefined);

  const [profile, setProfile] = useState<SkillProfileRecord>(DEFAULT_SKILL_PROFILE);
  const [games, setGames] = useState<GameRecord[]>([]);
  const [moments, setMoments] = useState<MomentRecord[]>([]);
  const [fsrsCards, setFsrsCards] = useState<FsrsCardRecord[]>([]);
  const [structures, setStructures] = useState<StructureDepthRecord[]>([]);
  const [novelties, setNovelties] = useState<NoveltyRecord[]>([]);
  const [sparringPositions, setSparringPositions] = useState<SparringPositionRecord[]>([]);
  const [woodpeckerSets, setWoodpeckerSets] = useState<WoodpeckerSetRecord[]>([]);
  const [repertoireProgress, setRepertoireProgress] = useState<RepertoireProgressRecord[]>([]);
  const [customRepertoires, setCustomRepertoires] = useState<CustomRepertoireRecord[]>([]);
  const [reviewLogs, setReviewLogs] = useState<ReviewLogRecord[]>([]);
  const [trainingSessions, setTrainingSessions] = useState<TrainingSessionRecord[]>([]);
  const [activeWorkoutState, setActiveWorkoutState] = useState<PersistedWorkoutState | null>(null);
  const [deckSubView, setDeckSubView] = useState<'home' | 'workout' | 'tactics'>('home');
  const [booted, setBooted] = useState(false);
  const [soundOn, setSoundOn] = useState(() => sfx.isEnabled());
  const notationStyle = useNotationStyle();
  const activeBoardTheme = useBoardTheme();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [pendingLeak, setPendingLeak] = useState<OpeningLeakNode | null>(null);
  const [reviewGameFilter, setReviewGameFilter] = useState<string | null>(null);
  const [gymInitialMode, setGymInitialMode] = useState<GymMode | undefined>(undefined);

  const refreshData = useCallback(async () => {
    await ensureOpeningProgressVersion(() => db.repertoireProgress.clear()).catch(() => false);
    const [p, g, m, f, s, n, sp, wp, repProg, custReps, logs, sessions, savedWorkout] =
      await Promise.all([
        ensureSkillProfile(),
        db.games.orderBy('playedAt').reverse().toArray(),
        db.moments.toArray(),
        db.fsrsCards.toArray(),
        db.structureDepth.toArray(),
        db.novelties.orderBy('createdAt').reverse().toArray(),
        db.sparringPositions.orderBy('createdAt').reverse().toArray(),
        db.woodpeckerSets.orderBy('updatedAt').reverse().toArray(),
        db.repertoireProgress.toArray().catch(() => [] as RepertoireProgressRecord[]),
        db.customRepertoires.toArray().catch(() => [] as CustomRepertoireRecord[]),
        db.reviewLogs.toArray().catch(() => [] as ReviewLogRecord[]),
        db.trainingSessions.toArray().catch(() => [] as TrainingSessionRecord[]),
        loadActiveWorkout(),
      ]);
    const gameTime = new Map(g.map((rec) => [rec.id, rec.playedAt]));
    const sortedMoments = [...m].sort((a, b) => {
      const gtDiff = (gameTime.get(b.gameId) ?? 0) - (gameTime.get(a.gameId) ?? 0);
      if (gtDiff !== 0) return gtDiff;
      return hashString(a.id).localeCompare(hashString(b.id));
    });
    setProfile(p);
    stockfish.setWorkerCountPref(p.calibration.engineWorkers ?? 'auto');
    setGames(g);
    setMoments(sortedMoments);
    setFsrsCards(f);
    setStructures(s.sort((a, b) => b.visits - a.visits));
    setNovelties(n);
    setSparringPositions(sp);
    setWoodpeckerSets(wp);
    setRepertoireProgress(repProg);
    setCustomRepertoires(custReps);
    setReviewLogs(logs);
    setTrainingSessions(sessions);
    setActiveWorkoutState(savedWorkout);
    setNowTick(Date.now());
  }, []);

  useEffect(() => {
    const unsubSfx = sfx.onEnabledChange(setSoundOn);
    const unsub = stockfish.onStateChange((st, msg) => {
      setEngineState(st);
      setEngineError(st === 'error' ? msg : undefined);
    });

    (async () => {
      await seedCoreCorpus();
      await refreshData();
      setBooted(true);
      stockfish.init().catch(() => undefined);
      void maiaEngine.checkCached();
    })();

    return () => {
      unsub();
      unsubSfx();
    };
  }, [refreshData]);

  const pendingMomentsCount = moments.filter((m) => !m.solved).length;
  const hasFutureDue =
    fsrsCards.some((c) => c.due > nowTick) ||
    repertoireProgress.some((r) => r.due > nowTick) ||
    sparringPositions.some((s) => typeof s.due === 'number' && s.due > nowTick);

  useEffect(() => {
    if (!hasFutureDue) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, [hasFutureDue]);

  const dueFsrsCount = fsrsCards.filter((c) => c.due <= nowTick).length;
  const openingDueCount = repertoireProgress.filter(
    (r) => r.stage === 'learning' || (r.attempts > 0 && r.due <= nowTick)
  ).length;
  const avgDna = Math.round(
    Object.values(profile.dna).reduce((sum, v) => sum + v, 0) / Object.values(profile.dna).length
  );
  const forensics = useMemo(() => computeRapidForensics(games, moments), [games, moments]);
  const targetRating = forensics.estimatedUserElo ?? avgDna;

  const navItems: Array<{
    id: NavTab;
    label: string;
    icon: typeof Home;
    badge?: number;
  }> = [
    { id: 'deck', label: 'Train', icon: Home, badge: dueFsrsCount || undefined },
    { id: 'autopsy', label: 'Review', icon: Crosshair, badge: pendingMomentsCount || undefined },
    { id: 'openings', label: 'Openings', icon: BookOpen, badge: openingDueCount || undefined },
    { id: 'gym', label: 'Drills', icon: Brain },
    { id: 'forge', label: 'Lab', icon: Sparkles },
  ];

  const handleStartWorkout = async (duration: WorkoutDuration) => {
    const steps = composeDailySession({
      duration,
      fsrsCards,
      repertoireProgress,
    });
    if (steps.length === 0) return;
    const state: PersistedWorkoutState = {
      duration,
      steps,
      currentIndex: 0,
      solvedCount: 0,
      totalMs: 0,
      consecutiveMisses: 0,
      startedAt: Date.now(),
    };
    await saveActiveWorkout(state);
    setActiveWorkoutState(state);
    setDeckSubView('workout');
    setTab('deck');
  };

  const dotColor =
    engineState === 'ready'
      ? 'bg-[#7fb069] shadow-[0_0_8px_rgba(127,176,105,0.65)]'
      : engineState === 'analyzing'
        ? 'bg-[#d4b483] animate-pulse shadow-[0_0_8px_rgba(212,180,131,0.75)]'
        : engineState === 'error'
          ? 'bg-[#d96b52]'
          : 'bg-[#85948b] animate-pulse';

  const engineTitle = engineError
    ? `${engineError} (click to retry)`
    : `Stockfish 18: ${engineState === 'analyzing' ? 'Calculating' : engineState}`;

  const retryEngine = () => {
    if (engineState !== 'error') return;
    sfx.play('toggle');
    stockfish.init().catch(() => undefined);
  };

  const handleToggleNotation = () => {
    sfx.play('toggle');
    notation.toggleStyle();
  };

  const handleToggleBoardTheme = () => {
    sfx.play('toggle');
    boardTheme.toggleTheme();
  };

  const swatchLight = activeBoardTheme === 'green' ? '#f2f4ec' : '#d8d3c5';
  const swatchDark = activeBoardTheme === 'green' ? '#6f9958' : '#6b7a6f';

  return (
    <div className="flex min-h-screen flex-col text-[#e8ece6]">
      {/* Unified Minimal Top Bar */}
      <header className="safe-top mx-auto flex w-full max-w-5xl items-center justify-between gap-3 px-4 pb-1 md:px-8">
        <div className="flex min-w-0 items-center gap-2.5">
          <button
            type="button"
            onClick={retryEngine}
            disabled={engineState !== 'error'}
            title={engineTitle}
            aria-label={engineTitle}
            className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full ${
              engineState === 'error' ? 'cursor-pointer hover:bg-[#212c26]' : 'cursor-default'
            }`}
          >
            <span className={`h-2.5 w-2.5 rounded-full ${dotColor}`} />
          </button>
          <span className="whitespace-nowrap text-[15px] font-semibold tracking-tight text-[#e8ece6]">
            ELO GO UPP
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            onClick={handleToggleBoardTheme}
            title="Switch board theme (Bamboo / Green & White)"
            aria-label="Toggle board theme"
            className="flex h-8 items-center gap-2 rounded-full bg-[#212c26] px-2.5 text-xs font-medium text-[#c5d1c9] transition hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
          >
            <span className="inline-flex h-3 w-3 overflow-hidden rounded-[3px] ring-1 ring-black/25">
              <span className="h-full w-1/2" style={{ backgroundColor: swatchLight }} />
              <span className="h-full w-1/2" style={{ backgroundColor: swatchDark }} />
            </span>
            <span className="hidden sm:inline">
              {activeBoardTheme === 'green' ? 'Green' : 'Bamboo'}
            </span>
          </button>

          <button
            type="button"
            onClick={handleToggleNotation}
            title="Move notation (Visual / SAN)"
            aria-label="Toggle move notation"
            className="flex h-8 items-center rounded-full bg-[#212c26] px-2.5 font-mono text-[11px] font-medium text-[#c5d1c9] transition hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
          >
            {notationStyle === 'visual' ? '♞\uFE0E→' : 'SAN'}
          </button>

          <button
            type="button"
            onClick={() => sfx.toggleEnabled()}
            title={soundOn ? 'Mute sound' : 'Unmute sound'}
            aria-label={soundOn ? 'Mute sound' : 'Unmute sound'}
            className="flex h-8 w-8 items-center justify-center rounded-full bg-[#212c26] text-[#c5d1c9] transition hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
          >
            {soundOn ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5 opacity-60" />}
          </button>

          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              setSettingsOpen(true);
            }}
            title="Settings"
            aria-label="Open settings"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-[#212c26] text-[#c5d1c9] transition hover:bg-[#2a3730] hover:text-[#e8ece6] cursor-pointer"
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 pt-4 pb-28 md:px-8">
        {!booted ? (
          <div className="flex h-[70vh] items-center justify-center">
            <div className="h-2.5 w-2.5 rounded-full bg-[#7fb069] animate-ping" />
          </div>
        ) : (
          <ErrorBoundary inline scopeName={navItems.find((i) => i.id === tab)?.label} resetKey={tab}>
            {tab === 'deck' && deckSubView === 'workout' && activeWorkoutState ? (
              <DailyWorkoutView
                workout={activeWorkoutState}
                fsrsCards={fsrsCards}
                repertoireProgress={repertoireProgress}
                customReps={customRepertoires}
                novelties={novelties}
                targetRating={targetRating}
                onFinish={async () => {
                  await refreshData();
                  setDeckSubView('home');
                }}
                onExit={async () => {
                  await refreshData();
                  setDeckSubView('home');
                }}
              />
            ) : tab === 'deck' && deckSubView === 'tactics' ? (
              <IsomorphicQueue
                allCards={fsrsCards}
                moments={moments}
                woodpeckerSets={woodpeckerSets}
                now={nowTick}
                blindLensMode={profile.calibration.blindLensMode ?? true}
                repeatSeconds={profile.calibration.repeatSeconds ?? 25}
                thinkLockSeconds={profile.calibration.thinkLockSeconds ?? 0}
                targetRating={targetRating}
                hideModeBar
                onBackToTrain={() => setDeckSubView('home')}
                onRefreshData={refreshData}
                onGoToAutopsy={() => setTab('autopsy')}
              />
            ) : tab === 'deck' ? (
              <CommandDeck
                profile={profile}
                games={games}
                moments={moments}
                forensics={forensics}
                noveltiesCount={novelties.length}
                pendingMomentsCount={pendingMomentsCount}
                dueFsrsCount={dueFsrsCount}
                openingDueCount={openingDueCount}
                fsrsCards={fsrsCards}
                repertoireProgress={repertoireProgress}
                sparringPositions={sparringPositions}
                reviewLogs={reviewLogs}
                trainingSessions={trainingSessions}
                activeWorkoutState={activeWorkoutState}
                structures={structures}
                onRefreshData={refreshData}
                onNavigate={setTab}
                onStartWorkout={(dur) => void handleStartWorkout(dur)}
                onResumeWorkout={() => setDeckSubView('workout')}
                onOpenTactics={() => setDeckSubView('tactics')}
                onOpenDrillMode={(mode) => {
                  setGymInitialMode(mode);
                  setTab('gym');
                }}
                onOpenLeakInOpenings={() => {
                  setTab('openings');
                }}
                onOpenLeakInLab={(leak) => {
                  setPendingLeak(leak);
                  setTab('forge');
                }}
                onOpenGameInReview={(gameId) => {
                  setReviewGameFilter(gameId);
                  setTab('autopsy');
                }}
                onOpenConvert={() => {
                  setGymInitialMode('convert');
                  setTab('gym');
                }}
              />
            ) : null}
            {tab === 'autopsy' && (
              <AutopsyArena
                moments={moments}
                games={games}
                profile={profile}
                userElo={forensics.estimatedUserElo ?? undefined}
                eloSource={forensics.eloSource}
                gameFilterId={reviewGameFilter}
                onChangeGameFilter={setReviewGameFilter}
                onRefreshData={refreshData}
                onGoToCommandDeck={() => {
                  setDeckSubView('home');
                  setTab('deck');
                }}
                onGoToRepeat={() => {
                  setDeckSubView('tactics');
                  setTab('deck');
                }}
              />
            )}
            {tab === 'fsrs' && (
              <IsomorphicQueue
                allCards={fsrsCards}
                moments={moments}
                woodpeckerSets={woodpeckerSets}
                now={nowTick}
                blindLensMode={profile.calibration.blindLensMode ?? true}
                repeatSeconds={profile.calibration.repeatSeconds ?? 25}
                thinkLockSeconds={profile.calibration.thinkLockSeconds ?? 0}
                targetRating={targetRating}
                onRefreshData={refreshData}
                onGoToAutopsy={() => setTab('autopsy')}
              />
            )}
            {tab === 'gym' && (
              <CognitiveGym
                profile={profile}
                games={games}
                moments={moments}
                sparringPositions={sparringPositions}
                woodpeckerSets={woodpeckerSets}
                fsrsCards={fsrsCards}
                targetRating={targetRating}
                userElo={forensics.estimatedUserElo}
                eloSource={forensics.eloSource}
                initialMode={gymInitialMode}
                onRefreshData={refreshData}
              />
            )}
            {tab === 'openings' && (
              <OpeningsArena
                games={games}
                novelties={novelties}
                reviewLogs={reviewLogs}
                userElo={forensics.estimatedUserElo}
                eloSource={forensics.eloSource}
                onRefreshData={refreshData}
              />
            )}
            {tab === 'forge' && (
              <NoveltyForge
                novelties={novelties}
                games={games}
                moments={moments}
                userElo={forensics.estimatedUserElo}
                eloSource={forensics.eloSource}
                pendingLeak={pendingLeak}
                onClearPendingLeak={() => setPendingLeak(null)}
                onRefreshData={refreshData}
              />
            )}
          </ErrorBoundary>
        )}
      </main>

      {/* Floating Bottom-Center Pill Dock */}
      <nav
        aria-label="Primary navigation"
        className="kyoto-dock safe-bottom fixed bottom-4 left-1/2 z-40 flex max-w-[calc(100vw-24px)] -translate-x-1/2 items-center gap-1 rounded-full p-1.5"
      >
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                if (tab !== item.id) sfx.play('toggle');
                if (item.id === 'deck') setDeckSubView('home');
                setTab(item.id);
              }}
              className={`relative flex h-10 shrink-0 items-center gap-1.5 rounded-full px-3 text-[13px] transition sm:px-4 cursor-pointer ${
                active
                  ? 'bg-[#7fb069] font-semibold text-[#111614]'
                  : 'font-medium text-[#a8b5ac] hover:bg-white/5 hover:text-[#e8ece6]'
              }`}
            >
              <Icon className="h-4 w-4 shrink-0" />
              <span className={active ? 'inline' : 'hidden sm:inline'}>{item.label}</span>
              {item.badge !== undefined && (
                <span
                  className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none font-semibold ${
                    active
                      ? 'bg-[#111614]/20 text-[#111614]'
                      : 'bg-[#e8ece6]/14 text-[#e8ece6]'
                  }`}
                >
                  {item.badge}
                </span>
              )}
            </button>
          );
        })}
      </nav>

      <SettingsModal
        open={settingsOpen}
        profile={profile}
        gamesCount={games.length}
        momentsCount={moments.length}
        fsrsCount={fsrsCards.length}
        woodpeckerBoardsCount={woodpeckerSets.reduce((sum, s) => sum + s.items.length, 0)}
        legacyGamesCount={games.filter((g) => g.analyzed && g.analysisVersion !== 2).length}
        onClose={() => setSettingsOpen(false)}
        onRefreshData={refreshData}
      />

      <UpdatePrompt />
    </div>
  );
}

export default App;
