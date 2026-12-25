import type { Card } from 'ts-fsrs';

export type Color = 'w' | 'b';

export type AutopsyLens =
  | 'ROLE_REVERSAL'
  | 'MISSED_PUNISHMENT'
  | 'STEELMAN_DUEL'
  | 'INITIATIVE_DROP'
  | 'QUIET_IMPROVEMENT'
  | 'TIME_BLEED';

export type TimeControlClass = 'bullet' | 'blitz' | 'rapid' | 'classical' | 'unknown';
export type TimeControlFilter = 'all' | 'rapid_plus' | 'blitz_plus';
export type TimePressureTag = 'IMPULSE' | 'TIME_TROUBLE' | 'OVERTHINK' | 'NORMAL';
export type GameTermination =
  | 'checkmate'
  | 'resign'
  | 'time_forfeit'
  | 'draw'
  | 'abandoned'
  | 'unknown';

export type FailureMode =
  | 'Tunnel Vision'
  | 'Horizon Cut-off'
  | 'Hope Chess'
  | 'Missed Gift'
  | 'Initiative Drop'
  | 'Phantom Fear';

export type Motif =
  | 'fork'
  | 'pin'
  | 'skewer'
  | 'discovered_attack'
  | 'deflection'
  | 'overloaded_defender'
  | 'back_rank'
  | 'hanging_capture'
  | 'quiet_attack_setup'
  | 'zwischenzug'
  | 'king_hunt'
  | 'tempo_sacrifice'
  | 'endgame_technique';

export type FsrsStage = 'ANCHOR' | 'ISOMORPHIC_1' | 'ISOMORPHIC_2' | 'MASTERED';

export type SrsCardKind =
  | 'tactical_transfer'
  | 'opening_node'
  | 'opening_deviation_punish'
  | 'steelman_defense'
  | 'conversion_sparring';

export type BrainPillarId =
  | 'boardVision'
  | 'calculation'
  | 'impulseControl'
  | 'tacticalSpeed'
  | 'openingMastery'
  | 'conversionClock';

export interface BrainPillarState {
  rating: number;
  rd: number;
  trend7d: number;
  lastTrainedAt: number;
  gameEvidenceCount: number;
  drillEvidenceCount: number;
}

export type BrainPillars = Record<BrainPillarId, BrainPillarState>;

export interface DailyBudgetConfig {
  newCap: number;
  reviewCap: number;
  workoutMinutes: 5 | 15 | 25;
}

export interface PaceBaselines {
  openingMs: number;
  tacticPerPlyMs: number;
}

export type ReviewContextMode =
  | 'path'
  | 'cold'
  | 'curveball'
  | 'anchor'
  | 'isomorphic'
  | 'steelman'
  | 'sparring'
  | 'deviation';

export interface ReviewLogRecord {
  id?: number;
  cardId: string;
  domain: SrsCardKind;
  pillar: BrainPillarId;
  rating: 1 | 2 | 3 | 4;
  elapsedMs: number;
  hints: number;
  wasLapse: boolean;
  retrievabilityBefore: number;
  contextMode?: ReviewContextMode;
  at: number;
}

export interface TrainingSessionRecord {
  id: string;
  mode: 'daily_workout' | 'stoplight' | 'woodpecker' | 'opening_srs' | 'tactical_srs';
  startedAt: number;
  completedAt: number;
  accuracyPct: number;
  itemsCompleted: number;
  clockIq?: number;
  summary?: Record<string, number | string>;
}

export interface PersistedRetestEntry {
  repId: string;
  nodeKey: string;
  readyAt: number;
  readyAfterMs: number;
  wasMiss: boolean;
}

export interface SessionStateRecord {
  id: string;
  updatedAt: number;
  retestQueue?: PersistedRetestEntry[];
  cardsDoneByRep?: Record<string, number>;
  dailyDate?: string;
  dailyNewCount?: number;
  dailyReviewCount?: number;
  activeWorkout?: unknown;
}

export interface TacticalFingerprint {
  motifs: Motif[];
  plyDepth: number;
  moveRoleSeq: string[];
  activePieces: string[];
  geometryVectors: [number, number][];
  occupiedSquares: string[];
}

export interface PrecomputedLine {
  uci: string;
  pv: string[];
  scoreCp: number;
  mate: number | null;
  winProbStm: number;
  depth: number;
}

export interface PrecomputedBranchEntry {
  depth: number;
  lines: PrecomputedLine[];
}

export type PrecomputedBranchMap = Record<string, PrecomputedBranchEntry>;

export type MaiaMomentTag = 'COMMON_TRAP' | 'FINDABLE_TACTIC' | 'ENGINE_ONLY' | 'BLINDSPOT';

export interface MaiaMomentInsight {
  elo: number;
  bestMoveProb: number;
  playedMoveProb?: number;
  topHumanMoves: Array<{ uci: string; prob: number }>;
  tag?: MaiaMomentTag;
}

export type OpeningMoveGrade = 'perfect' | 'excellent' | 'inaccuracy' | 'mistake' | 'blunder';

export interface OpeningMoveReport {
  ply: number;
  moveNumber: number;
  winBefore: number;
  winAfter: number;
  winDrop: number;
  accuracy: number;
  grade: OpeningMoveGrade;
}

export interface GameOpeningReport {
  openingMovesEvaluated: number;
  openingAccuracyPct: number;
  flawlessMoves: number;
  gmFlawlessMoves: number;
  firstInaccuracyMove: number | null;
  firstGmSlipMove: number | null;
  worstOpeningDrop: number;
  moves: OpeningMoveReport[];
}

export interface GameRecord {
  id: string;
  source: 'lichess' | 'chesscom' | 'pgn' | 'sample';
  pgn: string;
  white: string;
  black: string;
  userColor: Color;
  result: string;
  playedAt: number;
  analyzed: boolean;
  analysisDepth?: number;
  analysisVersion?: number;
  structureHash: string;
  summary: string;
  timeControl?: TimeControlClass;
  rawTimeControl?: string;
  openingName?: string;
  userElo?: number;
  oppElo?: number;
  termination?: GameTermination;
  peakWinProb?: number;
  minWinProb?: number;
  move15ClockPct?: number;
  blunderCount?: number;
  cascadeBlunders?: number;
  phaseBlunders?: { opening: number; middlegame: number; endgame: number };
  plyWinProbs?: number[];
  openingReport?: GameOpeningReport;
}

export interface CausalAnalysis {
  hint1: string;
  hint2: string;
  causalBreakdown: string[];
}

export interface MomentRecord {
  id: string;
  gameId: string;
  moveNumber: number;
  fen: string;
  fenBefore?: string;
  lens: AutopsyLens;
  sideToPlay: Color;
  userPlayedUci: string;
  bestPvUci: string[];
  steelmanReplyUci?: string;
  winDropPct: number;
  causalSummary: string;
  causalAnalysis?: CausalAnalysis;
  diagnosticPrompt: string;
  diagnosticTargetSquares: string[];
  failureMode?: FailureMode;
  solved: boolean;
  attempts: number;
  due: number;
  depthLayer: 1 | 2 | 3 | 4;
  fingerprint: TacticalFingerprint;
  thinkSeconds?: number;
  clockRemainingSec?: number;
  timePressureTag?: TimePressureTag;
  isQuietPosition?: boolean;
  opponentLastMoveUci?: string;
  playedMoveSan?: string;
  analysisDepth?: number;
  precomputedLines?: PrecomputedLine[];
  precomputedBranches?: PrecomputedBranchMap;
  maiaInsight?: MaiaMomentInsight;
}

export interface FsrsCardRecord {
  id: string;
  originMomentId: string;
  originFen: string;
  originPvUci: string[];
  fingerprint: TacticalFingerprint;
  card: Card;
  stage: FsrsStage;
  seenCorpusIds: string[];
  lastFailureMode?: FailureMode;
  due: number;
  analysisDepth?: number;
  precomputedLines?: PrecomputedLine[];
  precomputedBranches?: PrecomputedBranchMap;
  cardKind?: 'tactical_transfer' | 'steelman_defense';
  maiaTag?: MaiaMomentTag;
  coolingUntil?: number;
  lastElapsedMs?: number;
  leech?: boolean;
  steelmanReplyUci?: string;
}

export interface CorpusItem {
  id: string;
  fen: string;
  pvUci: string[];
  rating: number;
  motifs: Motif[];
  title: string;
  fingerprint: TacticalFingerprint;
  source: 'core' | 'user_mined';
  gameMeta?: {
    gameId: string;
    opponent: string;
    moveNumber: number;
    userColor: Color;
  };
}

export interface BaitDrillItem {
  id: string;
  fen: string;
  title: string;
  temptingUci: string;
  isSound: boolean;
  refutationPvUci: string[]; // if isSound is false, opponent's killer refutation; if true, best continuation
  explanation: string;
  rating: number;
  kind?: 'trap_or_real' | 'beat_good_move';
  betterPvUci?: string[];
}

export interface SkillDna {
  blunderRadar: number;
  plyDepth: number;
  quietAttack: number;
  baitResistance: number;
  steelmanSurvival: number;
  isomorphicTransfer: number;
  prophylaxis: number;
}

export type MiningMode = 'fast' | 'deep';
export type EngineWorkersPref = 'auto' | 2 | 3 | 4 | 6;

export interface BrutalCalibration {
  vizPlyDepth: number;
  vizFogMode: 'ghost' | 'blind' | 'none';
  radarSeconds: number;
  baitSeconds: number;
  autopsySeconds: number;
  miningMode?: MiningMode;
  engineWorkers?: EngineWorkersPref;
  blindLensMode?: boolean;
  thinkLockSeconds?: number;
  repeatSeconds?: number;
  commitMode?: boolean;
}

export interface SkillProfileRecord {
  id: 'primary';
  dna: SkillDna;
  failureHistogram: Record<FailureMode, number>;
  calibration: BrutalCalibration;
  sessionsCompleted: number;
  totalSolved: number;
  totalAttempted: number;
  lastUpdated: number;
  pillars?: BrainPillars;
  paceBaselines?: PaceBaselines;
  dailyBudget?: DailyBudgetConfig;
}

export interface StructureDepthRecord {
  structureHash: string;
  label: string;
  visits: number;
  depthLayer: 1 | 2 | 3 | 4;
  lastSeen: number;
}

export interface NoveltyTelemetry {
  tempoEfficiency: number;
  mobilityDelta: number;
  centerControl: number;
  kingRingRisk: number;
}

export interface NoveltyRecord {
  id: string;
  name: string;
  startFen: string;
  movesUci: string[];
  is960: boolean;
  userColor?: Color;
  soundnessVerdict: 'SOUND' | 'SHARP_GAMBIT' | 'BUSTED';
  evalCp: number;
  telemetry: NoveltyTelemetry;
  refutationPv?: string[];
  createdAt: number;
}

export type SparringKind = 'BLOWN_WIN' | 'SURVIVAL' | 'CORE_ENDGAME';

export interface SparringPositionRecord {
  id: string;
  kind: SparringKind;
  gameId?: string;
  title: string;
  subtitle: string;
  fen: string;
  userColor: Color;
  initialClockSec: number;
  incrementSec: number;
  startWinProb: number;
  targetElo?: number;
  goal: 'win' | 'hold';
  moveNumber?: number;
  attempts: number;
  solvedCount: number;
  lastPlayedAt?: number;
  createdAt: number;
  card?: Card;
  due?: number;
  leech?: boolean;
}

export interface WoodpeckerCycleStat {
  cycle: 1 | 2 | 3;
  completedAt: number;
  total: number;
  correct: number;
  medianSec: number;
  accuracyPct: number;
}

export interface WoodpeckerSetRecord {
  id: string;
  name: string;
  items: Array<{
    id: string;
    fen: string;
    pvUci: string[];
    motifs: Motif[];
    rating: number;
    title: string;
    analysisDepth?: number;
    precomputedLines?: PrecomputedLine[];
    precomputedBranches?: PrecomputedBranchMap;
  }>;
  currentCycle: 1 | 2 | 3;
  currentIndex: number;
  currentTimesSec: number[];
  currentCorrect: number;
  cycleHistory: WoodpeckerCycleStat[];
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export type OpeningBandId = 'b1' | 'b2' | 'b3' | 'b4';

export type DeviationTagCode = 0 | 1 | 2 | 3 | 4 | 5 | 6;

export type DeviationTagName =
  | 'OFFBEAT_SOUND'
  | 'HANGS_MATERIAL'
  | 'EARLY_QUEEN'
  | 'PREMATURE_ATTACK'
  | 'PAWN_GRAB'
  | 'GAMBIT'
  | 'PASSIVE';

// Compact tuple encoded by scripts/openings/compiler.py: [replyUci, deltaWinTenths, tagCode, pvStr]
export type CompactResponseCard = [string, number, DeviationTagCode, string];

export interface RepertoireBandStats {
  efd: number;
  coverageCurve: Record<string, number>;
}

export interface RepertoireBestMove {
  uci: string;
  cp: number;
  winStm: number;
  deltaWin: number;
  pv: string[];
}

export interface RepertoireAltMove {
  uci: string;
  deltaWin: number;
  cp: number;
}

export interface RepertoirePlayerNode {
  kind: 'player';
  fen: string;
  ply: number;
  reach: Partial<Record<OpeningBandId, number>>;
  best: RepertoireBestMove;
  alts: RepertoireAltMove[];
  explanation?: string;
  next: string | null;
}

export interface RepertoireOpponentNode {
  kind: 'opponent';
  fen: string;
  ply: number;
  reach: Partial<Record<OpeningBandId, number>>;
  probs: Partial<Record<OpeningBandId, Record<string, number>>>;
  children: Record<string, string>;
  cards: Record<string, CompactResponseCard>;
}

export type RepertoireNode = RepertoirePlayerNode | RepertoireOpponentNode;

export interface OpeningBlueprint {
  structureKey: string;
  nodes: number;
  sampleFen: string;
  pieceHomes: string[];
}

export interface CompiledRepertoire {
  schemaVersion: number;
  id: string;
  name: string;
  color: Color;
  description?: string;
  primaryBand: OpeningBandId;
  deltaMaxWinPct: number;
  budget: number;
  root: string;
  playerNodes: number;
  opponentNodes: number;
  bands: Partial<Record<OpeningBandId, RepertoireBandStats>>;
  blueprints?: OpeningBlueprint[];
  warnings?: string[];
  nodes: Record<string, RepertoireNode>;
}

export interface OpeningManifestEntry {
  id: string;
  name: string;
  color: Color;
  file: string;
  sizeBytes: number;
  playerNodes: number;
  opponentNodes: number;
  bands: Partial<Record<OpeningBandId, RepertoireBandStats>>;
}

export interface OpeningManifest {
  schemaVersion: number;
  primaryBand: OpeningBandId;
  repertoires: OpeningManifestEntry[];
}

export interface RepertoireProgressRecord {
  id: string; // `${repId}|${nodeKey}`
  repId: string;
  nodeKey: string;
  card: Card;
  recentResults: Array<{ ok: boolean; ms: number; at: number; guided?: boolean }>;
  attempts: number;
  correct: number;
  locked: boolean;
  due: number;
  stage?: 'learning' | 'graduated';
  guidedViews?: number;
  lastWrongUci?: string;
  overrideMoveUci?: string;
  tagStats?: Partial<Record<DeviationTagName, { attempts: number; correct: number }>>;
  source?: 'compiled' | 'custom_patch' | 'novelty' | 'deviation_card';
  lastContext?: 'path' | 'cold' | 'curveball';
  retestReadyAtCard?: number;
  leech?: boolean;
}

export interface CustomRepertoirePatch {
  nodeKey: string;
  fen: string;
  ply: number;
  opponentMoveUci: string;
  replyUci: string;
  pvUci: string[];
  deltaWinPct: number;
  source: 'device_patch' | 'pgn_import' | 'compiled_card' | 'novelty_promotion';
  createdAt: number;
  gameId?: string;
}

export interface CustomRepertoireRecord {
  id: string;
  repId: string;
  color: Color;
  name: string;
  patches: CustomRepertoirePatch[];
  updatedAt: number;
}
