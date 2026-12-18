import type { Card } from 'ts-fsrs';

export type Color = 'w' | 'b';

export type AutopsyLens =
  | 'ROLE_REVERSAL'
  | 'MISSED_PUNISHMENT'
  | 'STEELMAN_DUEL'
  | 'INITIATIVE_DROP'
  | 'QUIET_IMPROVEMENT';

export type TimeControlClass = 'bullet' | 'blitz' | 'rapid' | 'classical' | 'unknown';
export type TimeControlFilter = 'all' | 'rapid_plus' | 'blitz_plus';
export type TimePressureTag = 'IMPULSE' | 'TIME_TROUBLE' | 'NORMAL';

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

export interface TacticalFingerprint {
  motifs: Motif[];
  plyDepth: number;
  moveRoleSeq: string[];
  activePieces: string[];
  geometryVectors: [number, number][];
  occupiedSquares: string[];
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
  structureHash: string;
  summary: string;
  timeControl?: TimeControlClass;
  rawTimeControl?: string;
  openingName?: string;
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

export interface BrutalCalibration {
  vizPlyDepth: number;
  vizFogMode: 'ghost' | 'blind' | 'none';
  radarSeconds: number;
  baitSeconds: number;
  autopsySeconds: number;
  miningMode?: MiningMode;
  blindLensMode?: boolean;
  thinkLockSeconds?: number;
  repeatSeconds?: number;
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
