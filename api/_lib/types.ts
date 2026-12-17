import { z } from 'zod';

export const FPLPlayerSchema = z.object({
  id: z.number(),
  web_name: z.string(),
  first_name: z.string(),
  second_name: z.string(),
  now_cost: z.number(),
  element_type: z.number(),
  team: z.number(),
  total_points: z.number().nullish().default(0),
  form: z.string().nullish().default("0.0"),
  points_per_game: z.string().nullish().default("0.0"),
  selected_by_percent: z.string().nullish().default("0.0"),
  minutes: z.number().nullish().default(0),
  goals_scored: z.number().nullish().default(0),
  assists: z.number().nullish().default(0),
  clean_sheets: z.number().nullish().default(0),
  status: z.string(),
  news: z.string().nullish().default(""),
  chance_of_playing_next_round: z.number().nullish().default(100),
  expected_goals: z.string().nullish().default("0.0"),
  expected_assists: z.string().nullish().default("0.0"),
  expected_goals_conceded: z.string().nullish().default("0.0"),
  ict_index: z.string().nullish().default("0.0"),
}).passthrough();


export const FPLTeamSchema = z.object({
  id: z.number(),
  name: z.string(),
  short_name: z.string(),
  strength: z.number().nullish().default(0),
  strength_attack_home: z.number().nullish().default(0),
  strength_attack_away: z.number().nullish().default(0),
  strength_defence_home: z.number().nullish().default(0),
  strength_defence_away: z.number().nullish().default(0),
}).passthrough();

export const FPLFixtureSchema = z.object({
  id: z.number(),
  team_h: z.number(),
  team_a: z.number(),
  team_h_difficulty: z.number(),
  team_a_difficulty: z.number(),
  event: z.number().nullable(),
  finished: z.boolean(),
});

export type FPLPlayer = z.infer<typeof FPLPlayerSchema>;
export type FPLTeam = z.infer<typeof FPLTeamSchema>;
export type FPLFixture = z.infer<typeof FPLFixtureSchema>;

export interface ScoredPlayer extends FPLPlayer {
  score: number;
  xP: number;
  horizonXP?: number;
  ppm: number;
  team_name: string;
  team_short_name: string;
  position: string;
  next_fixtures: { event?: number; opponent: string; difficulty: number; is_home?: boolean }[];
  isCaptain: boolean;
  isViceCaptain: boolean;
  position_in_squad?: number;
  multiplier?: number;
  eo?: number;
  ownership?: number;
  cost?: number;
  team_id?: number;
  isTransferIn?: boolean;
  replacedPlayerName?: string;
  replacedPlayerId?: number;
  horizon8GwDelta?: number;
  xPDelta?: number;
}


export interface OmissionAnalysis {
  omittedPlayer: {
    id: number;
    name: string;
    team: string;
    position: string;
    cost: number;
    eo: number;
    xP: number;
  };
  replacementPlayers: Array<{
    id: number;
    name: string;
    team: string;
    position: string;
    cost: number;
    xP: number;
  }>;
  netXpGain: number;
  explanation: string;
}

export interface ScenarioComparison {
  quant: {
    expectedPoints: number;
    averageXiEo: number;
    captain: string;
    topPicksSummary: string;
  };
  template: {
    expectedPoints: number;
    averageXiEo: number;
    captain: string;
    topPicksSummary: string;
  };
  delta: {
    xpDiff: number;
    eoDiff: number;
    swaps: Array<{
      outPlayer: string;
      inPlayer: string;
      position: string;
      xpDiff: number;
      eoDiff: number;
    }>;
  };
}

export interface RecommendationResponse {
  squad: ScoredPlayer[];
  startingXI: ScoredPlayer[];
  bench: ScoredPlayer[];
  captain: ScoredPlayer;
  viceCaptain: ScoredPlayer;
  expectedPoints: number;
  totalCost: number;
  isHeuristicFallback?: boolean;
  activeScenario?: 'quant' | 'template';
  lockedPlayerIds?: number[];
  excludedPlayerIds?: number[];
  engineDiagnostics?: {
    budgetUsed: number;
    budgetLimit: number;
    riskMode: string;
    solverStatus: 'optimal' | 'heuristic_fallback';
    activeConstraints: {
      minEoTotal?: number;
      minElitePlayers?: number;
      lockedCount?: number;
      excludedCount?: number;
    };
    metrics?: {
      averageXiEo: number;
      horizonTotalXp: number;
      swapAnalysis?: {
        swapCount: number;
        divergenceTier: 'LOW_DIVERGENCE_WARNING' | 'HEALTHY_DIFFERENTIAL' | 'HIGH_DIVERGENCE_WARNING';
        totalXpSacrificed8GW: number;
        avgSwapCostPerGw: number;
        avgEoReduction: number;
        withinThresholdCount: number;
        withinThresholdPct: number;
        differentialQuality: 'PASS' | 'WARNING';
        swaps: Array<{
          outPlayer: string;
          inPlayer: string;
          position: string;
          xpSacrifice8GW: number;
          xpSacrificePerGw: number;
          eoReduction: number;
        }>;
      };
      scenarioComparison?: ScenarioComparison;
      omissionAnalysis?: OmissionAnalysis[];
    };
  };
  topPicks: {
    gkp: ScoredPlayer[];
    def: ScoredPlayer[];
    mid: ScoredPlayer[];
    fwd: ScoredPlayer[];
  };
  coreVariants?: CoreVariantsRadar;
  topManagerInsight?: TopManagerInsight;
  nextEventId: number;
  lastUpdated: number;
}

export interface CoreVariantPlayer {
  id: number;
  web_name: string;
  position: string;
  team_short_name: string;
  now_cost: number;
  xP: number;
  xp5: number;
  eo: number;
  ownership: number;
  overallXpRank: number;
  status?: string;
  chance?: number | null;
}

export interface CoreVariantsRadar {
  gameweek: number;
  horizonGws: number;
  sharedAnchor: CoreVariantPlayer[];
  top1kCrowd: CoreVariantPlayer[];
  aiForwardXp: CoreVariantPlayer[];
  earlyNextCore: CoreVariantPlayer[];
  top40XpPool: CoreVariantPlayer[];
}

export interface EliteIntelligenceConfig {
  startWeight: number; // default: 1.0
  captainWeight: number; // default: 0.5
  benchPenalty: number; // default: 0.2
  startingWeaponMinStartRate: number; // default: 0.50
  benchEnablerMinBenchRate: number; // default: 0.50
  hardLockMinConviction: number; // default: 1.0
}

export interface EliteConsensusDetail {
  id: number;
  web_name: string;
  position: string;
  cost: number;
  
  // Optional rich display metadata
  code?: number;
  team_code?: number;
  team_name?: string;
  team_short_name?: string;
  full_name?: string;

  // Raw decision counts
  squadCount: number;
  startCount: number;
  benchCount: number;
  captainCount: number;
  viceCaptainCount: number;
  transfersInCount: number;
  transfersOutCount: number;
  eligibleManagers: number;

  // Canonical Rates (0.0 to 1.0)
  // NOTE: transfersInRate and transfersOutRate represent manager participation rates,
  // not the percentage share of all league transfers.
  ownershipRate: number;
  startRate: number;
  benchRate: number;
  captainRate: number;
  viceCaptainRate: number;
  transfersInRate: number;
  transfersOutRate: number;

  // Conviction & Derived Classifications
  convictionScore: number;
  convictionIndex: number; // Normalized (0-100 scale, e.g. 1.25 -> 125)
  isStartingWeapon: boolean;
  isBenchEnabler: boolean;
  qualifiesForHardLock: boolean;
}

export interface ConsensusCaptainDetail {
  id: number;
  web_name: string;
  full_name?: string;
  code?: number;
  team_code?: number;
  team_name?: string;
  team_short_name?: string;
  position: string;
  cost: number;
  captainRate: number;
  captainPercentage: number;
  captainCount: number;
  eligibleManagers: number;
  isQuantCaptainMatch?: boolean;
}

export interface CaptaincyDistributionItem {
  id: number;
  web_name: string;
  full_name?: string;
  code?: number;
  team_code?: number;
  team_name?: string;
  team_short_name?: string;
  position: string;
  cost: number;
  captainRate: number;
  captainPercentage: number;
  captainCount: number;
}

export interface TopManagerInsight {
  gameweek?: number;
  noChipLeaderCount: number;
  eligibleManagers: number;
  pureZeroChipCount?: number;
  normalizedChipCount?: number;
  sampleLeaders: Array<{
    rank: number;
    entry: number;
    manager_name: string;
    team_name: string;
    total_points: number;
    normalized_total_points?: number;
    chip_deduction?: number;
    is_chip_normalized?: boolean;
    chips_used?: Array<{ name: string; time: string; event: number }>;
  }>;
  marketDisagreementRating: number;
  eliteConsensusPicks: string[];
  consensusDetails: EliteConsensusDetail[];
  consensusCaptain?: ConsensusCaptainDetail;
  consensusViceCaptain?: ConsensusCaptainDetail;
  captaincyDistribution?: CaptaincyDistributionItem[];
}

export interface TransferRecommendation {
  out: ScoredPlayer;
  in: ScoredPlayer;
  localTransferSignal: number;
  xPDelta: number;
  strategicScore?: number;
  horizon8GwXpIn?: number;
  horizon8GwXpOut?: number;
  horizon8GwDelta?: number;
  squad8GwXpBefore?: number;
  squad8GwXpAfter?: number;
}

export interface ChipAdvice {
  chip: string;
  recommendation: 'STRONG BUY' | 'HOLD' | 'AVOID';
  reason: string;
}

export interface PlayerDistribution {
  mean: number;
  variance: number;
  skewness: number;
  p50: number;
  p75: number;
  p90: number;
  p95: number;
  tails: Record<number, number>;
  histogram: Record<number, number>;
}

export interface EntryHistory {
  points: number;
  total_points: number;
  overall_rank: number;
  rank: number;
  event_transfers: number;
  event_transfers_cost: number;
  value: number;
  bank: number;
}

export interface ManagerInfo {
  id: number;
  teamName: string;
  managerName: string;
  summary_overall_rank?: number;
  summary_overall_points?: number;
  summary_event_points?: number;
  summary_event_rank?: number;
  last_deadline_total_transfers?: number;
}

export interface TeamSyncResponse {
  squad: ScoredPlayer[];
  transfers: TransferRecommendation[];
  chips: ChipAdvice[];
  bank?: number;
  totalCost?: number;
  entryHistory?: EntryHistory | null;
  managerInfo?: ManagerInfo | null;
  gameweek?: number;
  scenario?: 'quant' | 'template';
  multiWeekPlan?: any;
}

