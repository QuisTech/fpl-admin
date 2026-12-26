import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { EliteIntelligenceConfig, EliteConsensusDetail, TopManagerInsight } from './types.js';
import { LiveDataCache } from './live-data-cache.js';

export const DEFAULT_INTELLIGENCE_CONFIG: EliteIntelligenceConfig = {
  startWeight: 1.0,
  captainWeight: 0.5,
  benchPenalty: 0.2,
  startingWeaponMinStartRate: 0.50,
  benchEnablerMinBenchRate: 0.50,
  hardLockMinConviction: 1.0,
};

export interface ManagerGWDecisionSnapshot {
  season: string;
  gameweek: number;
  manager_id: number;
  manager_name: string;
  team_name: string;
  overall_rank: number;
  gw_rank?: number;
  total_points: number;
  normalized_total_points?: number;
  chip_deduction?: number;
  is_chip_normalized?: boolean;
  gw_points?: number;
  chips_used: Array<{ name: string; time: string; event: number }>;
  active_chip?: string | null;
  squad_15: number[];
  starting_xi: number[];
  captain_id: number | null;
  vice_captain_id: number | null;
  transfers_in: number[];
  transfers_out: number[];
  bank: number;
  team_value: number;
  timestamp: number;
}

export interface EliteCohortArchive {
  season: string;
  gameweek: number;
  sample_size: number;
  is_finalized?: boolean;
  last_updated: number;
  decisions: ManagerGWDecisionSnapshot[];
}

export class ManagerSnapshotService {
  private static FPL_BASE_URL = "https://fantasy.premierleague.com/api";
  private static playerPointsCache: Map<string, Map<number, number>> = new Map();
  private static chipDeductionsCache: Record<string, number> | null = null;
  private static chipDeductionsCacheVersion = -1;

  /**
   * Look up exact precomputed chip deduction from the global archive cache
   */
  public static getCachedChipDeduction(managerId: number, event: number, chipName: string): number | null {
    const ver = LiveDataCache.getVersion();
    if (this.chipDeductionsCache === null || this.chipDeductionsCacheVersion !== ver) {
      const cachePath = path.resolve(process.cwd(), 'data', 'snapshots', 'chip_deductions_cache.json');
      const raw = LiveDataCache.readTextSync(cachePath);
      if (raw) {
        try {
          this.chipDeductionsCache = JSON.parse(raw);
        } catch {
          this.chipDeductionsCache = {};
        }
      } else {
        this.chipDeductionsCache = {};
      }
      this.chipDeductionsCacheVersion = ver;
    }
    const key = `${managerId}:${event}:${chipName}`;
    return typeof this.chipDeductionsCache[key] === 'number' ? this.chipDeductionsCache[key] : null;
  }

  /**
   * Load archived player points map for exact chip normalization per gameweek
   */
  public static loadPlayerPoints(gameweek: number): Map<number, number> | null {
    const cacheKey = `${gameweek}_v${LiveDataCache.getVersion()}`;
    if (this.playerPointsCache.has(cacheKey)) {
      return this.playerPointsCache.get(cacheKey)!;
    }
    const pointsPath = path.resolve(process.cwd(), 'data', 'snapshots', `gw_${gameweek}`, 'player_points.json');
    const raw = LiveDataCache.readTextSync(pointsPath);
    if (raw) {
      try {
        const obj = JSON.parse(raw);
        const map = new Map<number, number>();
        for (const [k, v] of Object.entries(obj)) {
          map.set(parseInt(k, 10), Number(v));
        }
        this.playerPointsCache.set(cacheKey, map);
        return map;
      } catch (err) {
        return null;
      }
    }
    return null;
  }

  private static getHeaders() {
    return {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
      "Accept": "application/json, text/plain, */*"
    };
  }

  /**
   * Save a snapshot of raw manager decision history for a given season & gameweek
   */
  public static saveSnapshot(season: string, gameweek: number, decisions: ManagerGWDecisionSnapshot[]) {
    const dir = path.resolve(process.cwd(), 'data', 'snapshots', `gw_${gameweek}`);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const archivePath = path.join(dir, 'manager_decisions.json');
    // Ensure strict deduplication by manager_id
    const seenIds = new Set<number>();
    const uniqueDecisions = decisions.filter(d => {
      if (!d.manager_id || seenIds.has(d.manager_id)) return false;
      seenIds.add(d.manager_id);
      return true;
    });

    const archive: EliteCohortArchive = {
      season,
      gameweek,
      sample_size: uniqueDecisions.length,
      last_updated: Date.now(),
      decisions: uniqueDecisions
    };
    fs.writeFileSync(archivePath, JSON.stringify(archive, null, 2));
    console.log(`[ManagerSnapshotService] Archived ${uniqueDecisions.length} raw manager decision records to ${archivePath}`);
  }

  /**
   * Load archived manager decision snapshot
   */
  public static loadSnapshot(gameweek: number): EliteCohortArchive | null {
    const archivePath = path.resolve(process.cwd(), 'data', 'snapshots', `gw_${gameweek}`, 'manager_decisions.json');
    const directRaw = LiveDataCache.readTextSync(archivePath);
    if (!directRaw) {
      // Search backwards for the most recent archived gameweek (e.g. GW3 if GW4 is not yet played)
      for (let gw = gameweek - 1; gw >= 1; gw--) {
        const fallbackPath = path.resolve(process.cwd(), 'data', 'snapshots', `gw_${gw}`, 'manager_decisions.json');
        const raw = LiveDataCache.readTextSync(fallbackPath);
        if (raw) {
          try {
            return JSON.parse(raw);
          } catch (err: any) {
            // ignore fallback parse error
          }
        }
      }

      // If backwards search did not find any (e.g. for GW1 or GW2), search forwards for nearest available snapshot
      for (let gw = gameweek + 1; gw <= 38; gw++) {
        const fallbackPath = path.resolve(process.cwd(), 'data', 'snapshots', `gw_${gw}`, 'manager_decisions.json');
        const raw = LiveDataCache.readTextSync(fallbackPath);
        if (raw) {
          try {
            return JSON.parse(raw);
          } catch (err: any) {
            // ignore fallback parse error
          }
        }
      }
      return null;
    }
    try {
      return JSON.parse(directRaw);
    } catch (err: any) {
      console.warn(`[ManagerSnapshotService] Failed to load snapshot for GW${gameweek}: ${err.message}`);
      return null;
    }
  }

  /**
   * Look up a manager profile by ID from archived decisions or fallback cohort
   */
  public static getLeaderProfile(managerId: number, targetGw: number = 4): ManagerGWDecisionSnapshot | null {
    const archive = this.loadSnapshot(targetGw);
    if (archive?.decisions) {
      return archive.decisions.find(d => d.manager_id === managerId) || null;
    }
    return null;
  }

  /**
   * Capture live pre-deadline or post-deadline manager decision snapshots for top managers
   */
  public static async captureTopManagerSnapshots(season: string = '2026-27', targetGw: number = 4, sampleLimit: number = 200): Promise<ManagerGWDecisionSnapshot[]> {
    const decisions: ManagerGWDecisionSnapshot[] = [];
    try {
      const maxPages = Math.min(10, Math.ceil(sampleLimit / 50));
      const allResults: any[] = [];

      for (let page = 1; page <= maxPages; page++) {
        try {
          const standingsUrl = `${this.FPL_BASE_URL}/leagues-classic/314/standings/?page_standings=${page}`;
          const standingsRes = await axios.get(standingsUrl, { headers: this.getHeaders(), timeout: 10000 });
          const results = standingsRes.data.standings?.results || [];
          allResults.push(...results);
        } catch (pageErr: any) {
          console.warn(`[ManagerSnapshotService] Standings page ${page} fetch notice:`, pageErr.message);
        }
      }

      const batchSize = 10;
      const targetCount = Math.min(sampleLimit, allResults.length);

      for (let i = 0; i < targetCount; i += batchSize) {
        const batch = allResults.slice(i, i + batchSize);
        const batchPromises = batch.map(async (mgr) => {
          try {
            const [histRes, picksRes, xfersRes] = await Promise.all([
              axios.get(`${this.FPL_BASE_URL}/entry/${mgr.entry}/history/`, { headers: this.getHeaders(), timeout: 8000 }),
              axios.get(`${this.FPL_BASE_URL}/entry/${mgr.entry}/event/${targetGw}/picks/`, { headers: this.getHeaders(), timeout: 8000 }),
              axios.get(`${this.FPL_BASE_URL}/entry/${mgr.entry}/transfers/`, { headers: this.getHeaders(), timeout: 8000 })
            ]);

            const chipsUsed = histRes.data?.chips || [];
            const currentPickData = picksRes.data || {};
            const picks = currentPickData.picks || [];

            if (picks.length === 0) return null;

            const squad_15 = picks.map((p: any) => p.element);
            const starting_xi = picks.filter((p: any) => p.position <= 11).map((p: any) => p.element);
            const capObj = picks.find((p: any) => p.is_captain);
            const vcObj = picks.find((p: any) => p.is_vice_captain);

            const gwTransfers = (xfersRes.data || []).filter((t: any) => t.event === targetGw);
            const transfers_in = gwTransfers.map((t: any) => t.element_in);
            const transfers_out = gwTransfers.map((t: any) => t.element_out);

            const snap: ManagerGWDecisionSnapshot = {
              season,
              gameweek: targetGw,
              manager_id: mgr.entry,
              manager_name: mgr.player_name,
              team_name: mgr.entry_name,
              overall_rank: mgr.rank,
              gw_rank: currentPickData.entry_history?.rank,
              total_points: mgr.total,
              gw_points: currentPickData.entry_history?.points,
              chips_used: chipsUsed,
              active_chip: currentPickData.active_chip || null,
              squad_15,
              starting_xi,
              captain_id: capObj ? capObj.element : null,
              vice_captain_id: vcObj ? vcObj.element : null,
              transfers_in,
              transfers_out,
              bank: currentPickData.entry_history?.bank || 0,
              team_value: currentPickData.entry_history?.value || 1000,
              timestamp: Date.now()
            };

            return snap;
          } catch (mgrErr: any) {
            return null;
          }
        });

        const batchResults = await Promise.all(batchPromises);
        batchResults.forEach(res => {
          if (res) decisions.push(res);
        });

        if (i + batchSize < targetCount) {
          await new Promise(r => setTimeout(r, 150));
        }
      }

      if (decisions.length > 0) {
        this.saveSnapshot(season, targetGw, decisions);
      }
    } catch (err: any) {
      console.warn(`[ManagerSnapshotService] Live capture failed: ${err.message}`);
    }
    return decisions;
  }

  /**
   * Calculate Chip-Normalized 0-Chip Equivalent Score for a manager.
   * - Deducts 1x captain points for Triple Captain (3xc).
   * - Deducts bench points for Bench Boost (bboost).
   * - Excludes active Free Hit (freehit) or Wildcard (wildcard) in target GW.
   */
  public static calculateNormalizedScore(
    snap: ManagerGWDecisionSnapshot,
    playerPointsMap?: Map<number, number>
  ): { normalizedScore: number; isEligibleForCohort: boolean; chipDeduction: number } {
    // Exclude active Free Hit or Wildcard in target GW as non-organic 1-GW punts
    if (snap.active_chip === 'freehit' || snap.active_chip === 'wildcard') {
      return { normalizedScore: 0, isEligibleForCohort: false, chipDeduction: 0 };
    }

    let deduction = 0;
    const chips = snap.chips_used || [];

    for (const chip of chips) {
      // NEVER deduct for chips played in future gameweeks!
      if (chip.event > snap.gameweek) {
        continue;
      }

      // 1. If exact authentic points_deducted is already resolved and stored on the chip
      if (typeof (chip as any).points_deducted === 'number') {
        deduction += (chip as any).points_deducted;
        continue;
      }

      // 2. Check disk cache of authentic historical deductions
      const cached = this.getCachedChipDeduction(snap.manager_id, chip.event, chip.name);
      if (cached !== null) {
        deduction += cached;
        continue;
      }

      // 3. Dynamic derivation fallback for live un-cached events
      if (chip.name === '3xc') {
        const eventPoints = chip.event === snap.gameweek 
          ? (playerPointsMap || this.loadPlayerPoints(chip.event))
          : this.loadPlayerPoints(chip.event);
        
        let capPts: number | null = null;
        let capId = snap.captain_id;

        if (chip.event !== snap.gameweek) {
          const pastArchive = this.loadSnapshot(chip.event);
          const pastDec = pastArchive?.decisions?.find(d => d.manager_id === snap.manager_id);
          if (pastDec?.captain_id) capId = pastDec.captain_id;
        }

        if (capId && eventPoints?.has(capId)) {
          capPts = eventPoints.get(capId) || 0;
        }

        deduction += (capPts !== null ? capPts : 0);
      } else if (chip.name === 'bboost') {
        const eventPoints = chip.event === snap.gameweek
          ? (playerPointsMap || this.loadPlayerPoints(chip.event))
          : this.loadPlayerPoints(chip.event);
        
        let benchPts: number | null = null;
        let dec: ManagerGWDecisionSnapshot | null = chip.event === snap.gameweek ? snap : null;

        if (chip.event !== snap.gameweek) {
          const pastArchive = this.loadSnapshot(chip.event);
          const pastDec = pastArchive?.decisions?.find(d => d.manager_id === snap.manager_id);
          if (pastDec) dec = pastDec;
        }

        if (dec && dec.squad_15 && dec.starting_xi && eventPoints) {
          const startingSet = new Set(dec.starting_xi);
          const benchPlayers = dec.squad_15.filter(id => !startingSet.has(id));
          benchPts = benchPlayers.reduce((sum, id) => sum + (eventPoints.get(id) || 0), 0);
        }

        deduction += (benchPts !== null ? benchPts : 0);
      }
      // Note: Free Hit and Wildcard do not grant bonus points or extra player slots;
      // when active in the target gameweek, they are excluded from the organic cohort via the active_chip check.
      // In subsequent gameweeks, past Free Hit or Wildcard does not incur any deduction.
    }

    const normalizedScore = Math.max(0, snap.total_points - deduction);
    return { normalizedScore, isEligibleForCohort: true, chipDeduction: deduction };
  }

  /**
   * Calculate live dynamic Top Manager Insights from snapshots or live API
   */
  public static async getDynamicTopManagerInsight(
    players: Array<{ id: number; web_name: string; selected_by_percent?: string; element_type?: number; cost?: number; now_cost?: number }>,
    targetGw: number,
    configPartial?: Partial<EliteIntelligenceConfig>
  ): Promise<TopManagerInsight> {
    const config: EliteIntelligenceConfig = {
      ...DEFAULT_INTELLIGENCE_CONFIG,
      ...(configPartial || {})
    };

    await LiveDataCache.warmLiveData(targetGw, targetGw + 1);
    let decisions: ManagerGWDecisionSnapshot[] = [];
    const archive = this.loadSnapshot(targetGw);
    if (archive && archive.decisions && archive.decisions.length > 0) {
      decisions = archive.decisions;
    } else {
      try {
        // Perform fast live sample of top 25 leaders
        decisions = await this.captureTopManagerSnapshots('2026-27', targetGw, 25);
      } catch (err: any) {
        console.warn(`[ManagerSnapshotService] Live capture failed for GW${targetGw}:`, err.message);
        decisions = [];
      }
    }

    // Load exact gameweek player points map for targetGw if available, fallback to player.event_points
    const exactPlayerPointsMap = this.loadPlayerPoints(targetGw);
    const playerPointsMap = exactPlayerPointsMap || new Map<number, number>();
    if (!exactPlayerPointsMap) {
      players.forEach(p => {
        if ((p as any).event_points !== undefined) {
          playerPointsMap.set(p.id, (p as any).event_points);
        }
      });
    }

    // Normalize manager scores and filter eligible leaders
    const normalizedLeaders = decisions
      .map(d => {
        const norm = this.calculateNormalizedScore(d, playerPointsMap);
        return {
          ...d,
          normalized_total_points: norm.normalizedScore,
          chip_deduction: norm.chipDeduction,
          is_chip_normalized: norm.chipDeduction > 0,
          is_eligible_cohort: norm.isEligibleForCohort
        };
      })
      .filter(d => d.is_eligible_cohort);

    // Sort by normalized score descending
    normalizedLeaders.sort((a, b) => b.normalized_total_points - a.normalized_total_points || a.overall_rank - b.overall_rank);

    let leadersToUse = normalizedLeaders.length > 0 ? normalizedLeaders : decisions;

    // Fallback if target gameweek snapshot not yet available: dynamically load latest available archived cohort
    if (leadersToUse.length === 0) {
      for (let gw = 38; gw >= 1; gw--) {
        const fallbackArchive = this.loadSnapshot(gw);
        if (fallbackArchive?.decisions && fallbackArchive.decisions.length > 0) {
          const fbDecisions = fallbackArchive.decisions;
          const fbPoints = this.loadPlayerPoints(gw) || new Map<number, number>();
          leadersToUse = fbDecisions
            .map(d => {
              const norm = this.calculateNormalizedScore(d, fbPoints);
              return {
                ...d,
                normalized_total_points: norm.normalizedScore,
                chip_deduction: norm.chipDeduction,
                is_chip_normalized: norm.chipDeduction > 0,
                is_eligible_cohort: norm.isEligibleForCohort
              };
            })
            .filter(d => d.is_eligible_cohort);
          if (leadersToUse.length > 0) break;
        }
      }
    }

    // Deduplicate leaders by manager_id to ensure strictly unique entries
    const seenManagerIds = new Set<number>();
    leadersToUse = leadersToUse.filter(d => {
      const id = d.manager_id;
      if (!id || seenManagerIds.has(id)) return false;
      seenManagerIds.add(id);
      return true;
    });

    const eligibleManagers = leadersToUse.length;

    // Ensure sampleLeaders includes top normalized leaders AND guarantees representation of pure 0-chip managers
    const topNormalized = leadersToUse.filter(d => Boolean((d.chips_used && d.chips_used.length > 0) || (d.chip_deduction && d.chip_deduction > 0) || d.is_chip_normalized));
    const zeroChipLeaders = leadersToUse.filter(d => (!d.chips_used || d.chips_used.length === 0) && !d.chip_deduction && !d.is_chip_normalized);

    // Merge: Top 50 normalized leaders + all pure 0-chip leaders in the cohort (deduplicated)
    const combinedSample: ManagerGWDecisionSnapshot[] = [];
    const addedIds = new Set<number>();

    for (const m of topNormalized.slice(0, 50)) {
      if (!addedIds.has(m.manager_id)) {
        combinedSample.push(m);
        addedIds.add(m.manager_id);
      }
    }

    for (const m of zeroChipLeaders) {
      if (!addedIds.has(m.manager_id)) {
        combinedSample.push(m);
        addedIds.add(m.manager_id);
      }
    }

    const sampleLeaders = combinedSample.map(d => ({
      rank: d.overall_rank,
      entry: d.manager_id,
      manager_name: d.manager_name || 'Elite Manager',
      team_name: d.team_name || 'FPL Squad',
      total_points: d.total_points,
      normalized_total_points: d.normalized_total_points ?? d.total_points,
      chip_deduction: d.chip_deduction ?? 0,
      is_chip_normalized: Boolean(d.is_chip_normalized || (d.chip_deduction && d.chip_deduction > 0)),
      chips_used: d.chips_used || []
    }));

    const playerMap = new Map(players.map(p => [p.id, p]));
    const posMap: Record<number, string> = { 1: 'GKP', 2: 'DEF', 3: 'MID', 4: 'FWD' };

    // Tally canonical decision counts
    interface DecisionTally {
      squadCount: number;
      startCount: number;
      captainCount: number;
      viceCaptainCount: number;
      transfersInCount: number;
      transfersOutCount: number;
    }
    const tallies = new Map<number, DecisionTally>();
    const getTally = (pid: number): DecisionTally => {
      let t = tallies.get(pid);
      if (!t) {
        t = {
          squadCount: 0,
          startCount: 0,
          captainCount: 0,
          viceCaptainCount: 0,
          transfersInCount: 0,
          transfersOutCount: 0
        };
        tallies.set(pid, t);
      }
      return t;
    };

    leadersToUse.forEach(d => {
      const squad = new Set(d.squad_15 || []);
      const starting = new Set(d.starting_xi || []);
      const xfersIn = new Set(d.transfers_in || []);
      const xfersOut = new Set(d.transfers_out || []);

      squad.forEach(pid => {
        const t = getTally(pid);
        t.squadCount += 1;
        if (starting.has(pid)) {
          t.startCount += 1;
        }
      });

      if (d.captain_id) {
        getTally(d.captain_id).captainCount += 1;
      }
      if (d.vice_captain_id) {
        getTally(d.vice_captain_id).viceCaptainCount += 1;
      }

      // Manager participation counts
      xfersIn.forEach(pid => {
        getTally(pid).transfersInCount += 1;
      });
      xfersOut.forEach(pid => {
        getTally(pid).transfersOutCount += 1;
      });
    });

    const consensusDetails: EliteConsensusDetail[] = [];

    tallies.forEach((t, pid) => {
      const p = playerMap.get(pid);
      const benchCount = Math.max(0, t.squadCount - t.startCount);

      const ownershipRate = eligibleManagers > 0 ? Math.min(1.0, Math.max(0, t.squadCount / eligibleManagers)) : 0;
      const startRate = eligibleManagers > 0 ? Math.min(1.0, Math.max(0, t.startCount / eligibleManagers)) : 0;
      const benchRate = eligibleManagers > 0 ? Math.min(1.0, Math.max(0, benchCount / eligibleManagers)) : 0;
      const captainRate = eligibleManagers > 0 ? Math.min(1.0, Math.max(0, t.captainCount / eligibleManagers)) : 0;
      const viceCaptainRate = eligibleManagers > 0 ? Math.min(1.0, Math.max(0, t.viceCaptainCount / eligibleManagers)) : 0;
      // Manager participation rates (managers who made the transfer / eligible managers)
      const transfersInRate = eligibleManagers > 0 ? Math.min(1.0, Math.max(0, t.transfersInCount / eligibleManagers)) : 0;
      const transfersOutRate = eligibleManagers > 0 ? Math.min(1.0, Math.max(0, t.transfersOutCount / eligibleManagers)) : 0;

      // Conviction model (ordinal score)
      const rawConviction = (startRate * config.startWeight) + (captainRate * config.captainWeight) - (benchRate * config.benchPenalty);
      const convictionScore = Math.round(rawConviction * 1000) / 1000;
      const convictionIndex = Math.round(convictionScore * 100);

      // Derived classifications
      const effectiveMinBenchRate = eligibleManagers >= 20 
        ? 0.05 
        : (eligibleManagers > 0 ? Math.min(config.benchEnablerMinBenchRate, 2 / eligibleManagers) : 0.25);
      const position = p?.element_type ? (posMap[p.element_type] || 'MID') : 'MID';

      // Universal Starting Weapon classification across all gameweeks (GW1 to GW38):
      // 1. Majority Consensus: startRate >= 50%
      // 2. High-Ownership Cusp Anchor: ownershipRate >= 75% && startRate >= 40%
      // 3. High-Conviction Core Starters on the Cusp (Near-Zero Benching):
      //    - Outfield core starters with startRate >= 40% and near-zero benching (benchCount <= 2)
      //    - Key defensive pillars with startRate >= 35% and near-zero benching (benchCount <= 2)
      const isStartingWeapon = (startRate >= config.startingWeaponMinStartRate) ||
        (ownershipRate >= 0.75 && startRate >= 0.40) ||
        (startRate >= 0.40 && benchCount <= 2) ||
        (position === 'DEF' && startRate >= 0.35 && benchCount <= 2);

      const isBenchEnabler = benchRate >= effectiveMinBenchRate && !isStartingWeapon;
      // Two-condition hard-lock rule: requires both conviction threshold AND starting weapon threshold
      const qualifiesForHardLock = convictionScore >= config.hardLockMinConviction && isStartingWeapon;
      const cost = p?.now_cost || p?.cost || 0;
      const rawP = p as any;
      const fullName = rawP?.first_name && rawP?.second_name ? `${rawP.first_name} ${rawP.second_name}` : (p?.web_name || `Player ${pid}`);

      consensusDetails.push({
        id: pid,
        web_name: p?.web_name || `Player ${pid}`,
        full_name: fullName,
        code: rawP?.code,
        team_code: rawP?.team_code || rawP?.team,
        team_name: rawP?.team_name,
        team_short_name: rawP?.team_short_name,
        position,
        cost,
        squadCount: t.squadCount,
        startCount: t.startCount,
        benchCount,
        captainCount: t.captainCount,
        viceCaptainCount: t.viceCaptainCount,
        transfersInCount: t.transfersInCount,
        transfersOutCount: t.transfersOutCount,
        eligibleManagers,
        ownershipRate: Math.round(ownershipRate * 1000) / 1000,
        startRate: Math.round(startRate * 1000) / 1000,
        benchRate: Math.round(benchRate * 1000) / 1000,
        captainRate: Math.round(captainRate * 1000) / 1000,
        viceCaptainRate: Math.round(viceCaptainRate * 1000) / 1000,
        transfersInRate: Math.round(transfersInRate * 1000) / 1000,
        transfersOutRate: Math.round(transfersOutRate * 1000) / 1000,
        convictionScore,
        convictionIndex,
        isStartingWeapon,
        isBenchEnabler,
        qualifiesForHardLock
      });
    });

    // Rank by convictionScore descending, then ownershipRate descending
    consensusDetails.sort((a, b) => b.convictionScore - a.convictionScore || b.ownershipRate - a.ownershipRate);

    // Extract Consensus Captain & Captaincy Distribution across Elite Cohort
    const captainSorted = [...consensusDetails]
      .filter(d => (d.captainRate || 0) > 0 || (d.captainCount || 0) > 0)
      .sort((a, b) => b.captainCount - a.captainCount || b.captainRate - a.captainRate);

    const consensusCaptain = captainSorted[0] ? {
      id: captainSorted[0].id,
      web_name: captainSorted[0].web_name,
      full_name: captainSorted[0].full_name || captainSorted[0].web_name,
      code: captainSorted[0].code,
      team_code: captainSorted[0].team_code,
      team_name: captainSorted[0].team_name,
      team_short_name: captainSorted[0].team_short_name,
      position: captainSorted[0].position,
      cost: captainSorted[0].cost,
      captainRate: captainSorted[0].captainRate,
      captainPercentage: Math.min(100, Math.round((captainSorted[0].captainRate || 0) * 100)),
      captainCount: captainSorted[0].captainCount,
      eligibleManagers,
    } : undefined;

    const consensusViceCaptain = captainSorted[1] ? {
      id: captainSorted[1].id,
      web_name: captainSorted[1].web_name,
      full_name: captainSorted[1].full_name || captainSorted[1].web_name,
      code: captainSorted[1].code,
      team_code: captainSorted[1].team_code,
      team_name: captainSorted[1].team_name,
      team_short_name: captainSorted[1].team_short_name,
      position: captainSorted[1].position,
      cost: captainSorted[1].cost,
      captainRate: captainSorted[1].captainRate,
      captainPercentage: Math.min(100, Math.round((captainSorted[1].captainRate || 0) * 100)),
      captainCount: captainSorted[1].captainCount,
      eligibleManagers,
    } : undefined;

    const captaincyDistribution = captainSorted.slice(0, 5).map(d => ({
      id: d.id,
      web_name: d.web_name,
      full_name: d.full_name || d.web_name,
      code: d.code,
      team_code: d.team_code,
      team_name: d.team_name,
      team_short_name: d.team_short_name,
      position: d.position,
      cost: d.cost,
      captainRate: d.captainRate,
      captainPercentage: Math.min(100, Math.round((d.captainRate || 0) * 100)),
      captainCount: d.captainCount,
    }));

    // Calculate market disagreement rating (0.0 to 1.0)
    let totalDiff = 0;
    let count = 0;
    consensusDetails.slice(0, 10).forEach(cd => {
      const p = playerMap.get(cd.id);
      if (p) {
        const cohortOwnership = cd.ownershipRate * 100;
        const generalOwnership = parseFloat(p.selected_by_percent || "0");
        totalDiff += Math.abs(cohortOwnership - generalOwnership);
        count++;
      }
    });

    const avgDiff = count > 0 ? totalDiff / count : 25.0;
    const marketDisagreementRating = Math.min(0.85, Math.max(0.15, Math.round((avgDiff / 100) * 100) / 100));

    const eliteConsensusPicks = consensusDetails
      .filter(d => d.isStartingWeapon)
      .slice(0, 10)
      .map(d => d.web_name);

    const pureZeroChipCount = leadersToUse.filter(m => (!m.chips_used || m.chips_used.length === 0) && !m.chip_deduction).length;
    const normalizedChipCount = leadersToUse.filter(m => m.chip_deduction && m.chip_deduction > 0).length;

    return {
      gameweek: targetGw,
      noChipLeaderCount: leadersToUse.length,
      eligibleManagers,
      pureZeroChipCount,
      normalizedChipCount,
      sampleLeaders,
      marketDisagreementRating,
      eliteConsensusPicks: eliteConsensusPicks.length > 0 
        ? eliteConsensusPicks 
        : consensusDetails.slice(0, 10).map(d => d.web_name),
      consensusDetails,
      consensusCaptain,
      consensusViceCaptain,
      captaincyDistribution
    };
  }
}
