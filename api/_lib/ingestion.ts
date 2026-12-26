import fs from 'fs';
import path from 'path';
import { ProjectionEngine, ProjectionInput, getParamsForRiskMode } from './projection.js';
import { loadWeights } from './weights-loader.js';
import { HistoricalPlayerFeatures, HistoricalFixture } from './providers/historical.js';
import { FeatureStoreRepository } from './providers/feature-store.js';
import { PlayerDistribution } from './types.js';
import { LiveDataCache } from './live-data-cache.js';

// ─────────────────────────────────────────────────────────────────────────────
// XPOracle Interface
// ─────────────────────────────────────────────────────────────────────────────
export interface XPOracle {
  getXP(playerId: number, gameweek: number): number;
  getVariance(playerId: number, gameweek: number): number;
  getDistribution(playerId: number, gameweek: number): PlayerDistribution;
  getPriceDelta(playerId: number): number;
  getPosition(playerId: number): string;
  getCost(playerId: number): number;
  getTeam(playerId: number): string;
  getAllPlayerIds(): number[];
  getTop1kEO?(playerId: number): number;
  getTop1kOwnership?(playerId: number): number;
  getTeamDefenseRating?(teamShort: string): number;
  getEliteDefensiveTeams?(percentile?: number): Set<string>;
  getFixtureDifficulty?(playerId: number, gameweek: number): number;
  playerNames: Record<number, string>;
}

const fileCache: Record<string, { content: string; mtimeMs: number }> = {};
function getCachedFile(filePath: string): string | null {
  try {
    const live = LiveDataCache.getLiveTextIfCached(filePath);
    if (live !== null) return live;
    const fullPath = path.resolve(process.cwd(), filePath);
    if (!fs.existsSync(fullPath)) return null;
    const stat = fs.statSync(fullPath);
    const cached = fileCache[fullPath];
    if (cached && cached.mtimeMs === stat.mtimeMs) {
      return cached.content;
    }
    const buf = fs.readFileSync(fullPath);
    const content = (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe)
      ? buf.toString('utf16le')
      : buf.toString('utf-8');
    fileCache[fullPath] = { content, mtimeMs: stat.mtimeMs };
    return content;
  } catch {
    return null;
  }
}

const cachedTop1kByPath: Record<string, { raw: string; parsed: any }> = {};

// ─────────────────────────────────────────────────────────────────────────────
// BaseOracle — Shared metadata, Sentiment, and Feature mappings from FPL API.
// ─────────────────────────────────────────────────────────────────────────────
export abstract class BaseOracle implements XPOracle {
  protected xpMatrix: Record<number, Record<number, number>> = {};
  protected distributionMatrix: Record<number, Record<number, PlayerDistribution>> = {};
  public playerNames: Record<number, string> = {};
  protected playerPositions: Record<number, string> = {};
  protected playerCosts: Record<number, number> = {};
  protected playerTeams: Record<number, string> = {};
  protected teamDefenseRatings: Record<string, number> = {};
  protected allIds: number[] = [];
  protected top1kData: Record<number, { ownership: number; started: number; eo: number; captain: number; tripleCaptain: number }> = {};

  protected featuresMatrix: Record<number, HistoricalPlayerFeatures> = {};
  protected projectionEngine: ProjectionEngine;
  protected nextEventId: number;
  protected hasFixtures: boolean = false;

  protected abstract get fuelSource(): 'NATIVE' | 'EYE_TEST' | 'FPLFORM';

  constructor(players: any[] = [], nextEventId: number = 1, riskMode: string = 'safe') {
    this.nextEventId = nextEventId;
    const baseWeights = loadWeights('baseline');
    const riskAdjustedWeights = getParamsForRiskMode(riskMode, baseWeights);
    this.projectionEngine = new ProjectionEngine(riskAdjustedWeights);
    this.loadTop1kData(players);
  }

  private loadTop1kData(players: any[] = []) {
    // Strictly prevent future-EO lookahead leakage:
    // Only load an EO dataset whose recorded gameweek <= this.nextEventId.
    const tryParseEo = (filePath: string): any | null => {
      const raw = getCachedFile(filePath);
      if (!raw) return null;
      try {
        let entry = cachedTop1kByPath[filePath];
        if (!entry || entry.raw !== raw) {
          entry = { raw, parsed: JSON.parse(raw) };
          cachedTop1kByPath[filePath] = entry;
        }
        return entry.parsed;
      } catch {
        return null;
      }
    };

    let selectedParsed: any = null;
    let selectedGw = -1;

    // For GW15+ (where post-deadline-fetch.yml locks Frozen AI strictly BEFORE fetch-top-1k.ts writes
    // gw_N/top_1000_eo.json), strictly cap EO at nextEventId - 1 so Dynamic replay sees the exact same
    // pre-deadline EO that existed before the GW deadline (zero post-deadline EO lookahead).
    const maxEoGw = this.nextEventId >= 15 ? this.nextEventId - 1 : this.nextEventId;

    // 1. Search per-GW archived EO snapshots from maxEoGw backwards to GW1
    for (let gw = maxEoGw; gw >= 1; gw--) {
      const snap = tryParseEo(`data/snapshots/gw_${gw}/top_1000_eo.json`);
      if (snap && snap.players) {
        const snapGw = Number(snap.gameweek || gw);
        if (snapGw <= maxEoGw && snapGw > selectedGw) {
          selectedParsed = snap;
          selectedGw = snapGw;
          break;
        }
      }
    }

    // 2. Check root data/top_1000_eo.json ONLY if its recorded gameweek <= maxEoGw and newer than snapshot
    const rootEo = tryParseEo('data/top_1000_eo.json');
    if (rootEo && rootEo.players) {
      const rootGw = Number(rootEo.gameweek || 0);
      if (rootGw > 0 && rootGw <= maxEoGw && rootGw >= selectedGw) {
        selectedParsed = rootEo;
        selectedGw = rootGw;
      }
    }

    if (selectedParsed && selectedParsed.players) {
      Object.keys(selectedParsed.players).forEach(pId => {
        const data = selectedParsed.players[pId];
        let fplId = parseInt(pId);

        if (players.length > 0) {
          const directMatch = players.find(p => p.id === fplId);
          if (!directMatch && data.name) {
            const pName = data.name.toLowerCase();
            const match = players.find(p => {
              const wName = (p.web_name || '').toLowerCase();
              const sName = (p.second_name || '').toLowerCase();
              return wName === pName || sName === pName;
            });
            if (match) fplId = match.id;
          }
        }
        this.top1kData[fplId] = data;
      });
    }
  }

  getTop1kEO(playerId: number): number {
    return this.top1kData[playerId]?.eo ?? 0;
  }

  getTop1kOwnership(playerId: number): number {
    return this.top1kData[playerId]?.ownership ?? 0;
  }

  protected resolveSeason(fixtures?: any[]): string {
    if (fixtures && fixtures.length > 0) {
      for (const fix of fixtures) {
        if (fix.kickoff_time) {
          const d = new Date(fix.kickoff_time);
          if (!isNaN(d.getTime())) {
            const year = d.getUTCFullYear();
            const month = d.getUTCMonth() + 1; // 1-indexed (1-12)
            return month >= 7
              ? `${year}-${(year + 1).toString().slice(-2)}`
              : `${year - 1}-${year.toString().slice(-2)}`;
          }
        }
      }
    }
    const now = new Date();
    const curYear = now.getUTCFullYear();
    const curMonth = now.getUTCMonth() + 1;
    return curMonth >= 7
      ? `${curYear}-${(curYear + 1).toString().slice(-2)}`
      : `${curYear - 1}-${curYear.toString().slice(-2)}`;
  }

  protected populateMetadataAndFeatures(
    players: any[],
    fixtures: any[],
    teams: any[],
    nextEventId: number
  ) {
    this.hasFixtures = fixtures && fixtures.length > 0;
    const featureStore = new FeatureStoreRepository();
    const liveTeamRatings: Record<number, { attack: number, defense: number }> = {};
    const teamNameMap: Record<number, string> = {};

    // 1. Build point-in-time team ratings (higher attack = stronger attack, higher defense = STRONGER defense)
    // Note: feature-store.json stores defense as goals conceded (lower = stronger), whereas baseline.json weights
    // use positive betaTeamDefense (+0.40) and negative betaOppDefense (-1.10) expecting higher = stronger defense.
    // We invert prior defense (3.0 - goalsConceded) and blend with strictly past (< nextEventId) finished 2026/27 matches.
    if (teams && teams.length > 0) {
      const currentSeason = this.resolveSeason(fixtures);
      const previousGw = nextEventId > 1 ? nextEventId - 1 : 38;

      const gfByTeam: Record<number, number> = {};
      const gaByTeam: Record<number, number> = {};
      const gpByTeam: Record<number, number> = {};
      if (fixtures && fixtures.length > 0) {
        for (const f of fixtures) {
          if (f.finished && f.event && f.event < nextEventId && f.team_h_score !== null && f.team_a_score !== null) {
            gfByTeam[f.team_h] = (gfByTeam[f.team_h] || 0) + Number(f.team_h_score);
            gaByTeam[f.team_h] = (gaByTeam[f.team_h] || 0) + Number(f.team_a_score);
            gpByTeam[f.team_h] = (gpByTeam[f.team_h] || 0) + 1;

            gfByTeam[f.team_a] = (gfByTeam[f.team_a] || 0) + Number(f.team_a_score);
            gaByTeam[f.team_a] = (gaByTeam[f.team_a] || 0) + Number(f.team_h_score);
            gpByTeam[f.team_a] = (gpByTeam[f.team_a] || 0) + 1;
          }
        }
      }

      teams.forEach(t => {
        teamNameMap[t.id] = t.short_name;
        const features = featureStore.getFeatures(currentSeason, previousGw, t.id);
        const priorAttack = Math.max(0.7, Math.min(2.5, Number(features.attack || 1.4)));
        // Invert goals-conceded prior so higher = stronger defense (e.g. 1.05 GA -> 1.95 defense strength)
        const priorDefStrength = Math.max(0.6, Math.min(2.4, 3.0 - Number(features.defense || 1.5)));

        const gp = gpByTeam[t.id] || 0;
        const liveBlend = Math.min(0.85, gp / (gp + 4)); // Smooth Empirical Bayes shrinkage with 4-match prior
        const liveAttack = gp > 0 ? Math.max(0.5, Math.min(2.8, (gfByTeam[t.id] || 0) / gp)) : priorAttack;
        const liveDefStrength = gp > 0 ? Math.max(0.5, Math.min(2.5, 3.0 - ((gaByTeam[t.id] || 0) / gp))) : priorDefStrength;

        const attack = (liveAttack * liveBlend) + (priorAttack * (1 - liveBlend));
        const defense = (liveDefStrength * liveBlend) + (priorDefStrength * (1 - liveBlend));

        liveTeamRatings[t.id] = { attack, defense };
        // Also populate teamDefenseRatings (higher = stronger defense) for defensive diversification guardrails
        this.teamDefenseRatings[t.short_name] = Math.round(defense * 100) / 100;
      });
    }

    // 2. Loop over every player from the official FPL API
    players.forEach(p => {
      const fplId = p.id;
      const playerName = p.web_name || p.second_name || 'Unknown';
      const teamId = p.team;
      const teamShort = teamNameMap[teamId] || `TEAM_${teamId}`;

      const expectedElementType = p.element_type;
      const pos = expectedElementType === 1 ? 'GKP' :
        expectedElementType === 2 ? 'DEF' :
          expectedElementType === 3 ? 'MID' : 'FWD';

      const cost = p.now_cost || 50; // default 5.0m if missing

      this.playerNames[fplId] = playerName;
      this.playerPositions[fplId] = pos;
      this.playerCosts[fplId] = cost;
      this.playerTeams[fplId] = teamShort;
      this.allIds.push(fplId);

      // Build fixtures by GW
      const fixturesByGw: Record<number, HistoricalFixture[]> = {};
      for (let step = 0; step < 15; step++) {
        const gw = nextEventId + step;
        if (fixtures && fixtures.length > 0) {
          const teamFixtures = fixtures.filter(f => f.event === gw && (f.team_h === teamId || f.team_a === teamId));
          fixturesByGw[gw] = teamFixtures.map(f => {
            const isHome = f.team_h === teamId;
            const oppId = isHome ? f.team_a : f.team_h;
            const oppRatings = liveTeamRatings[oppId] || { attack: 1.5, defense: 1.5 };
            const teamRatings = liveTeamRatings[teamId] || { attack: 1.5, defense: 1.5 };
            return {
              opponentTeamId: oppId,
              isHome,
              difficulty: isHome ? f.team_h_difficulty : f.team_a_difficulty,
              opponentAttackRating: oppRatings.attack,
              opponentDefenseRating: oppRatings.defense,
              teamAttackRating: teamRatings.attack,
              teamDefenseRating: teamRatings.defense
            };
          });
        } else {
          fixturesByGw[gw] = [];
        }
      }

      let probPlay = p.chance_of_playing_next_round;
      if (probPlay === null || probPlay === undefined) probPlay = 100;
      probPlay = Math.max(0, Math.min(100, probPlay)) / 100;

      const safeParseFloat = (val: any) => {
        const parsed = parseFloat(val);
        return isNaN(parsed) ? 0 : parsed;
      };

      const expectedGoalsPer90 = typeof p.expected_goals_per_90 === 'number' ? p.expected_goals_per_90 : safeParseFloat(p.expected_goals_per_90 || p.expected_goals || "0");
      const expectedAssistsPer90 = typeof p.expected_assists_per_90 === 'number' ? p.expected_assists_per_90 : safeParseFloat(p.expected_assists_per_90 || p.expected_assists || "0");

      const priceScale = (cost / 10) / 7.0;
      const priorXG = (pos === 'FWD' ? 0.35 : pos === 'MID' ? 0.18 : pos === 'DEF' ? 0.04 : 0.0) * priceScale;
      const priorXA = (pos === 'MID' ? 0.18 : pos === 'FWD' ? 0.12 : pos === 'DEF' ? 0.06 : 0.0) * priceScale;

      const completedGws = Math.max(1, nextEventId - 1);
      const rawMinutes = p.minutes || 0;
      const starts = p.starts || 0;
      const avgMins = rawMinutes / completedGws;
      const startRate = Math.min(1.0, starts / completedGws);
      const isAvail = p.status !== 'i' && p.status !== 's' && p.status !== 'u' && probPlay >= 0.5;

      // Dynamic Bayesian weight scaling with sample size (completedGws) and empirical minutes shrinkage (James-Stein)
      // GW1-3: ~25-35% live stats, firmly anchored to multi-season prior
      // GW5-8: ~55-70% live stats, rolling sample surge (Phase 2 2K resolution)
      // GW10+: ~85-90% live stats, peak predictive empirical power
      // Scaled by individual minutes played to prevent hyper-inflated cameo distortions
      const minutesConfidence = Math.min(1.0, rawMinutes / 450); // 450 mins = 5 full 90-min matches
      const liveWeight = Math.min(0.90, Math.max(0.10, (0.15 + completedGws * 0.08) * (0.3 + 0.7 * minutesConfidence)));
      const priorWeight = 1 - liveWeight;

      let xG90 = Math.min(1.0, (expectedGoalsPer90 * liveWeight) + (priorXG * priorWeight));
      let xA90 = Math.min(0.7, (expectedAssistsPer90 * liveWeight) + (priorXA * priorWeight));

      // Empirical average minutes when starting (hook index / duration)
      // Clamped between 45 and 90 to reflect actual match substitution patterns
      const minsPerStart = starts > 0 ? Math.min(90, Math.max(45, rawMinutes / starts)) : 0;

      // Top-1k Elite Consensus starting conviction: what fraction of elite owners start this player?
      const top1k = this.top1kData[fplId];
      let eliteStartConviction = 1.0;
      if (top1k && top1k.ownership >= 5.0) {
        // e.g. 45% started / 50% owned = 0.90 conviction
        eliteStartConviction = Math.min(1.0, Math.max(0.1, top1k.started / top1k.ownership));
      }

      let dynamicPredictedMins = 0;
      if (!isAvail) {
        dynamicPredictedMins = 0;
      } else if (nextEventId === 1) {
        // Pre-season before GW1: Gate predicted minutes by official ep_next and starting likelihood
        const safeEp = safeParseFloat(p.ep_next || "0");
        const isNailedStart = safeEp >= 2.0 || (cost >= 55 && safeEp >= 1.5);
        if (!isAvail || safeEp <= 0.5) {
          dynamicPredictedMins = 0;
        } else if (isNailedStart) {
          dynamicPredictedMins = 85 * probPlay;
        } else {
          // Rotational / impact sub
          dynamicPredictedMins = Math.min(30, safeEp * 15) * probPlay;
        }
      } else if (startRate >= 0.8) {
        // Core Nailed Starter (started >= 80% of matches in 2026/27)
        // Scaled by their empirical minsPerStart and elite start conviction
        dynamicPredictedMins = minsPerStart * eliteStartConviction * probPlay;
      } else if (startRate >= 0.25 || (completedGws <= 1 && starts >= 1)) {
        // Rotated / Squad Asset (started 25% to 80% of matches in 2026/27)
        // Probability of starting reflects empirical startRate and elite conviction
        const effectiveStartProb = Math.min(1.0, startRate * (top1k && top1k.ownership >= 5.0 ? eliteStartConviction : 1.0));
        // If not starting, calculate empirical impact substitute minutes
        const nonStartGws = Math.max(1, completedGws - starts);
        const nonStartMins = Math.max(0, rawMinutes - (starts * (minsPerStart > 0 ? minsPerStart : 60)));
        const avgSubMins = Math.min(25, nonStartMins / nonStartGws);
        const subMins = rawMinutes > (starts * 45) ? Math.max(10, avgSubMins) : 0;
        dynamicPredictedMins = ((effectiveStartProb * minsPerStart) + ((1 - effectiveStartProb) * subMins)) * probPlay;
      } else if (rawMinutes > 0) {
        // Impact substitute / Bench player (started < 25% of matches)
        dynamicPredictedMins = Math.min(25, avgMins) * probPlay;
      } else {
        // Unused bench / reserve (0 minutes played)
        dynamicPredictedMins = 0;
      }

      const safeThreat = safeParseFloat(p.threat || "0");
      const safeCreativity = safeParseFloat(p.creativity || "0");
      const safeForm = safeParseFloat(p.form || "0");

      const shots90 = safeThreat > 0 ? (safeThreat / 25) : (xG90 * 3.5);
      const keyPasses90 = safeCreativity > 0 ? (safeCreativity / 25) : (xA90 * 3.0);
      const minutesTrend = avgMins >= 60 ? 1 : (avgMins >= 30 ? 0 : -1);
      const selectionMomentum = safeForm;

      this.featuresMatrix[fplId] = {
        id: fplId,
        name: playerName,
        position: pos,
        teamId,
        price: cost / 10,
        minutesLast4: dynamicPredictedMins * 4,
        startsLast4: (dynamicPredictedMins >= 60 ? 1 : 0) * 4,
        xGLast4: xG90 * 4,
        xALast4: xA90 * 4,
        shotsLast4: shots90 * 4,
        keyPassesLast4: keyPasses90 * 4,
        xG90,
        xA90,
        xGI3: (xG90 + xA90) * 3,
        xGI5: (xG90 + xA90) * 5,
        minutesTrend,
        shots90,
        keyPasses90,
        fixturesByGw,

        minutesLast1: dynamicPredictedMins,
        minutesLast3: dynamicPredictedMins * 3,
        minutesLast5: dynamicPredictedMins * 5,
        minutesEWMA: dynamicPredictedMins,
        startsLast5: Math.round(startRate * 5),
        seasonMinutesPercent: dynamicPredictedMins / 90,
        restHours: 168,
        fixturesLast7Days: 1,
        fixturesLast14Days: 2,
        minutesVolatility: 0,
        chanceOfPlayingThisRound: probPlay * 100,
        selectionMomentum,
        consecutiveStarts: starts,

        predictedMinutes: dynamicPredictedMins,
        injuryStatus: probPlay < 1.0 ? 'Injured/Doubtful' : null,
        eo: this.top1kData[fplId]?.eo || 0
      };
    });
  }

  protected predictionCache: Record<number, Record<number, { expected: number, variance: number }>> = {};

  private getProjectionInput(playerId: number, gameweek: number): ProjectionInput {
    return {
      playerId,
      source: this.fuelSource,
      features: this.featuresMatrix[playerId],
      externalXP: this.xpMatrix[playerId]?.[gameweek] || 0
    };
  }

  private getPrediction(playerId: number, gameweek: number): { expected: number, variance: number } {
    if (!this.predictionCache[playerId]) {
      this.predictionCache[playerId] = {};
    }
    if (!this.predictionCache[playerId][gameweek]) {
      this.predictionCache[playerId][gameweek] = this.projectionEngine.predict(
        this.getProjectionInput(playerId, gameweek),
        gameweek
      );
    }
    return this.predictionCache[playerId][gameweek];
  }

  getXP(playerId: number, gameweek: number): number {
    if (gameweek < this.nextEventId || gameweek >= this.nextEventId + 8) {
      return 0;
    }
    const features = this.featuresMatrix[playerId];
    if (this.hasFixtures && features && (!features.fixturesByGw?.[gameweek] || features.fixturesByGw[gameweek].length === 0)) {
      return 0;
    }
    return this.getPrediction(playerId, gameweek).expected;
  }
  getVariance(playerId: number, gameweek: number): number {
    return this.getPrediction(playerId, gameweek).variance;
  }
  getDistribution(playerId: number, gameweek: number): PlayerDistribution {
    if (!this.distributionMatrix[playerId]) this.distributionMatrix[playerId] = {};
    if (!this.distributionMatrix[playerId][gameweek]) {
      this.distributionMatrix[playerId][gameweek] = this.projectionEngine.simulatePlayerDistribution(this.getProjectionInput(playerId, gameweek), gameweek);
    }
    return this.distributionMatrix[playerId][gameweek];
  }
  getPriceDelta(playerId: number): number { return 0; }
  getPosition(playerId: number): string {
    const pos = this.playerPositions[playerId];
    return pos === 'GK' ? 'GKP' : pos;
  }
  getCost(playerId: number): number { return this.playerCosts[playerId]; }
  getTeam(playerId: number): string { return this.playerTeams[playerId]; }
  getAllPlayerIds(): number[] { return this.allIds; }

  getTeamDefenseRating(teamShort: string): number {
    return this.teamDefenseRatings[teamShort] ?? 4;
  }

  getEliteDefensiveTeams(percentile: number = 0.80): Set<string> {
    const entries = Object.entries(this.teamDefenseRatings);
    if (entries.length === 0) return new Set();

    const scores = entries.map(([_, score]) => score).sort((a, b) => b - a);
    const topFraction = Math.max(0.05, Math.min(0.50, 1 - percentile));
    const cutoffIndex = Math.min(scores.length - 1, Math.max(0, Math.floor(scores.length * topFraction) - 1));
    const threshold = scores[cutoffIndex] ?? 8;

    const eliteSet = new Set<string>();
    entries.forEach(([team, score]) => {
      if (score >= threshold) {
        eliteSet.add(team);
      }
    });

    return eliteSet;
  }

  getFixtureDifficulty(playerId: number, gameweek: number): number {
    const features = this.featuresMatrix[playerId];
    if (features && features.fixturesByGw && features.fixturesByGw[gameweek]) {
      const fixes = features.fixturesByGw[gameweek];
      if (fixes && fixes.length > 0) {
        return fixes[0].difficulty || 3;
      }
    }
    return 3;
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// FplformOracle — Reads crowdsourced CSV file and maps names to FPL IDs
// ─────────────────────────────────────────────────────────────────────────────
export class FplformOracle extends BaseOracle {
  protected get fuelSource() { return 'FPLFORM' as const; }

  constructor(
    filePath: string,
    players: any[] = [],
    riskMode: string = 'safe',
    fixtures: any[] = [],
    teams: any[] = [],
    nextEventId: number = 1,
    useHistoricalCsvPrices: boolean = false
  ) {
    super(players, nextEventId, riskMode);

    // 1. Populate metadata and features from API
    this.populateMetadataAndFeatures(players, fixtures, teams, nextEventId);

    // 2. Load and parse the FPLForm CSV file to override expected points (xpMatrix)
    const fileContent = getCachedFile(filePath);
    if (!fileContent) {
      console.warn(`[FplformOracle] Data file not found at ${filePath}`);
      return;
    }

    const lines = fileContent.split('\n');

    const teamShortMap: Record<string, number> = {};
    if (teams && teams.length > 0) {
      teams.forEach(t => teamShortMap[t.short_name.toLowerCase()] = t.id);
    }

    // Helper to parse CSV row handling quotes
    const parseCsvLine = (line: string): string[] => {
      const cols: string[] = [];
      let inQuotes = false;
      let current = '';
      for (let j = 0; j < line.length; j++) {
        const char = line[j];
        if (char === '"') {
          inQuotes = !inQuotes;
        } else if (char === ',' && !inQuotes) {
          cols.push(current.trim());
          current = '';
        } else {
          current += char;
        }
      }
      cols.push(current.trim());
      return cols.map(c => c.replace(/^"|"$/g, ''));
    };

    // Dynamically map ALL columns from FPLForm headers so schema additions (e.g. "YC" yellow cards column
    // added in GW17 shifting Prob. of Appearing from col 8 -> col 9) NEVER corrupt xP or appearance probability.
    const gwColMap: Record<number, number> = {};
    let restOfSeasonCol = -1;
    let playerCol = 1;
    let teamCol = 3;
    let posCol = 4;
    let costCol = 5;
    let meritCol = 6;
    let probCol = -1;

    for (let h = 0; h < Math.min(5, lines.length); h++) {
      const headerCols = parseCsvLine(lines[h]);
      headerCols.forEach((col, idx) => {
        const clean = col.trim();
        const match = clean.match(/^PtsGW(\d+)/i);
        if (match) {
          gwColMap[parseInt(match[1], 10)] = idx;
        }
        if (/^PtsRest\s*OfSeason/i.test(clean)) {
          restOfSeasonCol = idx;
        }
        if (/^Player$/i.test(clean)) playerCol = idx;
        if (/^Team$/i.test(clean)) teamCol = idx;
        if (/^Pos(ition)?/i.test(clean)) posCol = idx;
        if (/^Cost/i.test(clean)) costCol = idx;
        if (/^Merit/i.test(clean)) meritCol = idx;
        if (/Prob\.?\s*of\s*Appear/i.test(clean)) probCol = idx;
      });
    }
    if (probCol === -1) probCol = 8; // Backward-compatible fallback for headerless test CSVs

    let parsedCount = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      const cols = parseCsvLine(line);

      if (cols.length >= 7 && cols[teamCol]) {
        const playerName = cols[playerCol];
        const teamName = cols[teamCol].toLowerCase();
        const pos = cols[posCol] === 'GK' ? 'GKP' : cols[posCol];
        const expectedElementType = pos === 'GKP' ? 1 : pos === 'DEF' ? 2 : pos === 'MID' ? 3 : 4;
        const csvCost = parseFloat(cols[costCol]) * 10;
        const meritScore = parseFloat(cols[meritCol]) || 0;

        // Try to match CSV row to FPL API player
        const csvTeamId = teamShortMap[teamName] || 0;
        const matchedPlayer = players.find(p => {
          if (csvTeamId > 0 && p.team !== undefined && p.team !== csvTeamId) return false;
          if (p.element_type !== undefined && p.element_type !== expectedElementType) return false;

          const wName = (p.web_name || '').toLowerCase();
          const sName = (p.second_name || '').toLowerCase();
          const pName = playerName.toLowerCase();

          return wName === pName || (wName.length > 2 && pName.includes(wName)) ||
            sName === pName || (sName.length > 2 && pName.includes(sName));
        });

        if (matchedPlayer) {
          const fplId = matchedPlayer.id;

          // Probability of appearance (0.0 to 1.0) — dynamically resolved via header
          let probPlay = parseFloat(cols[probCol]);
          if (!isNaN(probPlay)) {
            if (probPlay > 1.0) {
              probPlay = probPlay / 100;
            }
            probPlay = Math.max(0, Math.min(1.0, probPlay));
          } else {
            probPlay = 1.0;
          }

          // Populate multi-gw expected points directly from FPLForm's per-gameweek columns
          this.xpMatrix[fplId] = {};
          const remainingGws = Math.max(1, 38 - nextEventId + 1);
          const restOfSeasonPts = restOfSeasonCol !== -1 ? (parseFloat(cols[restOfSeasonCol]) || 0) : 0;
          const rosPerMatch = restOfSeasonPts > 0 ? (restOfSeasonPts / remainingGws) : meritScore;

          for (let step = 0; step < 15; step++) {
            const gw = nextEventId + step;
            let rawXp = 0;
            if (gwColMap[gw] !== undefined) {
              rawXp = parseFloat(cols[gwColMap[gw]]) || 0;
            } else if (rosPerMatch > 0) {
              rawXp = rosPerMatch;
            } else {
              rawXp = meritScore;
            }
            // Standard Expected Value = P(appear) * Points(if appear)
            const ev = rawXp * probPlay;
            this.xpMatrix[fplId][gw] = Math.min(25.0, Math.max(0, Math.round(ev * 10) / 10));
          }

          // Override position and team from CSV if they were defaults
          this.playerPositions[fplId] = pos;
          this.playerTeams[fplId] = teamName.toUpperCase();
          const parsedCsvCost = !isNaN(csvCost) && csvCost > 0 ? Math.round(csvCost) : undefined;
          const finalCost = useHistoricalCsvPrices
            ? (parsedCsvCost ?? matchedPlayer.now_cost ?? 50)
            : (matchedPlayer.now_cost ?? parsedCsvCost ?? 50);
          this.playerCosts[fplId] = finalCost;

          // Override probability-dependent features from CSV if available
          const features = this.featuresMatrix[fplId];
          if (features) {
            features.price = finalCost / 10;
            features.chanceOfPlayingThisRound = probPlay * 100;
            features.predictedMinutes = probPlay * 90;
            features.minutesLast4 = probPlay * 90 * 4;
            features.startsLast4 = probPlay * 4;
            features.minutesLast1 = probPlay * 90;
            features.minutesLast3 = probPlay * 90 * 3;
            features.minutesLast5 = probPlay * 90 * 5;
            features.minutesEWMA = probPlay * 90;
            features.startsLast5 = probPlay * 5;
            features.seasonMinutesPercent = probPlay;
            features.injuryStatus = probPlay < 1.0 ? 'Injured/Doubtful' : null;
          }
          parsedCount++;
        }
      }
    }
    console.log(`[FplformOracle] Successfully loaded FPLForm projections for ${parsedCount} matched players.`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// NativeOracle — Communicates ONLY with FPL API data. No CSV file is read.
// ─────────────────────────────────────────────────────────────────────────────
export class NativeOracle extends BaseOracle {
  protected get fuelSource() { return 'NATIVE' as const; }

  constructor(
    _filePath: string,
    players: any[] = [],
    riskMode: string = 'safe',
    fixtures: any[] = [],
    teams: any[] = [],
    nextEventId: number = 1
  ) {
    super(players, nextEventId, riskMode);

    // Populate metadata and features from live API
    this.populateMetadataAndFeatures(players, fixtures, teams, nextEventId);

    const teamShortMap: Record<string, number> = {};
    if (teams && teams.length > 0) {
      teams.forEach(t => {
        if (t.short_name) teamShortMap[t.short_name.toLowerCase()] = t.id;
      });
    }

    // If a point-in-time pre-deadline snapshot exists for this gameweek, load it to eliminate lookahead bias
    const snapshotXpMap = new Map<number, number>();
    const fileContent = _filePath ? getCachedFile(_filePath) : null;
    if (fileContent) {
      const lines = fileContent.split('\n');
      lines.forEach(line => {
        const parts = line.split(',');
        if (parts.length >= 7) {
          const pName = (parts[1] || '').replace(/^"|"$/g, '').trim().toLowerCase();
          const teamName = (parts[3] || '').replace(/^"|"$/g, '').trim().toLowerCase();
          const pos = (parts[4] || '').replace(/^"|"$/g, '').trim().toUpperCase();
          const expectedElementType = pos === 'GKP' || pos === 'GK' ? 1 : pos === 'DEF' ? 2 : pos === 'MID' ? 3 : pos === 'FWD' ? 4 : 0;
          const xp = parseFloat((parts[6] || '').replace(/^"|"$/g, '').trim());
          if (pName && !isNaN(xp)) {
            const csvTeamId = teamShortMap[teamName] || 0;
            const match = players.find(p => {
              if (csvTeamId > 0 && p.team !== undefined && p.team !== csvTeamId) return false;
              if (expectedElementType > 0 && p.element_type !== undefined && p.element_type !== expectedElementType) return false;
              return (p.web_name || '').toLowerCase() === pName;
            });
            if (match) snapshotXpMap.set(match.id, xp);
          }
        }
      });
    }

    // Populate xpMatrix by blending fixture-driven structural xP (70%) with capped official ep_next (30%),
    // preventing noisy 30-day trailing form spikes (e.g. defenders projecting 10+ xP) from dominating decisions.
    players.forEach(p => {
      const fplId = p.id;
      const rawEpNext = snapshotXpMap.has(fplId) ? snapshotXpMap.get(fplId)! : (parseFloat(p.ep_next) || 0);
      const features = this.featuresMatrix[fplId];
      // Realistic single-gameweek football ceilings per position:
      // Def/Gkp max 6.5 xP, Mid max 9.5 xP, Fwd max 10.5 xP
      const maxSgwXp = (p.element_type === 1 || p.element_type === 2) ? 6.5 : (p.element_type === 3 ? 9.5 : 10.5);
      const cappedEpNext = Math.min(maxSgwXp, Math.max(0, rawEpNext));

      this.xpMatrix[fplId] = {};

      if (!features) {
        const fallbackXp = Math.round(cappedEpNext * 10) / 10;
        for (let step = 0; step < 15; step++) {
          this.xpMatrix[fplId][nextEventId + step] = fallbackXp;
        }
        return;
      }

      // Calculate baseline fixture-aware structural engine prediction for nextEventId
      const engineNext = this.projectionEngine.predict(
        { source: 'EYE_TEST', features, playerId: fplId },
        nextEventId
      ).expected;

      // GW nextEventId: Respect 0 ep_next (unavailable/doubtful); otherwise blend 70% structural + 30% capped ep_next
      let blendedNext = 0;
      if (rawEpNext <= 0) {
        blendedNext = 0;
      } else if (engineNext > 0) {
        blendedNext = (engineNext * 0.70) + (cappedEpNext * 0.30);
      } else {
        blendedNext = cappedEpNext;
      }
      blendedNext = Math.min(maxSgwXp, Math.max(0, Math.round(blendedNext * 10) / 10));
      this.xpMatrix[fplId][nextEventId] = blendedNext;

      // Shrink calibration ratio gently around blendedNext / engineNext to prevent runaway scaling
      const rawRatio = (engineNext > 0 && blendedNext > 0) ? blendedNext / engineNext : 1.0;
      const calibrationRatio = Math.max(0.8, Math.min(1.25, 1.0 + (rawRatio - 1.0) * 0.5));

      // Project forward gameweeks (GW+1 to GW+14) using the calibrated structural engine
      for (let step = 1; step < 15; step++) {
        const gw = nextEventId + step;
        const engineFuture = this.projectionEngine.predict(
          { source: 'EYE_TEST', features, playerId: fplId },
          gw
        ).expected;

        // If player has official epNext, scale future weeks by the calibration ratio.
        // If epNext was 0 (e.g. short-term suspension/doubt for next match), engineFuture models their return naturally.
        const projectedXp = rawEpNext > 0
          ? Math.round(engineFuture * calibrationRatio * 10) / 10
          : Math.round(engineFuture * 10) / 10;

        this.xpMatrix[fplId][gw] = Math.min(maxSgwXp, Math.max(0, projectedXp));
      }
    });

    console.log(`[NativeOracle] Successfully loaded native API projections for ${players.length} players.`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// EyeTestOracle — Skips CSVs completely. Feeds the Machine Learning engine.
// ─────────────────────────────────────────────────────────────────────────────
export class EyeTestOracle extends BaseOracle {
  protected get fuelSource() { return 'EYE_TEST' as const; }

  constructor(
    _filePath: string, // ignored
    players: any[] = [],
    riskMode: string = 'safe',
    fixtures: any[] = [],
    teams: any[] = [],
    nextEventId: number = 1,
    fixturesFilePath?: string
  ) {
    super(players, nextEventId, riskMode);

    // For EyeTest 2026-27 fixtures override if custom path provided
    if (fixturesFilePath) {
      const fixturesContent = LiveDataCache.readTextSync(fixturesFilePath);
      if (fixturesContent) {
        try {
          fixtures = JSON.parse(fixturesContent);
          nextEventId = 1;
          this.nextEventId = 1;
        } catch (err: any) {
          console.warn(`[EyeTestOracle] Failed to load custom fixtures: ${err.message}`);
        }
      }
    }

    // Populate metadata and features from live API
    this.populateMetadataAndFeatures(players, fixtures, teams, nextEventId);

    // Leave xpMatrix empty: ProjectionEngine ML model predictions will run entirely on features
    players.forEach(p => {
      this.xpMatrix[p.id] = {};
    });

    console.log(`[EyeTestOracle] Loaded ML features for ${players.length} players.`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// OracleFactory — Clean router mapping user fuel parameter to strategy classes
// ─────────────────────────────────────────────────────────────────────────────
export class OracleFactory {
  static create(
    csvFilePath: string,
    players: any[],
    fuel: string,
    fixtures: any[] = [],
    teams: any[] = [],
    nextEventId: number = 1,
    riskMode: string = 'safe',
    fixturesFilePath?: string,
    useHistoricalCsvPrices: boolean = false
  ): XPOracle {
    console.log(`[OracleFactory] Creating ${fuel} oracle...`);
    if (fuel === 'native') {
      return new NativeOracle(csvFilePath, players, riskMode, fixtures, teams, nextEventId);
    }
    if (fuel === 'eye-test' || fuel === 'eyetest') {
      return new EyeTestOracle(csvFilePath, players, riskMode, fixtures, teams, nextEventId, fixturesFilePath);
    }
    return new FplformOracle(csvFilePath, players, riskMode, fixtures, teams, nextEventId, useHistoricalCsvPrices);
  }
}

// Backward Compatibility Alias
export class CSVOracle extends FplformOracle { }
