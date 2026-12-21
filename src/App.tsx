import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Brain,
  Crosshair,
  Home,
  Layers,
  SlidersHorizontal,
  Sparkles,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { SettingsModal } from './components/SettingsModal';
import { UpdatePrompt } from './components/UpdatePrompt';
import { DEFAULT_SKILL_PROFILE, db, ensureSkillProfile } from './db/database';
import { hashString } from './engine/hash';
import { seedCoreCorpus } from './engine/importer';
import { maiaEngine } from './engine/maiaEngine';
import { notation, useNotationStyle } from './engine/notation';
import type { OpeningLeakNode } from './engine/openingLeaks';
import { computeRapidForensics } from './engine/rapidForensics';
import { sfx } from './engine/soundHaptics';
import { stockfish, type EngineState } from './engine/stockfish';
import type {
  FsrsCardRecord,
  GameRecord,
  MomentRecord,
  NoveltyRecord,
  SkillProfileRecord,
  SparringPositionRecord,
  StructureDepthRecord,
  WoodpeckerSetRecord,
} from './types';
import { AutopsyArena } from './views/AutopsyArena';
import { CognitiveGym, type GymMode } from './views/CognitiveGym';
import { CommandDeck, type NavTab } from './views/CommandDeck';
import { IsomorphicQueue } from './views/IsomorphicQueue';
import { NoveltyForge } from './views/NoveltyForge';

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
  const [booted, setBooted] = useState(false);
  const [soundOn, setSoundOn] = useState(() => sfx.isEnabled());
  const notationStyle = useNotationStyle();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [pendingLeak, setPendingLeak] = useState<OpeningLeakNode | null>(null);
  const [reviewGameFilter, setReviewGameFilter] = useState<string | null>(null);
  const [gymInitialMode, setGymInitialMode] = useState<GymMode | undefined>(undefined);

  const refreshData = useCallback(async () => {
    const [p, g, m, f, s, n, sp, wp] = await Promise.all([
      ensureSkillProfile(),
      db.games.orderBy('playedAt').reverse().toArray(),
      db.moments.toArray(),
      db.fsrsCards.toArray(),
      db.structureDepth.toArray(),
      db.novelties.orderBy('createdAt').reverse().toArray(),
      db.sparringPositions.orderBy('createdAt').reverse().toArray(),
      db.woodpeckerSets.orderBy('updatedAt').reverse().toArray(),
    ]);
    const gameTime = new Map(g.map((rec) => [rec.id, rec.playedAt]));
    const sortedMoments = [...m].sort((a, b) => {
      const gtDiff = (gameTime.get(b.gameId) ?? 0) - (gameTime.get(a.gameId) ?? 0);
      if (gtDiff !== 0) return gtDiff;
      return hashString(a.id).localeCompare(hashString(b.id));
    });
    setProfile(p);
    setGames(g);
    setMoments(sortedMoments);
    setFsrsCards(f);
    setStructures(s.sort((a, b) => b.visits - a.visits));
    setNovelties(n);
    setSparringPositions(sp);
    setWoodpeckerSets(wp);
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
  const hasFutureFsrs = fsrsCards.some((c) => c.due > nowTick);

  useEffect(() => {
    if (!hasFutureFsrs) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 5000);
    return () => window.clearInterval(id);
  }, [hasFutureFsrs]);

  const dueFsrsCount = fsrsCards.filter((c) => c.due <= nowTick).length;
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
    { id: 'deck', label: 'Home', icon: Home },
    { id: 'autopsy', label: 'Review', icon: Crosshair, badge: pendingMomentsCount || undefined },
    { id: 'fsrs', label: 'Repeat', icon: Layers, badge: dueFsrsCount || undefined },
    { id: 'gym', label: 'Gym', icon: Brain },
    { id: 'forge', label: 'Lab', icon: Sparkles },
  ];

  const dotColor =
    engineState === 'ready'
      ? 'bg-[#69a37e] shadow-[0_0_8px_rgba(105,163,126,0.65)]'
      : engineState === 'analyzing'
        ? 'bg-[#c8a15a] animate-pulse shadow-[0_0_8px_rgba(200,161,90,0.75)]'
        : engineState === 'error'
          ? 'bg-[#a6342f]'
          : 'bg-[#8f7e6a] animate-pulse';

  const engineLabel =
    engineState === 'analyzing'
      ? 'Calculating'
      : engineState === 'error'
        ? 'Engine Error'
        : engineState;

  const retryEngine = () => {
    if (engineState !== 'error') return;
    sfx.play('toggle');
    stockfish.init().catch(() => undefined);
  };

  const handleToggleNotation = () => {
    sfx.play('toggle');
    notation.toggleStyle();
  };

  return (
    <div className="vienna-grain min-h-screen text-[#eae0ce] lg:flex">
      {/* Desktop Vienna Walnut Rail */}
      <aside className="safe-top hidden lg:sticky lg:top-0 lg:flex lg:h-screen lg:w-48 lg:shrink-0 lg:flex-col lg:justify-between border-r border-[#c8a15a]/15 bg-[#16110d]/95 px-3 pb-6">
        <div>
          <div className="mb-8 border-b border-[#c8a15a]/15 px-2.5 pb-4">
            <div className="flex items-center gap-2.5">
              <img
                src={`${import.meta.env.BASE_URL}icon-192.png`}
                alt="ELO GO UPP"
                className="h-7 w-7 rounded-sm border border-[#c8a15a]/35 object-cover shadow-sm"
              />
              <span className="font-serif text-lg font-semibold tracking-wide text-[#f4ead8]">
                ELO GO UPP
              </span>
            </div>
          </div>

          <nav className="flex flex-col gap-1">
            {navItems.map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => {
                    if (tab !== item.id) sfx.play('toggle');
                    setTab(item.id);
                  }}
                  className={`relative flex items-center justify-between rounded-sm px-3 py-2.5 text-sm transition cursor-pointer ${
                    active
                      ? 'bg-[#241c16] text-[#f4ead8] font-medium'
                      : 'text-[#9e8f7b] hover:bg-[#1d1611] hover:text-[#dfd2bc]'
                  }`}
                >
                  {active && (
                    <span className="absolute inset-y-1.5 left-0 w-[2px] bg-[#c8a15a]" />
                  )}
                  <span className="flex items-center gap-3">
                    <Icon className={`h-4 w-4 ${active ? 'text-[#c8a15a]' : 'text-[#756756]'}`} />
                    {item.label}
                  </span>
                  {item.badge !== undefined && (
                    <span className="rounded-sm border border-[#a6342f]/40 bg-[#a6342f]/20 px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#e58982]">
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>
        </div>

        <div className="space-y-2.5 border-t border-[#c8a15a]/12 px-2 pt-3 text-xs text-[#8a7a67]">
          <div
            role="group"
            aria-label="Move notation"
            className="grid grid-cols-2 rounded-sm border border-[#c8a15a]/20 bg-[#120e0b] p-0.5 text-[11px]"
          >
            <button
              type="button"
              onClick={() => {
                if (notationStyle !== 'visual') {
                  sfx.play('toggle');
                  notation.setStyle('visual');
                }
              }}
              title="Visual notation (♞ g1 → f3)"
              className={`rounded-xs px-2 py-1 font-medium transition cursor-pointer ${
                notationStyle === 'visual'
                  ? 'bg-[#2a2018] text-[#dfbe7a]'
                  : 'text-[#8a7a67] hover:text-[#dfd2bc]'
              }`}
            >
              Visual ♞&#xFE0E;→
            </button>
            <button
              type="button"
              onClick={() => {
                if (notationStyle !== 'san') {
                  sfx.play('toggle');
                  notation.setStyle('san');
                }
              }}
              title="Classic notation (Nf3)"
              className={`rounded-xs px-2 py-1 font-mono font-medium transition cursor-pointer ${
                notationStyle === 'san'
                  ? 'bg-[#2a2018] text-[#dfbe7a]'
                  : 'text-[#8a7a67] hover:text-[#dfd2bc]'
              }`}
            >
              SAN
            </button>
          </div>

          <div className="flex items-center justify-between">
            <button
              type="button"
              onClick={retryEngine}
              disabled={engineState !== 'error'}
              title={engineError ? `${engineError} (click to retry)` : `Stockfish 18 WASM: ${engineState}`}
              className={`flex items-center gap-2 ${
                engineState === 'error' ? 'text-[#e58982] hover:underline cursor-pointer' : 'cursor-default'
              }`}
            >
              <span className={`h-2 w-2 rounded-full ${dotColor}`} />
              <span className="capitalize">{engineLabel}</span>
            </button>
            <div className="flex items-center gap-0.5">
              <button
                type="button"
                onClick={() => {
                  sfx.play('toggle');
                  setSettingsOpen(true);
                }}
                title="Settings"
                aria-label="Open settings"
                className="rounded-sm p-1 text-[#8a7a67] transition hover:text-[#dfbe7a] cursor-pointer"
              >
                <SlidersHorizontal className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => sfx.toggleEnabled()}
                title={soundOn ? 'Mute sound & haptics' : 'Enable sound & haptics'}
                aria-label={soundOn ? 'Mute sound' : 'Unmute sound'}
                className="rounded-sm p-1 text-[#8a7a67] transition hover:text-[#dfbe7a] cursor-pointer"
              >
                {soundOn ? <Volume2 className="h-3.5 w-3.5" /> : <VolumeX className="h-3.5 w-3.5 opacity-55" />}
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* Mobile Compact Header */}
      <header className="safe-top sticky top-0 z-30 flex items-center justify-between border-b border-[#c8a15a]/15 bg-[#16110d]/95 px-4 pb-2.5 backdrop-blur-md lg:hidden">
        <div className="flex items-center gap-2">
          <img
            src={`${import.meta.env.BASE_URL}icon-192.png`}
            alt="ELO GO UPP"
            className="h-6 w-6 rounded-sm border border-[#c8a15a]/35 object-cover"
          />
          <span className="font-serif text-base font-semibold tracking-wide text-[#f4ead8]">
            ELO GO UPP
          </span>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={retryEngine}
            disabled={engineState !== 'error'}
            title={engineError ? `${engineError} (tap to retry)` : `Stockfish 18: ${engineState}`}
            className="flex items-center gap-1.5 text-[11px] text-[#8a7a67]"
          >
            <span className={`h-2 w-2 rounded-full ${dotColor}`} />
            <span className={`capitalize ${engineState === 'error' ? 'text-[#e58982]' : ''}`}>
              {engineLabel}
            </span>
          </button>
          <button
            type="button"
            onClick={handleToggleNotation}
            title="Switch move notation (Visual / SAN)"
            aria-label="Toggle move notation"
            className="rounded-sm border border-[#c8a15a]/25 bg-[#1b1511] px-2 py-0.5 font-mono text-[11px] font-medium text-[#dfbe7a] transition hover:border-[#c8a15a]/55 cursor-pointer"
          >
            {notationStyle === 'visual' ? '♞\uFE0E→' : 'SAN'}
          </button>
          <button
            type="button"
            onClick={() => {
              sfx.play('toggle');
              setSettingsOpen(true);
            }}
            aria-label="Open settings"
            className="rounded-sm p-1 text-[#8a7a67] hover:text-[#dfbe7a] cursor-pointer"
          >
            <SlidersHorizontal className="h-4 w-4" />
          </button>
          <button
            type="button"
            onClick={() => sfx.toggleEnabled()}
            aria-label={soundOn ? 'Mute sound' : 'Unmute sound'}
            className="rounded-sm p-1 text-[#8a7a67] hover:text-[#dfbe7a] cursor-pointer"
          >
            {soundOn ? <Volume2 className="h-4 w-4" /> : <VolumeX className="h-4 w-4 opacity-55" />}
          </button>
        </div>
      </header>

      {/* Main Salon Table */}
      <main className="mx-auto w-full max-w-5xl flex-1 px-4 pt-4 pb-28 md:px-8 lg:pt-8 lg:pb-8">
        {!booted ? (
          <div className="flex h-[70vh] items-center justify-center">
            <div className="h-2 w-2 rounded-full bg-[#c8a15a] animate-ping" />
          </div>
        ) : (
          <ErrorBoundary inline scopeName={navItems.find((i) => i.id === tab)?.label} resetKey={tab}>
            {tab === 'deck' && (
              <CommandDeck
                profile={profile}
                games={games}
                moments={moments}
                forensics={forensics}
                noveltiesCount={novelties.length}
                pendingMomentsCount={pendingMomentsCount}
                dueFsrsCount={dueFsrsCount}
                structures={structures}
                onRefreshData={refreshData}
                onNavigate={setTab}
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
            )}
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
                onGoToCommandDeck={() => setTab('deck')}
                onGoToRepeat={() => setTab('fsrs')}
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
                userElo={forensics.estimatedUserElo}
                eloSource={forensics.eloSource}
                initialMode={gymInitialMode}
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

      {/* Mobile Walnut & Brass Dock */}
      <nav className="safe-bottom fixed inset-x-0 bottom-0 z-40 flex items-center justify-around border-t border-[#c8a15a]/20 bg-[#16110d]/95 px-2 pt-2 shadow-[0_-12px_36px_rgba(0,0,0,0.75)] backdrop-blur-md lg:hidden">
        {navItems.map((item) => {
          const Icon = item.icon;
          const active = tab === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                if (tab !== item.id) sfx.play('toggle');
                setTab(item.id);
              }}
              className={`relative flex flex-col items-center gap-0.5 rounded-sm px-3 py-1 text-[10px] font-medium transition cursor-pointer ${
                active ? 'text-[#f4ead8]' : 'text-[#877765] hover:text-[#d4c4ac]'
              }`}
            >
              {active && (
                <span className="absolute -top-2 inset-x-2 h-[2px] bg-[#c8a15a]" />
              )}
              <Icon className={`h-4 w-4 ${active ? 'text-[#c8a15a]' : ''}`} />
              <span>{item.label}</span>
              {item.badge !== undefined && (
                <span className="absolute -top-0.5 right-1 flex h-4 min-w-4 items-center justify-center rounded-sm bg-[#a6342f] px-1 font-mono text-[9px] font-bold text-[#f7efe0]">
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
        onClose={() => setSettingsOpen(false)}
        onRefreshData={refreshData}
      />

      {/* New Build Refresh Popup */}
      <UpdatePrompt />
    </div>
  );
}

export default App;
