import fs from 'fs';
import path from 'path';
import axios from 'axios';
import { FPLService } from '../index.js';
import { OracleFactory, XPOracle } from './ingestion.js';
import { solveOptimalSquad, solveStartingXI, solveCaptain, solveOptimalTransfers } from './lp-solver.js';
import { SquadState, getSellingPrice } from './simulator.js';
import { getParamsForRiskMode } from './projection.js';
import { loadWeights } from './weights-loader.js';
import { LiveDataCache } from './live-data-cache.js';

const DEFAULT_PARAMETERS = loadWeights('baseline');

export interface CareerPlayer {
  id: number;
  web_name: string;
  position: 'GKP' | 'DEF' | 'MID' | 'FWD';
  cost: number; // in £0.1m, e.g. 100 = 10.0m
  costDisplay: string;
  team_short_name: string;
  points: number;
  minutes: number;
  isCaptain: boolean;
  isViceCaptain: boolean;
  multiplier: number;
  isAutoSubIn?: boolean;
  isAutoSubOut?: boolean;
  xP?: number;
}

export interface CareerGameweek {
  gameweek: number;
  startingXI: CareerPlayer[];
  bench: CareerPlayer[];
  captain: CareerPlayer;
  viceCaptain: CareerPlayer;
  activeCaptain: CareerPlayer;
  transfersIn: { id: number; name: string; position: string; cost: number; costDisplay: string }[];
  transfersOut: { id: number; name: string; position: string; cost: number; sellPrice: number; costDisplay: string }[];
  isRolledTransfer: boolean;
  freeTransfersAvailable: number;
  freeTransfersRemaining: number;
  hitsTaken: number;
  hitCostPoints: number;
  autoSubs: { outPlayer: string; inPlayer: string; points: number }[];
  grossPoints: number;
  netPoints: number;
  expectedPoints?: number;
  cumulativePoints: number;
  bank: number;
  bankDisplay: string;
  squadValue: number;
  teamValue: number;
  teamValueDisplay: string;
  chipActive?: string;
  isFrozen?: boolean;
  decisionLog: string;
  averageScore?: number;
  humanComparison?: {
    gameweek: number;
    transfers: number;
    transfersCost: number;
    grossPoints: number;
    netPoints: number;
    cumulativePoints: number;
    overallRank?: number;
    alphaDelta: number;
    cumulativeAlphaDelta: number;
    startingXI?: CareerPlayer[];
    bench?: CareerPlayer[];
    captain?: CareerPlayer;
    viceCaptain?: CareerPlayer;
    transfersIn?: { id?: number; name: string; position?: string; costDisplay?: string }[];
    transfersOut?: { id?: number; name: string; position?: string; costDisplay?: string }[];
    activeChip?: string | null;
    isFinalized?: boolean;
  };
}

export interface CareerSeasonPayload {
  mode: 'autonomous' | 'synced' | 'forward';
  teamId?: string;
  managerName?: string;
  teamName?: string;
  fuel: string;
  riskMode: string;
  scenario?: 'quant' | 'template';
  forwardSource?: 'autonomous' | 'synced' | 'duel';
  syncedSource?: 'frozen' | 'dynamic';
  startGw: number;
  endGw: number;
  totalPoints: number;
  basePoints?: number;
  forwardPoints?: number;
  totalHitsCost: number;
  totalTransfersMade: number;
  totalTransfersRolled: number;
  finalBank: string;
  finalTeamValue: string;
  humanSummary?: {
    totalPoints: number;
    totalHitsCost: number;
    totalTransfersMade: number;
    currentOverallRank: number;
    netAlphaVsHuman: number;
  };
  chipInventory?: {
    currentSet: string;
    deadlineGw: number;
    chips: { name: string; label: string; status: 'AVAILABLE' | 'USED' | 'EXPIRED'; usedInGw?: number }[];
  };
  gameweeks: CareerGameweek[];
}

export class CareerService {
  private static FPL_BASE = 'https://fantasy.premierleague.com/api';
  private static autonomousCache: Map<string, { payload: CareerSeasonPayload; timestamp: number }> = new Map();
  private static CACHE_TTL = 60 * 1000; // 1 minute
  private static liveStatsCache: Map<number, { stats: Record<number, { points: number; minutes: number; canAutoSubOut?: boolean }>; timestamp: number }> = new Map();
  private static LIVE_CACHE_TTL = 45 * 1000; // 45 seconds for live matchday updates

  private static isEligibleForAutoSub(
    playerId: number,
    gw: number,
    baseData: any,
    stats: Record<number, { points: number; minutes: number; canAutoSubOut?: boolean }>
  ): boolean {
    const st = stats[playerId];
    if (st && (st.minutes || 0) > 0) return false;
    if (st && typeof st.canAutoSubOut === 'boolean') {
      return st.canAutoSubOut;
    }
    const currentEventId = baseData?.currentEventId || 1;
    if (gw < currentEventId) {
      return true;
    }
    const pl = baseData?.players?.find((p: any) => p.id === playerId);
    if (!pl?.team || !Array.isArray(baseData?.fixtures)) return false;
    const teamFixtures = baseData.fixtures.filter((f: any) => f.event === gw && (f.team_h === pl.team || f.team_a === pl.team));
    if (teamFixtures.length === 0) return true;
    return teamFixtures.every((f: any) => Boolean(f.finished || f.finished_provisional));
  }

  /**
   * Official FPL formation-legal auto-substitution resolver (ID-based).
   * Strictly enforces: 1 GKP, >= 3 DEF, >= 2 MID, >= 1 FWD, and only swaps in bench players with minutes > 0.
   */
  private static resolveOfficialAutoSubs(
    xiIds: number[],
    benchIds: number[],
    getPos: (id: number) => string,
    gw: number,
    baseData: any,
    playerStats: Record<number, { points: number; minutes: number; canAutoSubOut?: boolean }>
  ): {
    finalStarters: number[];
    finalBench: number[];
    autoSubs: { outPlayer: string; inPlayer: string; points: number }[];
  } {
    const finalStarters = [...xiIds];
    const finalBench = [...benchIds];
    const autoSubs: { outPlayer: string; inPlayer: string; points: number }[] = [];

    const eligibleFlags = finalStarters.map(sid => this.isEligibleForAutoSub(sid, gw, baseData, playerStats));
    if (!eligibleFlags.some(Boolean)) {
      return { finalStarters, finalBench, autoSubs };
    }

    // Track total formation across all 11 XI slots (un-substituted 0-min starters remain on pitch
    // and still count toward the official FPL min formation: 1 GKP, >= 3 DEF, >= 2 MID, >= 1 FWD).
    const xiCounts: Record<string, number> = { GKP: 0, DEF: 0, MID: 0, FWD: 0 };
    finalStarters.forEach(sid => {
      const pos = getPos(sid);
      if (xiCounts[pos] !== undefined) xiCounts[pos]++;
    });

    const minPos: Record<string, number> = { GKP: 1, DEF: 3, MID: 2, FWD: 1 };
    const filledDnpIndices = new Set<number>();

    // 1. Goalkeeper auto-sub first
    const gkpDnpIdx = finalStarters.findIndex((sid, idx) => eligibleFlags[idx] && getPos(sid) === 'GKP');
    if (gkpDnpIdx !== -1) {
      const gkpBenchIdx = finalBench.findIndex(bid => getPos(bid) === 'GKP' && (playerStats[bid]?.minutes || 0) > 0);
      if (gkpBenchIdx !== -1) {
        const sid = finalStarters[gkpDnpIdx];
        const sub = finalBench[gkpBenchIdx];
        finalStarters[gkpDnpIdx] = sub;
        finalBench[gkpBenchIdx] = sid;
        filledDnpIndices.add(gkpDnpIdx);
        const pOut = baseData.players.find((p: any) => p.id === sid);
        const pIn = baseData.players.find((p: any) => p.id === sub);
        autoSubs.push({
          outPlayer: pOut ? pOut.web_name : `Player ${sid}`,
          inPlayer: pIn ? pIn.web_name : `Player ${sub}`,
          points: playerStats[sub]?.points || 0
        });
      }
    }

    // 2. Outfield auto-subs in strict bench priority order (Sub 1 -> Sub 2 -> Sub 3)
    for (let bIdx = 0; bIdx < finalBench.length; bIdx++) {
      const bid = finalBench[bIdx];
      const bPos = getPos(bid);
      if (bPos === 'GKP') continue;
      if ((playerStats[bid]?.minutes || 0) <= 0) continue;

      // Prefer replacing an unfilled DNP starter of the same position first (preserves exact formation),
      // otherwise replace the first unfilled outfield DNP starter whose removal keeps DEF>=3, MID>=2, FWD>=1.
      let targetIdx = finalStarters.findIndex((sid, idx) =>
        eligibleFlags[idx] && !filledDnpIndices.has(idx) && getPos(sid) === bPos
      );
      if (targetIdx === -1) {
        targetIdx = finalStarters.findIndex((sid, idx) => {
          if (!eligibleFlags[idx] || filledDnpIndices.has(idx)) return false;
          const sPos = getPos(sid);
          if (sPos === 'GKP') return false;
          return (xiCounts[sPos] - 1) >= (minPos[sPos] || 0);
        });
      }

      if (targetIdx !== -1) {
        const sid = finalStarters[targetIdx];
        const sPos = getPos(sid);
        finalStarters[targetIdx] = bid;
        finalBench[bIdx] = sid;
        filledDnpIndices.add(targetIdx);
        xiCounts[sPos]--;
        xiCounts[bPos]++;
        const pOut = baseData.players.find((p: any) => p.id === sid);
        const pIn = baseData.players.find((p: any) => p.id === bid);
        autoSubs.push({
          outPlayer: pOut ? pOut.web_name : `Player ${sid}`,
          inPlayer: pIn ? pIn.web_name : `Player ${bid}`,
          points: playerStats[bid]?.points || 0
        });
      }
    }

    return { finalStarters, finalBench, autoSubs };
  }

  /**
   * Applies official FPL formation-legal auto-subs and VC promotion to a locked Frozen CareerGameweek
   * once matchday fixtures finish (strictly enforcing 1 GKP, >= 3 DEF, >= 2 MID, >= 1 FWD).
   */
  private static applyOfficialAutoSubsToFrozenGw(
    g: CareerGameweek,
    baseData: any,
    stats: Record<number, { points: number; minutes: number; canAutoSubOut?: boolean }>
  ): void {
    if (!g.startingXI || g.startingXI.length === 0 || !g.bench || g.bench.length === 0) return;

    // 1. Vice-captain promotion if captain finished with 0 mins and VC featured
    if (
      g.captain &&
      g.viceCaptain &&
      this.isEligibleForAutoSub(g.captain.id, g.gameweek, baseData, stats) &&
      (stats[g.viceCaptain.id]?.minutes || 0) > 0
    ) {
      const capSlot = g.startingXI.find(p => p.id === g.captain.id);
      const vcSlot = g.startingXI.find(p => p.id === g.viceCaptain.id);
      if (capSlot && vcSlot && vcSlot.multiplier < 2) {
        const capMult = capSlot.multiplier || 2;
        capSlot.multiplier = 1;
        vcSlot.multiplier = capMult;
        g.activeCaptain = { ...vcSlot, isCaptain: true, multiplier: capMult };
      }
    }

    // 2. Check if any starter is eligible for auto-sub out
    const eligibleFlags = g.startingXI.map(p => this.isEligibleForAutoSub(p.id, g.gameweek, baseData, stats));
    if (!eligibleFlags.some(Boolean)) return;

    // Track total formation across all 11 XI slots (un-substituted 0-min starters remain on pitch)
    const xiCounts: Record<string, number> = { GKP: 0, DEF: 0, MID: 0, FWD: 0 };
    g.startingXI.forEach(p => {
      if (xiCounts[p.position] !== undefined) xiCounts[p.position]++;
    });

    const minPos: Record<string, number> = { GKP: 1, DEF: 3, MID: 2, FWD: 1 };
    const filledDnpIndices = new Set<number>();
    if (!Array.isArray(g.autoSubs)) g.autoSubs = [];

    // Goalkeeper auto-sub first
    const gkpDnpIdx = g.startingXI.findIndex((p, idx) => eligibleFlags[idx] && p.position === 'GKP');
    if (gkpDnpIdx !== -1) {
      const gkpBenchIdx = g.bench.findIndex(b => b.position === 'GKP' && (stats[b.id]?.minutes || 0) > 0);
      if (gkpBenchIdx !== -1) {
        const starter = g.startingXI[gkpDnpIdx];
        const sub = g.bench[gkpBenchIdx];
        g.startingXI[gkpDnpIdx] = { ...sub, isAutoSubIn: true, isAutoSubOut: false, multiplier: 1 };
        g.bench[gkpBenchIdx] = { ...starter, isAutoSubOut: true, isAutoSubIn: false, multiplier: 0 };
        filledDnpIndices.add(gkpDnpIdx);
        g.autoSubs.push({ outPlayer: starter.web_name, inPlayer: sub.web_name, points: sub.points || 0 });
      }
    }

    // Outfield auto-subs in strict bench priority order (Sub 1 -> Sub 2 -> Sub 3)
    for (let bIdx = 0; bIdx < g.bench.length; bIdx++) {
      const sub = g.bench[bIdx];
      if (sub.position === 'GKP' || sub.isAutoSubOut) continue;
      if ((stats[sub.id]?.minutes || 0) <= 0) continue;

      let targetIdx = g.startingXI.findIndex((p, idx) =>
        eligibleFlags[idx] && !filledDnpIndices.has(idx) && p.position === sub.position
      );
      if (targetIdx === -1) {
        targetIdx = g.startingXI.findIndex((p, idx) => {
          if (!eligibleFlags[idx] || filledDnpIndices.has(idx)) return false;
          if (p.position === 'GKP') return false;
          return (xiCounts[p.position] - 1) >= (minPos[p.position] || 0);
        });
      }

      if (targetIdx !== -1) {
        const starter = g.startingXI[targetIdx];
        g.startingXI[targetIdx] = { ...sub, isAutoSubIn: true, isAutoSubOut: false, multiplier: 1 };
        g.bench[bIdx] = { ...starter, isAutoSubOut: true, isAutoSubIn: false, multiplier: 0 };
        filledDnpIndices.add(targetIdx);
        xiCounts[starter.position]--;
        xiCounts[sub.position]++;
        g.autoSubs.push({ outPlayer: starter.web_name, inPlayer: sub.web_name, points: sub.points || 0 });
      }
    }
  }

  private static async getLiveOrStoredPlayerStats(
    gw: number,
    currentEventId?: number
  ): Promise<Record<number, { points: number; minutes: number; canAutoSubOut?: boolean }>> {
    const diskStats = this.getPlayerStats(gw);
    const hasNonZeroDiskStats = Object.values(diskStats).some(s => s.points !== 0 || s.minutes > 0);

    // Fetch live from official FPL API if this is the active gameweek or local snapshot has only 0s
    if (gw === currentEventId || !hasNonZeroDiskStats) {
      const cachedLive = this.liveStatsCache.get(gw);
      if (cachedLive && Date.now() - cachedLive.timestamp < this.LIVE_CACHE_TTL) {
        return cachedLive.stats;
      }

      try {
        const res = await axios.get(`${this.FPL_BASE}/event/${gw}/live/`, {
          headers: { 'User-Agent': 'Mozilla/5.0' },
          timeout: 6000
        });
        const elements = res.data?.elements || [];
        if (Array.isArray(elements) && elements.length > 0) {
          const liveStats: Record<number, { points: number; minutes: number; canAutoSubOut?: boolean }> = {};
          const pointsMap: Record<number, number> = {};
          for (const el of elements) {
            const pts = Number(el.stats?.total_points ?? 0);
            const mins = Number(el.stats?.minutes ?? 0);
            const canAutoSubOut = typeof el.stats?.can_auto_sub_out === 'boolean' ? el.stats.can_auto_sub_out : undefined;
            liveStats[el.id] = { points: pts, minutes: mins, canAutoSubOut };
            pointsMap[el.id] = pts;
          }

          if (Object.values(liveStats).some(s => s.points !== 0 || s.minutes > 0)) {
            this.liveStatsCache.set(gw, { stats: liveStats, timestamp: Date.now() });
            return liveStats;
          }
        }
      } catch (e: any) {
        console.warn(`[CareerService] Live points fetch fallback for GW${gw}:`, e.message);
      }
    }

    return diskStats;
  }

  private static getPlayerPoints(gw: number): Record<number, number> {
    const pointsPath = path.join(process.cwd(), `data/snapshots/gw_${gw}/player_points.json`);
    const rawText = LiveDataCache.readTextSync(pointsPath);
    if (rawText) {
      try {
        const raw = JSON.parse(rawText);
        const result: Record<number, number> = {};
        for (const k in raw) {
          result[parseInt(k, 10)] = Number(raw[k]);
        }
        return result;
      } catch (e) {
        console.warn(`[CareerService] Error reading player_points for GW${gw}:`, e);
      }
    }
    return {};
  }

  private static getPlayerStats(gw: number): Record<number, { points: number; minutes: number }> {
    const statsPath = path.join(process.cwd(), `data/snapshots/gw_${gw}/player_stats.json`);
    const pointsMap = this.getPlayerPoints(gw);
    const result: Record<number, { points: number; minutes: number }> = {};

    const rawText = LiveDataCache.readTextSync(statsPath);
    if (rawText) {
      try {
        const raw = JSON.parse(rawText);
        for (const k in raw) {
          result[parseInt(k, 10)] = {
            points: Number(raw[k].points ?? 0),
            minutes: Number(raw[k].minutes ?? 0)
          };
        }
      } catch (e) {
        console.warn(`[CareerService] Error reading player_stats for GW${gw}:`, e);
      }
    }

    // Defensive Reconciliation:
    // If player_points has positive points for a player (> 0), they unquestionably featured in real life.
    // If player_stats recorded 0 minutes and 0 points (e.g. from an incomplete/stale matchday snapshot),
    // self-heal from player_points so genuine point scorers are never falsely marked as 0-minute non-players.
    for (const k in pointsMap) {
      const id = parseInt(k, 10);
      const pts = pointsMap[id] ?? 0;
      if (pts > 0 && (!result[id] || (result[id].minutes === 0 && result[id].points === 0))) {
        result[id] = { points: pts, minutes: 90 };
      }
    }

    if (Object.keys(result).length === 0) {
      for (const k in pointsMap) {
        const pts = pointsMap[k];
        result[parseInt(k, 10)] = { points: pts, minutes: pts > 0 ? 90 : 0 };
      }
    }

    return result;
  }

  private static oracleCache = new Map<string, XPOracle>();

  /**
   * Reconstructs point-in-time player stats strictly from GW1..GW(targetGw-1) snapshots
   * when replaying historical gameweeks, eliminating future minutes/injury/xG leakage.
   */
  private static buildPointInTimePlayers(baseData: any, targetGw: number): any[] {
    const currentEventId = baseData.currentEventId || 1;
    const hasStartedCurGw = Array.isArray(baseData?.fixtures) && baseData.fixtures.some((f: any) => f.event === currentEventId && Boolean(f.started || f.finished));
    if (targetGw > currentEventId || (targetGw === currentEventId && !hasStartedCurGw) || !Array.isArray(baseData.players)) {
      return baseData.players || [];
    }

    const cumMins: Record<number, number> = {};
    const cumStarts: Record<number, number> = {};
    const cumPts: Record<number, number> = {};
    const recentPts: Record<number, number[]> = {};
    const formWindowStart = Math.max(1, targetGw - 4);

    for (let g = 1; g < targetGw; g++) {
      const statsFile = path.join(process.cwd(), `data/snapshots/gw_${g}/player_stats.json`);
      const statsRaw = LiveDataCache.readTextSync(statsFile);
      if (!statsRaw) continue;
      try {
        const statsObj = JSON.parse(statsRaw);
        for (const idStr of Object.keys(statsObj)) {
          const pid = Number(idStr);
          const st = statsObj[idStr];
          const mins = Number(st?.minutes || 0);
          const pts = Number(st?.points || 0);
          cumMins[pid] = (cumMins[pid] || 0) + mins;
          if (mins >= 60) cumStarts[pid] = (cumStarts[pid] || 0) + 1;
          cumPts[pid] = (cumPts[pid] || 0) + pts;
          if (g >= formWindowStart) {
            if (!recentPts[pid]) recentPts[pid] = [];
            recentPts[pid].push(pts);
          }
        }
      } catch { }
    }

    const completedGws = Math.max(0, targetGw - 1);

    // Load historical point-in-time prices from archived gw_N/fpl_native.csv (<= targetGw)
    // so overnight live GW15+ price changes never leak backwards into historical replays.
    const historicalCostMap: Record<number, number> = {};
    const teamShortById: Record<number, string> = {};
    if (Array.isArray(baseData.teams)) {
      for (const t of baseData.teams) {
        if (t?.id && t?.short_name) teamShortById[t.id] = String(t.short_name).toUpperCase();
      }
    }
    const posCodeByType: Record<number, string> = { 1: 'GKP', 2: 'DEF', 3: 'MID', 4: 'FWD' };
    let nativeCsvPath = '';
    for (let g = targetGw; g >= 1; g--) {
      const candidate = path.join(process.cwd(), `data/snapshots/gw_${g}/fpl_native.csv`);
      if (LiveDataCache.existsSync(candidate)) {
        nativeCsvPath = candidate;
        break;
      }
    }
    if (nativeCsvPath) {
      try {
        const rawBuf = LiveDataCache.readBufferSync(nativeCsvPath);
        if (!rawBuf) throw new Error('Missing native CSV buffer');
        const csvText = (rawBuf.length >= 2 && rawBuf[0] === 0xFF && rawBuf[1] === 0xFE)
          ? rawBuf.toString('utf16le')
          : rawBuf.toString('utf8').replace(/^\uFEFF/, '');
        const csvLines = csvText.split(/\r?\n/);
        const lookup = new Map<string, number>();
        const posNameCounts = new Map<string, number>();
        const posNameCost = new Map<string, number>();
        for (const rawLine of csvLines) {
          const line = rawLine.trim();
          if (!line) continue;
          const cols = line.split(',').map(c => c.trim().replace(/^"|"$/g, ''));
          if (cols.length < 6 || !cols[1] || !cols[3]) continue;
          const costFloat = parseFloat(cols[5]);
          if (isNaN(costFloat) || costFloat <= 0) continue;
          const posStr = cols[4] === 'GK' ? 'GKP' : cols[4].toUpperCase();
          const nameLow = cols[1].toLowerCase();
          const costInt = Math.round(costFloat * 10);
          lookup.set(`${cols[3].toUpperCase()}|${posStr}|${nameLow}`, costInt);
          const pnKey = `${posStr}|${nameLow}`;
          posNameCounts.set(pnKey, (posNameCounts.get(pnKey) || 0) + 1);
          posNameCost.set(pnKey, costInt);
        }
        for (const p of baseData.players) {
          const tShort = teamShortById[p.team] || '';
          const pPos = posCodeByType[p.element_type] || '';
          const wLow = (p.web_name || '').toLowerCase();
          const sLow = (p.second_name || '').toLowerCase();
          let matchedCost = lookup.get(`${tShort}|${pPos}|${wLow}`) ?? lookup.get(`${tShort}|${pPos}|${sLow}`);
          // Fallback for players who transferred clubs mid-August (e.g. Ndiaye EVE -> MCI) if (pos, name) is unique
          if (matchedCost === undefined) {
            if (posNameCounts.get(`${pPos}|${wLow}`) === 1) {
              matchedCost = posNameCost.get(`${pPos}|${wLow}`);
            } else if (posNameCounts.get(`${pPos}|${sLow}`) === 1) {
              matchedCost = posNameCost.get(`${pPos}|${sLow}`);
            }
          }
          if (matchedCost !== undefined) {
            historicalCostMap[p.id] = matchedCost;
          }
        }
      } catch { }
    }

    return baseData.players.map((p: any) => {
      const pid = p.id;
      const pitMins = completedGws > 0 ? (cumMins[pid] || 0) : 0;
      const pitStarts = completedGws > 0 ? (cumStarts[pid] || 0) : 0;
      const pitTotalPts = completedGws > 0 ? (cumPts[pid] || 0) : 0;
      const rec = recentPts[pid] || [];
      const pitForm = rec.length > 0 ? (rec.reduce((a, b) => a + b, 0) / rec.length) : 0;

      // Estimate point-in-time attacking rates strictly from past GW1..GW(targetGw-1) output
      let pitXG90 = 0;
      let pitXA90 = 0;
      if (pitMins >= 90) {
        const ptsPer90 = (pitTotalPts / pitMins) * 90;
        const nonAppPts = Math.max(0, ptsPer90 - 2.0);
        if (p.element_type === 4) { // FWD
          pitXG90 = Math.min(0.95, nonAppPts / 5.5);
          pitXA90 = Math.min(0.35, nonAppPts / 15.0);
        } else if (p.element_type === 3) { // MID
          pitXG90 = Math.min(0.70, nonAppPts / 9.5);
          pitXA90 = Math.min(0.55, nonAppPts / 9.5);
        } else if (p.element_type === 2) { // DEF
          pitXG90 = 0.04;
          pitXA90 = 0.06;
        }
      }

      return {
        ...p,
        now_cost: historicalCostMap[pid] ?? p.now_cost,
        minutes: pitMins,
        starts: pitStarts,
        total_points: pitTotalPts,
        form: pitForm.toFixed(1),
        expected_goals_per_90: pitXG90,
        expected_assists_per_90: pitXA90,
        threat: '0',
        creativity: '0',
        // Prevent current live GW injuries/suspensions from retroactively disqualifying past GWs
        status: 'a',
        chance_of_playing_next_round: 100
      };
    });
  }

  private static getOracleForGw(gw: number, baseData: any, fuel: string, riskMode: string): XPOracle {
    const cacheKey = `${gw}_${fuel}_${riskMode}_v${LiveDataCache.getVersion()}`;
    if (this.oracleCache.has(cacheKey)) {
      return this.oracleCache.get(cacheKey)!;
    }

    let csvPath = path.join(process.cwd(), `data/snapshots/gw_${gw}/fplform.csv`);
    if (fuel === 'native') {
      csvPath = path.join(process.cwd(), `data/snapshots/gw_${gw}/fpl_native.csv`);
    }

    if (!LiveDataCache.existsSync(csvPath)) {
      // Fallback backwards to closest snapshot or root CSV
      let found = false;
      for (let prev = gw - 1; prev >= 1; prev--) {
        const candidate = path.join(process.cwd(), `data/snapshots/gw_${prev}/${fuel === 'native' ? 'fpl_native.csv' : 'fplform.csv'}`);
        if (LiveDataCache.existsSync(candidate)) {
          csvPath = candidate;
          found = true;
          break;
        }
      }
      if (!found) {
        csvPath = path.join(process.cwd(), `data/${fuel === 'native' ? 'fpl_native.csv' : 'fplform.csv'}`);
      }
    }

    const currentEventId = baseData.currentEventId || 1;
    const hasStartedCurGw = Array.isArray(baseData?.fixtures) && baseData.fixtures.some((f: any) => f.event === currentEventId && Boolean(f.started || f.finished));
    const isHistoricalGw = gw < currentEventId || (gw === currentEventId && hasStartedCurGw);

    const pointInTimePlayers = this.buildPointInTimePlayers(baseData, gw);

    const oracle = OracleFactory.create(
      csvPath,
      pointInTimePlayers,
      fuel,
      baseData.fixtures,
      baseData.teams,
      gw,
      riskMode,
      undefined,
      isHistoricalGw
    );
    this.oracleCache.set(cacheKey, oracle);
    return oracle;
  }

  private static getOfficialAverageScore(baseData: any, gw: number, fallback: number = 50): number {
    if (Array.isArray(baseData?.events)) {
      const ev = baseData.events.find((e: any) => Number(e?.id) === gw);
      const avg = Number(ev?.average_entry_score || 0);
      if (avg > 0) return avg;
    }
    return fallback;
  }

  private static getDisambiguatedName(player: any, allPlayers: any[] = []): string {
    if (!player) return 'Player';
    const dupes = allPlayers.filter((p: any) => p.web_name === player.web_name);
    if (dupes.length > 1 && player.first_name) {
      return `${player.first_name[0]}. ${player.web_name}`;
    }
    return player.web_name;
  }

  private static mapPlayer(
    id: number,
    baseData: any,
    oracle: XPOracle,
    actualStats: Record<number, { points: number; minutes: number }>,
    isCaptain: boolean,
    isViceCaptain: boolean,
    multiplier: number,
    gw?: number
  ): CareerPlayer {
    const p = baseData.players.find((pl: any) => pl.id === id);
    const pos = (oracle.getPosition(id) || (p?.element_type === 1 ? 'GKP' : p?.element_type === 2 ? 'DEF' : p?.element_type === 3 ? 'MID' : 'FWD')).toUpperCase() as 'GKP' | 'DEF' | 'MID' | 'FWD';
    const cost = oracle.getCost(id);
    const teamObj = baseData.teams.find((t: any) => t.id === p?.team);
    const teamShort = teamObj ? teamObj.short_name : oracle.getTeam(id) || 'FPL';
    const stat = actualStats[id];
    const points = stat ? stat.points : 0;
    const minutes = stat ? stat.minutes : 0;
    const xP = gw ? Number((oracle.getXP(id, gw) || 0).toFixed(1)) : undefined;

    return {
      id,
      web_name: p ? this.getDisambiguatedName(p, baseData.players) : `Player ${id}`,
      position: pos,
      cost,
      costDisplay: `£${(cost / 10).toFixed(1)}m`,
      team_short_name: teamShort,
      points,
      minutes,
      isCaptain,
      isViceCaptain,
      multiplier,
      xP
    };
  }

  /**
   * Run the Autonomous Season Career from GW1 to endGw under official FPL human constraints.
   */
  private static orderBenchIds(benchIds: number[], oracle: XPOracle, gw: number): number[] {
    const gkpIds = benchIds.filter(id => oracle.getPosition(id) === 'GKP');
    const outfieldIds = benchIds.filter(id => oracle.getPosition(id) !== 'GKP');
    outfieldIds.sort((a, b) => {
      const xpA = typeof oracle.getXP === 'function' ? oracle.getXP(a, gw) : 0;
      const xpB = typeof oracle.getXP === 'function' ? oracle.getXP(b, gw) : 0;
      return xpB - xpA;
    });
    return [...gkpIds, ...outfieldIds];
  }

  public static async getAutonomousCareer(
    fuel: string = 'fplform',
    riskMode: string = 'safe',
    endGw?: number,
    scenario: 'quant' | 'template' = 'quant',
    bypassFreeze: boolean = false
  ): Promise<CareerSeasonPayload> {
    const baseData = await FPLService.getBaseData();
    const effectiveEndGw = (endGw !== undefined && !isNaN(endGw)) ? endGw : (baseData.currentEventId || 9);
    const cacheKey = `auto_${fuel}_${riskMode}_${scenario}_${effectiveEndGw}_v${LiveDataCache.getVersion()}`;
    const cached = !bypassFreeze ? this.autonomousCache.get(cacheKey) : undefined;
    if (cached && Date.now() - cached.timestamp < this.CACHE_TTL) {
      return cached.payload;
    }

    // 1. Check for locked historical decisions to ensure permanent historical immutability
    const historyFile = path.join(process.cwd(), 'data/snapshots/autonomous_career_history.json');
    let lockedGameweeks: CareerGameweek[] = [];
    const autoHistRaw = !bypassFreeze ? LiveDataCache.readTextSync(historyFile) : null;
    if (autoHistRaw) {
      try {
        const histData = JSON.parse(autoHistRaw);
        const normFuel = fuel === 'eye-test' ? 'eye_test' : fuel;
        const key = `${normFuel}_${riskMode}_${scenario}`;
        if (Array.isArray(histData[key])) {
          lockedGameweeks = JSON.parse(JSON.stringify(histData[key]));
        } else if (Array.isArray(histData[`${fuel}_${riskMode}_${scenario}`])) {
          lockedGameweeks = JSON.parse(JSON.stringify(histData[`${fuel}_${riskMode}_${scenario}`]));
        }
      } catch (e) {
        console.warn('[CareerService] Failed to read autonomous_career_history.json:', e);
      }
    }

    // If requested gameweek range is fully within locked historical decisions, return locked records directly
    if (lockedGameweeks.length > 0 && effectiveEndGw <= lockedGameweeks.length) {
      const gws = lockedGameweeks.slice(0, effectiveEndGw);

      // Update actual match points and pre-deadline expected points
      for (const g of gws) {
        g.isFrozen = true;
        if (g.expectedPoints === undefined || g.startingXI[0]?.xP === undefined) {
          let oracle: XPOracle | null = null;
          try {
            oracle = this.getOracleForGw(g.gameweek, baseData, fuel, riskMode);
          } catch { }

          if (oracle) {
            let expectedSum = 0;
            g.startingXI.forEach(p => {
              if (oracle && p.xP === undefined) {
                p.xP = Number((oracle.getXP(p.id, g.gameweek) || 0).toFixed(1));
              }
              const isCap = p.id === (g.activeCaptain?.id || g.captain?.id);
              const mult = isCap ? (g.activeCaptain?.multiplier || 2) : 1;
              if (p.xP !== undefined) {
                expectedSum += p.xP * mult;
              }
            });
            g.bench.forEach(p => {
              if (oracle && p.xP === undefined) {
                p.xP = Number((oracle.getXP(p.id, g.gameweek) || 0).toFixed(1));
              }
            });
            g.expectedPoints = Number(expectedSum.toFixed(1));
          }
        }

        const stats = await this.getLiveOrStoredPlayerStats(g.gameweek, baseData.currentEventId);
        if (Object.keys(stats).length > 0) {
          let gross = 0;
          let hasStats = false;
          g.startingXI.forEach(p => {
            if (stats[p.id]) {
              p.points = stats[p.id].points;
              p.minutes = stats[p.id].minutes;
              hasStats = true;
            }
            gross += p.points * p.multiplier;
          });
          g.bench.forEach(p => {
            if (stats[p.id]) {
              p.points = stats[p.id].points;
              p.minutes = stats[p.id].minutes;
            }
          });
          if (g.captain && stats[g.captain.id]) {
            g.captain.points = stats[g.captain.id].points;
            g.captain.minutes = stats[g.captain.id].minutes;
          }
          if (g.viceCaptain && stats[g.viceCaptain.id]) {
            g.viceCaptain.points = stats[g.viceCaptain.id].points;
            g.viceCaptain.minutes = stats[g.viceCaptain.id].minutes;
          }
          if (g.activeCaptain && stats[g.activeCaptain.id]) {
            g.activeCaptain.points = stats[g.activeCaptain.id].points;
            g.activeCaptain.minutes = stats[g.activeCaptain.id].minutes;
          }
          if (hasStats) {
            this.applyOfficialAutoSubsToFrozenGw(g, baseData, stats);
            gross = g.startingXI.reduce((sum, p) => sum + (p.points || 0) * (p.multiplier || 1), 0);
            g.grossPoints = gross;
            g.netPoints = gross - (g.hitCostPoints || 0);
            if (g.decisionLog && g.activeCaptain) {
              const capPts = g.activeCaptain.points * (g.activeCaptain.multiplier || 2);
              g.decisionLog = g.decisionLog.replace(
                /Captain:\s*([^(\n]+)\(\d+\s*pts\)/,
                `Captain: ${g.activeCaptain.web_name} (${capPts} pts)`
              );
            }
          }
        }
      }

      let runningTotal = 0;
      gws.forEach(g => {
        runningTotal += g.netPoints;
        g.cumulativePoints = runningTotal;
        g.averageScore = this.getOfficialAverageScore(baseData, g.gameweek, g.averageScore ?? 50);
      });

      const lastGw = gws[gws.length - 1];
      const payload: CareerSeasonPayload = {
        mode: 'autonomous',
        fuel,
        riskMode,
        scenario,
        startGw: 1,
        endGw: effectiveEndGw,
        totalPoints: runningTotal,
        totalHitsCost: gws.reduce((acc, g) => acc + (g.hitCostPoints || 0), 0),
        totalTransfersMade: gws.reduce((acc, g) => acc + (g.transfersIn?.length || 0), 0),
        totalTransfersRolled: gws.filter(g => g.isRolledTransfer).length,
        finalBank: lastGw ? lastGw.bankDisplay : '£0.0m',
        finalTeamValue: lastGw ? lastGw.teamValueDisplay : '£100.0m',
        chipInventory: {
          currentSet: (lastGw?.gameweek || 1) <= 19 ? 'Set 1 (GW1–19)' : 'Set 2 (GW20–38)',
          deadlineGw: (lastGw?.gameweek || 1) <= 19 ? 19 : 38,
          chips: [
            { name: 'WC', label: 'Wildcard', status: 'AVAILABLE' },
            { name: 'TC', label: 'Triple Captain', status: 'AVAILABLE' },
            { name: 'BB', label: 'Bench Boost', status: 'AVAILABLE' },
            { name: 'FH', label: 'Free Hit', status: 'AVAILABLE' }
          ]
        },
        gameweeks: gws
      };

      this.autonomousCache.set(cacheKey, { payload, timestamp: Date.now() });
      return payload;
    }

    const params = getParamsForRiskMode(riskMode, DEFAULT_PARAMETERS, scenario);
    let state: SquadState;
    const gameweeks: CareerGameweek[] = [];
    let totalTransfersMade = 0;
    let totalTransfersRolled = 0;
    let totalHitsCost = 0;
    let startGw = 1;

    if (lockedGameweeks.length > 0) {
      gameweeks.push(...lockedGameweeks);
      startGw = lockedGameweeks.length + 1;
      const lastLocked = lockedGameweeks[lockedGameweeks.length - 1];
      const lastLockedSquad = [...lastLocked.startingXI.map(p => p.id), ...lastLocked.bench.map(p => p.id)];
      const purchasePrices: Record<number, number> = {};
      const lastOracle = this.getOracleForGw(lockedGameweeks.length, baseData, fuel, riskMode);
      lastLockedSquad.forEach(id => {
        purchasePrices[id] = lastOracle.getCost(id);
      });

      state = {
        squad: lastLockedSquad,
        bank: lastLocked.bank,
        freeTransfers: lastLocked.freeTransfersRemaining,
        chipState: { 'WC': 1, 'FH': 1, 'BB': 1, 'TC': 1 },
        gameweek: lockedGameweeks.length,
        accumulatedScore: lastLocked.cumulativePoints,
        purchasePrices
      };

      totalTransfersMade = lockedGameweeks.reduce((acc, g) => acc + (g.transfersIn?.length || 0), 0);
      totalTransfersRolled = lockedGameweeks.filter(g => g.isRolledTransfer).length;
      totalHitsCost = lockedGameweeks.reduce((acc, g) => acc + (g.hitCostPoints || 0), 0);
    } else {
      const oracleGw1 = this.getOracleForGw(1, baseData, fuel, riskMode);
      const initialSquad = solveOptimalSquad(oracleGw1, 1, 1000, 8, params);
      let totalSpent = 0;
      const purchasePrices: Record<number, number> = {};
      initialSquad.forEach(id => {
        const cost = oracleGw1.getCost(id);
        totalSpent += cost;
        purchasePrices[id] = cost;
      });

      state = {
        squad: initialSquad,
        bank: 1000 - totalSpent,
        freeTransfers: 1, // Will earn 1 FT going into GW2
        chipState: { 'WC': 1, 'FH': 1, 'BB': 1, 'TC': 1 },
        gameweek: 1,
        accumulatedScore: 0,
        purchasePrices
      };
    }

    for (let gw = startGw; gw <= effectiveEndGw; gw++) {
      const oracle = this.getOracleForGw(gw, baseData, fuel, riskMode);
      const playerStats = await this.getLiveOrStoredPlayerStats(gw, baseData.currentEventId);
      const actualPoints: Record<number, number> = {};
      for (const id in playerStats) {
        actualPoints[id] = playerStats[id].points;
      }

      let transfersInList: any[] = [];
      let transfersOutList: any[] = [];
      let isRolled = false;
      let hitsTaken = 0;
      let hitCostPoints = 0;
      let freeTransfersAvailable = state.freeTransfers;

      // Handle Transfer decisions starting from GW2
      if (gw > 1) {
        // Evaluate single transfer first — only execute if the incoming player starts in the Starting XI this GW
        const tResult = solveOptimalTransfers(oracle, gw, state, 1, 8, params);
        const candidateXi = tResult && tResult.transfersIn.length > 0
          ? solveStartingXI(oracle, gw, tResult.squad, params)
          : [];
        if (tResult && tResult.transfersIn.length > 0 && candidateXi.includes(tResult.transfersIn[0])) {
          const inId = tResult.transfersIn[0];
          const outId = tResult.transfersOut[0];
          const inCost = oracle.getCost(inId);
          const outSell = getSellingPrice(oracle.getCost(outId), state.purchasePrices[outId] || oracle.getCost(outId));

          // Check if the transfer improves the squad
          state.squad = tResult.squad;
          state.bank = state.bank + outSell - inCost;
          delete state.purchasePrices[outId];
          state.purchasePrices[inId] = inCost;

          const pIn = baseData.players.find((p: any) => p.id === inId);
          const pOut = baseData.players.find((p: any) => p.id === outId);

          transfersInList.push({
            id: inId,
            name: pIn ? this.getDisambiguatedName(pIn, baseData.players) : `Player ${inId}`,
            position: oracle.getPosition(inId),
            cost: inCost,
            costDisplay: `£${(inCost / 10).toFixed(1)}m`
          });
          transfersOutList.push({
            id: outId,
            name: pOut ? this.getDisambiguatedName(pOut, baseData.players) : `Player ${outId}`,
            position: oracle.getPosition(outId),
            cost: oracle.getCost(outId),
            sellPrice: outSell,
            costDisplay: `£${(outSell / 10).toFixed(1)}m`
          });

          totalTransfersMade += 1;
          // Used 1 FT; bank rule: new FT added next week (max 5)
          state.freeTransfers = Math.min(5, Math.max(0, state.freeTransfers - 1) + 1);
        } else {
          isRolled = true;
          totalTransfersRolled += 1;
          state.freeTransfers = Math.min(5, state.freeTransfers + 1);
        }
      }

      // Starting XI and Captain selection
      const xiIds = solveStartingXI(oracle, gw, state.squad, params);
      const xiSet = new Set(xiIds);
      const rawBenchIds = state.squad.filter(id => !xiSet.has(id));
      const benchIds = this.orderBenchIds(rawBenchIds, oracle, gw);

      const { captain, viceCaptain } = solveCaptain(oracle, gw, xiIds, params);

      // Auto-substitutions calculation: Official FPL rules (min 3 DEF, min 2 MID, min 1 FWD, 1 GKP)
      const { finalStarters, finalBench, autoSubs } = this.resolveOfficialAutoSubs(
        xiIds,
        benchIds,
        (id) => oracle.getPosition(id),
        gw,
        baseData,
        playerStats
      );

      // Active captain check: if captain played 0 minutes, pass to vice-captain if vice-captain played > 0 minutes
      let activeCapId = captain;
      const vcStats = playerStats[viceCaptain] ?? { points: 0, minutes: 0 };
      if (this.isEligibleForAutoSub(captain, gw, baseData, playerStats) && vcStats.minutes > 0) {
        activeCapId = viceCaptain;
      }

      // Calculate Gross Points
      let grossPoints = 0;
      finalStarters.forEach(id => {
        const pts = actualPoints[id] ?? 0;
        if (id === activeCapId) {
          grossPoints += pts * 2;
        } else {
          grossPoints += pts;
        }
      });

      const netPoints = grossPoints - hitCostPoints;
      state.accumulatedScore += netPoints;

      // Calculate Squad & Team Value
      let squadValue = 0;
      state.squad.forEach(id => {
        squadValue += getSellingPrice(oracle.getCost(id), state.purchasePrices[id] || oracle.getCost(id));
      });
      const teamValue = squadValue + state.bank;

      // Construct Player View Models
      const startingXIModels: CareerPlayer[] = finalStarters.map(id => {
        const isCap = id === activeCapId;
        const isVc = id === viceCaptain && activeCapId !== viceCaptain;
        const pModel = this.mapPlayer(id, baseData, oracle, playerStats, isCap, isVc, isCap ? 2 : 1, gw);
        if (autoSubs.some(as => as.inPlayer === pModel.web_name)) {
          pModel.isAutoSubIn = true;
        }
        return pModel;
      });

      const benchModels: CareerPlayer[] = finalBench.map(id => {
        const pModel = this.mapPlayer(id, baseData, oracle, playerStats, false, false, 0, gw);
        if (autoSubs.some(as => as.outPlayer === pModel.web_name)) {
          pModel.isAutoSubOut = true;
        }
        return pModel;
      });

      const capModel = startingXIModels.find(p => p.id === captain) || this.mapPlayer(captain, baseData, oracle, playerStats, true, false, 2, gw);
      const vcModel = startingXIModels.find(p => p.id === viceCaptain) || this.mapPlayer(viceCaptain, baseData, oracle, playerStats, false, true, 1, gw);
      const activeCapModel = startingXIModels.find(p => p.id === activeCapId) || capModel;

      // Decision log sentence
      let log = '';
      if (gw === 1) {
        log = `Season kickoff. Squad built under £100.0m budget. Captain: ${activeCapModel.web_name} (${activeCapModel.points * 2} pts).`;
      } else if (isRolled) {
        log = `Rolled Free Transfer. Saved 1 FT for upcoming gameweeks (Banked: ${state.freeTransfers} FTs). Captain: ${activeCapModel.web_name} (${activeCapModel.points * 2} pts).`;
      } else {
        const tIn = transfersInList[0]?.name || '';
        const tOut = transfersOutList[0]?.name || '';
        log = `Transfer: ${tOut} → ${tIn} (1 FT used, 0 hit). Captain: ${activeCapModel.web_name} (${activeCapModel.points * 2} pts).`;
      }

      if (autoSubs.length > 0) {
        log += ` Auto-sub: ${autoSubs.map(a => `${a.inPlayer} (+${a.points} pts)`).join(', ')}.`;
      }

      // Gameweek average score benchmark
      const evObj = baseData.fixtures ? null : null; // can pull from bootstrap events if present
      const defaultAverages = [0, 57, 59, 44, 52, 58, 62, 54, 38, 55];
      const avgScore = defaultAverages[gw] || 50;

      let expectedSum = 0;
      startingXIModels.forEach(p => {
        if (p.xP !== undefined) {
          expectedSum += p.xP * (p.multiplier || 1);
        }
      });
      const expectedPoints = Number(expectedSum.toFixed(1));

      gameweeks.push({
        gameweek: gw,
        startingXI: startingXIModels,
        bench: benchModels,
        captain: capModel,
        viceCaptain: vcModel,
        activeCaptain: activeCapModel,
        transfersIn: transfersInList,
        transfersOut: transfersOutList,
        isRolledTransfer: isRolled,
        freeTransfersAvailable,
        freeTransfersRemaining: state.freeTransfers,
        hitsTaken,
        hitCostPoints,
        autoSubs,
        grossPoints,
        netPoints,
        expectedPoints,
        cumulativePoints: state.accumulatedScore,
        bank: state.bank,
        bankDisplay: `£${(state.bank / 10).toFixed(1)}m`,
        squadValue,
        teamValue,
        teamValueDisplay: `£${(teamValue / 10).toFixed(1)}m`,
        decisionLog: log,
        averageScore: this.getOfficialAverageScore(baseData, gw, avgScore)
      });
    }

    const payload: CareerSeasonPayload = {
      mode: 'autonomous',
      fuel,
      riskMode,
      scenario,
      startGw: 1,
      endGw,
      totalPoints: state.accumulatedScore,
      totalHitsCost,
      totalTransfersMade,
      totalTransfersRolled,
      finalBank: `£${(state.bank / 10).toFixed(1)}m`,
      finalTeamValue: `£${((gameweeks[gameweeks.length - 1]?.teamValue || 1000) / 10).toFixed(1)}m`,
      chipInventory: {
        currentSet: 'Set 1 (GW1–19)',
        deadlineGw: 19,
        chips: [
          { name: 'WC', label: 'Wildcard', status: state.chipState['WC'] > 0 ? 'AVAILABLE' : 'USED' },
          { name: 'TC', label: 'Triple Captain', status: state.chipState['TC'] > 0 ? 'AVAILABLE' : 'USED' },
          { name: 'BB', label: 'Bench Boost', status: state.chipState['BB'] > 0 ? 'AVAILABLE' : 'USED' },
          { name: 'FH', label: 'Free Hit', status: state.chipState['FH'] > 0 ? 'AVAILABLE' : 'USED' }
        ]
      },
      gameweeks
    };

    this.autonomousCache.set(cacheKey, { payload, timestamp: Date.now() });
    return payload;
  }

  /**
   * Helper to ensure user real picks and transfers are cached locally on disk for ANY team ID.
   */
  private static async ensureUserRealHistory(cleanId: string, effectiveEndGw: number): Promise<{ teamId: string; picksByGw: Record<string, any>; transfers: any[] }> {
    const userRealPicksFile = path.join(process.cwd(), `data/snapshots/user_real_history_${cleanId}.json`);
    let userRealHistory: { teamId: string; picksByGw: Record<string, any>; transfers: any[] } = {
      teamId: cleanId,
      picksByGw: {},
      transfers: []
    };

    if (fs.existsSync(userRealPicksFile)) {
      try {
        userRealHistory = JSON.parse(fs.readFileSync(userRealPicksFile, 'utf8'));
        if (!userRealHistory.picksByGw) userRealHistory.picksByGw = {};
        if (!Array.isArray(userRealHistory.transfers)) userRealHistory.transfers = [];
      } catch (e: any) {
        console.warn(`[CareerService] Error reading ${userRealPicksFile}:`, e.message);
      }
    }

    const missingGws: number[] = [];
    for (let gw = 1; gw <= effectiveEndGw; gw++) {
      if (!userRealHistory.picksByGw[String(gw)] && !userRealHistory.picksByGw[gw]) {
        missingGws.push(gw);
      }
    }

    const maxTransferEvent = Array.isArray(userRealHistory.transfers) && userRealHistory.transfers.length > 0
      ? Math.max(...userRealHistory.transfers.map((t: any) => t.event || 0))
      : 0;
    const needsTransfers = !userRealHistory.transfers || userRealHistory.transfers.length === 0 || maxTransferEvent < effectiveEndGw || missingGws.length > 0;

    if (missingGws.length > 0 || needsTransfers) {
      try {
        const fetchPromises: Promise<any>[] = [];
        if (needsTransfers) {
          fetchPromises.push(
            axios.get(`${this.FPL_BASE}/entry/${cleanId}/transfers/`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 6000 })
              .then(res => { if (Array.isArray(res.data)) userRealHistory.transfers = res.data; })
              .catch(() => { })
          );
        }
        for (const gw of missingGws) {
          fetchPromises.push(
            axios.get(`${this.FPL_BASE}/entry/${cleanId}/event/${gw}/picks/`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 6000 })
              .then(res => { if (res.data?.picks) userRealHistory.picksByGw[String(gw)] = res.data; })
              .catch(() => { })
          );
        }
        await Promise.all(fetchPromises);
        try {
          fs.writeFileSync(userRealPicksFile, JSON.stringify(userRealHistory, null, 2), 'utf8');
        } catch { }
      } catch (e: any) {
        console.warn(`[CareerService] Failed to fetch full picks for ${cleanId}:`, e.message);
      }
    }

    return userRealHistory;
  }

  /**
   * Helper to construct humanComparison with real 15-player lineup, bench, captaincy, and transfers.
   */
  private static buildHumanComparison(
    gw: number,
    cleanId: string,
    userGwRecord: any,
    userRealHistory: any,
    baseData: any,
    oracle: XPOracle | null,
    actualStats: Record<number, { points: number; minutes: number }>,
    aiNetPoints: number,
    runningAlpha: number,
    existingHuman?: any
  ): any {
    let startingXI = existingHuman?.startingXI;
    let bench = existingHuman?.bench;
    let captain = existingHuman?.captain;
    let viceCaptain = existingHuman?.viceCaptain;
    let transfersIn = existingHuman?.transfersIn || [];
    let transfersOut = existingHuman?.transfersOut || [];
    let bankDisplay = existingHuman?.bankDisplay;
    let squadValueDisplay = existingHuman?.squadValueDisplay;
    let teamValueDisplay = existingHuman?.teamValueDisplay;

    const gwPickData = userRealHistory?.picksByGw?.[String(gw)] || userRealHistory?.picksByGw?.[gw] || (userGwRecord?.livePicks ? { picks: userGwRecord.livePicks, entry_history: userGwRecord, active_chip: userGwRecord.active_chip || null } : null);
    const activeChip: string | null = gwPickData?.active_chip || userGwRecord?.active_chip || existingHuman?.activeChip || null;
    const normalizedChip = String(activeChip || '').toLowerCase().trim();
    const isBenchBoost = normalizedChip === 'bboost' || normalizedChip === 'bb';
    const isTripleCaptain = normalizedChip === '3xc' || normalizedChip === 'tc';
    const prevGwPickData = gw > 1 ? (userRealHistory?.picksByGw?.[String(gw - 1)] || userRealHistory?.picksByGw?.[gw - 1]) : null;
    if ((!startingXI || startingXI.length === 0) && gwPickData?.picks && Array.isArray(gwPickData.picks)) {
      const starters = gwPickData.picks.filter((p: any) => p.position <= 11);
      const reserves = gwPickData.picks.filter((p: any) => p.position > 11);
      const capPick = gwPickData.picks.find((p: any) => p.is_captain);
      const vcPick = gwPickData.picks.find((p: any) => p.is_vice_captain);

      const dummyOracle: XPOracle = oracle || {
        getPosition: (id: number) => {
          const pl = baseData.players.find((p: any) => p.id === id);
          return pl?.element_type === 1 ? 'GKP' : pl?.element_type === 2 ? 'DEF' : pl?.element_type === 3 ? 'MID' : 'FWD';
        },
        getCost: (id: number) => {
          const pl = baseData.players.find((p: any) => p.id === id);
          return pl?.now_cost || 50;
        },
        getTeam: (id: number) => {
          const pl = baseData.players.find((p: any) => p.id === id);
          const t = baseData.teams.find((tm: any) => tm.id === pl?.team);
          return t?.short_name || 'FPL';
        },
        getXP: () => 0
      } as any;

      startingXI = starters.map((p: any) =>
        this.mapPlayer(p.element, baseData, dummyOracle, actualStats, p.is_captain, p.is_vice_captain, p.multiplier || 1, gw)
      );
      bench = reserves.map((p: any) =>
        this.mapPlayer(p.element, baseData, dummyOracle, actualStats, false, false, isBenchBoost ? 1 : (p.multiplier || 0), gw)
      );
      if (capPick) {
        captain = this.mapPlayer(capPick.element, baseData, dummyOracle, actualStats, true, false, capPick.multiplier || (isTripleCaptain ? 3 : 2), gw);
      }
      if (vcPick) {
        viceCaptain = this.mapPlayer(vcPick.element, baseData, dummyOracle, actualStats, false, true, 1, gw);
      }

      if (gwPickData.entry_history) {
        bankDisplay = `£${((gwPickData.entry_history.bank || 0) / 10).toFixed(1)}m`;
        const val = gwPickData.entry_history.value || 1000;
        const bnk = gwPickData.entry_history.bank || 0;
        squadValueDisplay = `£${((val - bnk) / 10).toFixed(1)}m`;
        teamValueDisplay = `£${(val / 10).toFixed(1)}m`;
      }

      if (transfersIn.length === 0 && Array.isArray(userRealHistory?.transfers)) {
        const gwTransfers = userRealHistory.transfers.filter((t: any) => t.event === gw);
        if (gwTransfers.length > 0) {
          transfersIn = gwTransfers.map((t: any) => {
            const pIn = baseData.players.find((pl: any) => pl.id === t.element_in);
            return {
              id: t.element_in,
              name: pIn ? this.getDisambiguatedName(pIn, baseData.players) : `Player ${t.element_in}`,
              position: pIn?.element_type === 1 ? 'GKP' : pIn?.element_type === 2 ? 'DEF' : pIn?.element_type === 3 ? 'MID' : 'FWD',
              costDisplay: `£${((t.element_in_cost || pIn?.now_cost || 0) / 10).toFixed(1)}m`
            };
          });
          transfersOut = gwTransfers.map((t: any) => {
            const pOut = baseData.players.find((pl: any) => pl.id === t.element_out);
            return {
              id: t.element_out,
              name: pOut ? this.getDisambiguatedName(pOut, baseData.players) : `Player ${t.element_out}`,
              position: pOut?.element_type === 1 ? 'GKP' : pOut?.element_type === 2 ? 'DEF' : pOut?.element_type === 3 ? 'MID' : 'FWD',
              costDisplay: `£${((t.element_out_cost || pOut?.now_cost || 0) / 10).toFixed(1)}m`
            };
          });
        }
      }

      // Squad diff fallback: If transfers endpoint is missing, delayed, or empty (e.g. Wildcard / Free Hit),
      // diff current 15 picks against the true baseline previous squad.
      // CRITICAL: If GW-1 was a Free Hit, the squad automatically reverts to GW-2 at GW start,
      // so diff against GW-2 (not the temporary Free Hit squad) and never invent ghost transfers when event_transfers === 0.
      const prevChip = String(prevGwPickData?.active_chip || '').toLowerCase().trim();
      const baselinePrevPickData = (prevChip === 'freehit' && gw > 2)
        ? (userRealHistory?.picksByGw?.[String(gw - 2)] || userRealHistory?.picksByGw?.[gw - 2] || null)
        : prevGwPickData;
      const isChipSquadRewrite = normalizedChip === 'wildcard' || normalizedChip === 'freehit';
      const hasOfficialZeroTransfers = userGwRecord && typeof userGwRecord.event_transfers === 'number' && userGwRecord.event_transfers === 0 && !isChipSquadRewrite;

      if (transfersIn.length === 0 && !hasOfficialZeroTransfers && baselinePrevPickData?.picks && Array.isArray(baselinePrevPickData.picks) && gwPickData?.picks && Array.isArray(gwPickData.picks)) {
        const prevIds = new Set<number>(baselinePrevPickData.picks.map((p: any) => p.element));
        const currIds = new Set<number>(gwPickData.picks.map((p: any) => p.element));
        const getElemType = (id: number) => baseData.players.find((pl: any) => pl.id === id)?.element_type || 99;
        const diffIn = gwPickData.picks
          .filter((p: any) => !prevIds.has(p.element))
          .sort((a: any, b: any) => getElemType(a.element) - getElemType(b.element));
        const diffOut = baselinePrevPickData.picks
          .filter((p: any) => !currIds.has(p.element))
          .sort((a: any, b: any) => getElemType(a.element) - getElemType(b.element));

        if (diffIn.length > 0 && diffOut.length > 0) {
          transfersIn = diffIn.map((p: any) => {
            const pIn = baseData.players.find((pl: any) => pl.id === p.element);
            return {
              id: p.element,
              name: pIn ? this.getDisambiguatedName(pIn, baseData.players) : `Player ${p.element}`,
              position: pIn?.element_type === 1 ? 'GKP' : pIn?.element_type === 2 ? 'DEF' : pIn?.element_type === 3 ? 'MID' : 'FWD',
              costDisplay: `£${((pIn?.now_cost || 50) / 10).toFixed(1)}m`
            };
          });
          transfersOut = diffOut.map((p: any) => {
            const pOut = baseData.players.find((pl: any) => pl.id === p.element);
            return {
              id: p.element,
              name: pOut ? this.getDisambiguatedName(pOut, baseData.players) : `Player ${p.element}`,
              position: pOut?.element_type === 1 ? 'GKP' : pOut?.element_type === 2 ? 'DEF' : pOut?.element_type === 3 ? 'MID' : 'FWD',
              costDisplay: `£${((pOut?.now_cost || 50) / 10).toFixed(1)}m`
            };
          });
        }
      }
    }

    // Refresh live stats into startingXI, bench, captain, and viceCaptain if actualStats are provided
    if (startingXI && startingXI.length > 0 && actualStats && Object.keys(actualStats).length > 0) {
      startingXI.forEach((p: any) => {
        if (actualStats[p.id]) {
          p.points = actualStats[p.id].points;
          p.minutes = actualStats[p.id].minutes;
        }
      });
      if (bench && bench.length > 0) {
        bench.forEach((p: any) => {
          if (actualStats[p.id]) {
            p.points = actualStats[p.id].points;
            p.minutes = actualStats[p.id].minutes;
          }
        });
      }
      if (captain && actualStats[captain.id]) {
        captain.points = actualStats[captain.id].points;
        captain.minutes = actualStats[captain.id].minutes;
      }
      if (viceCaptain && actualStats[viceCaptain.id]) {
        viceCaptain.points = actualStats[viceCaptain.id].points;
        viceCaptain.minutes = actualStats[viceCaptain.id].minutes;
      }
    }

    // Captaincy promotion: Only if captain played 0 mins after their fixture finished and vice-captain played > 0 mins
    if (captain && this.isEligibleForAutoSub(captain.id, gw, baseData, actualStats) && viceCaptain && (actualStats[viceCaptain.id]?.minutes || 0) > 0) {
      if (startingXI && startingXI.length > 0) {
        const cStarter = startingXI.find((p: any) => p.id === captain.id);
        const vcStarter = startingXI.find((p: any) => p.id === viceCaptain.id);
        if (cStarter) cStarter.multiplier = 1;
        if (vcStarter) vcStarter.multiplier = isTripleCaptain ? 3 : 2;
      }
    }

    // Bench Boost vs Auto-substitutions calculation for human team
    const autoSubs: { outPlayer: string; inPlayer: string; points: number }[] = [];
    let benchBoostPts = 0;
    if (isBenchBoost && bench && bench.length > 0) {
      // On Bench Boost, all 4 bench players score directly (1x multiplier); no auto-subs occur
      bench.forEach((b: any) => {
        b.multiplier = 1;
        benchBoostPts += b.points || 0;
      });
    } else if (startingXI && startingXI.length > 0 && bench && bench.length > 0 && !startingXI.some((p: any) => p.isAutoSubIn)) {
      const eligibleFlags = startingXI.map((p: any) => this.isEligibleForAutoSub(p.id, gw, baseData, actualStats));
      if (eligibleFlags.some(Boolean)) {
        // Track total formation across all 11 XI slots (un-substituted 0-min starters remain on pitch
        // and still satisfy official FPL min formation: 1 GKP, >= 3 DEF, >= 2 MID, >= 1 FWD).
        const xiCounts: Record<string, number> = { GKP: 0, DEF: 0, MID: 0, FWD: 0 };
        startingXI.forEach((p: any) => {
          if (xiCounts[p.position] !== undefined) xiCounts[p.position]++;
        });

        const minPos: Record<string, number> = { GKP: 1, DEF: 3, MID: 2, FWD: 1 };
        const filledDnpIndices = new Set<number>();

        // 1. Goalkeeper auto-sub first
        const gkpDnpIdx = startingXI.findIndex((p: any, idx: number) => eligibleFlags[idx] && p.position === 'GKP');
        if (gkpDnpIdx !== -1) {
          const gkpBenchIdx = bench.findIndex((b: any) => b.position === 'GKP' && (b.minutes || 0) > 0);
          if (gkpBenchIdx !== -1) {
            const starter = startingXI[gkpDnpIdx];
            const sub = bench[gkpBenchIdx];
            startingXI[gkpDnpIdx] = { ...sub, isAutoSubIn: true, isAutoSubOut: false, multiplier: 1 };
            bench[gkpBenchIdx] = { ...starter, isAutoSubOut: true, isAutoSubIn: false, multiplier: 0 };
            filledDnpIndices.add(gkpDnpIdx);
            autoSubs.push({
              outPlayer: starter.name || starter.web_name,
              inPlayer: sub.name || sub.web_name,
              points: sub.points || 0
            });
          }
        }

        // 2. Outfield auto-subs in strict bench priority order (Sub 1 -> Sub 2 -> Sub 3)
        for (let bIdx = 0; bIdx < bench.length; bIdx++) {
          const sub = bench[bIdx];
          if (sub.position === 'GKP' || sub.isAutoSubOut) continue;
          if ((sub.minutes || 0) <= 0) continue;

          let targetIdx = startingXI.findIndex((p: any, idx: number) =>
            eligibleFlags[idx] && !filledDnpIndices.has(idx) && p.position === sub.position
          );
          if (targetIdx === -1) {
            targetIdx = startingXI.findIndex((p: any, idx: number) => {
              if (!eligibleFlags[idx] || filledDnpIndices.has(idx)) return false;
              if (p.position === 'GKP') return false;
              return (xiCounts[p.position] - 1) >= (minPos[p.position] || 0);
            });
          }

          if (targetIdx !== -1) {
            const starter = startingXI[targetIdx];
            startingXI[targetIdx] = { ...sub, isAutoSubIn: true, isAutoSubOut: false, multiplier: 1 };
            bench[bIdx] = { ...starter, isAutoSubOut: true, isAutoSubIn: false, multiplier: 0 };
            filledDnpIndices.add(targetIdx);
            xiCounts[starter.position]--;
            xiCounts[sub.position]++;
            autoSubs.push({
              outPlayer: starter.name || starter.web_name,
              inPlayer: sub.name || sub.web_name,
              points: sub.points || 0
            });
          }
        }
      }
    }

    const gwEvent = Array.isArray(baseData?.events)
      ? baseData.events.find((e: any) => e.id === gw)
      : null;
    const isGwFinalized =
      gw < (baseData?.currentEventId || 1) ||
      Boolean(gwEvent?.finished && gwEvent?.data_checked);

    const starterPointsSum = startingXI && startingXI.length > 0
      ? startingXI.reduce((sum: number, p: any) => sum + (p.points || 0) * (p.multiplier || 1), 0)
      : 0;
    const liveStartersGross = starterPointsSum + (isBenchBoost ? benchBoostPts : 0);

    let humanGross = userGwRecord ? (typeof userGwRecord.points === 'number' ? userGwRecord.points : aiNetPoints) : aiNetPoints;
    if (isGwFinalized && userGwRecord && typeof userGwRecord.points === 'number') {
      // Once official FPL has finalized the GW, strictly trust official FPL points (100% parity for every account)
      humanGross = userGwRecord.points;
    } else if (liveStartersGross > 0 && (liveStartersGross > humanGross || !userGwRecord || typeof userGwRecord.points !== 'number')) {
      humanGross = liveStartersGross;
    }
    const humanHit = userGwRecord ? (userGwRecord.event_transfers_cost || 0) : 0;
    const humanNet = humanGross - humanHit;

    let humanCum = userGwRecord?.total_points || humanNet;
    if (userGwRecord && typeof userGwRecord.total_points === 'number' && typeof userGwRecord.points === 'number') {
      if (humanGross !== userGwRecord.points) {
        const baselinePriorTotal = userGwRecord.total_points - userGwRecord.points;
        humanCum = baselinePriorTotal + humanNet;
      }
    }

    const alphaDelta = aiNetPoints - humanNet;
    const cumulativeAlphaDelta = runningAlpha + alphaDelta;

    const chipLabel = isBenchBoost ? 'Bench Boost' : isTripleCaptain ? 'Triple Captain' : normalizedChip === 'freehit' ? 'Free Hit' : normalizedChip === 'wildcard' ? 'Wildcard' : null;
    const chipPrefix = chipLabel ? `[CHIP: ${chipLabel}] ` : '';
    const capMultStr = isTripleCaptain ? '3×' : '2×';

    let decisionLog = '';
    if (transfersIn.length > 0 && transfersOut.length > 0) {
      const transferStr = transfersIn.map((t: any, idx: number) => {
        const out = transfersOut[idx];
        return `${out?.name || 'Player'} (${out?.position || ''}) → ${t.name} (${t.position || ''})`;
      }).join(', ');
      decisionLog = `${chipPrefix}Real Transfer: ${transferStr}. Captain: ${captain?.web_name || 'Captain'} (${capMultStr}).`;
    } else if (userGwRecord?.event_transfers === 0 || transfersIn.length === 0) {
      decisionLog = `${chipPrefix}No transfers made in real life (Free Transfer rolled). Captain: ${captain?.web_name || 'Captain'} (${capMultStr}).`;
    }

    if (isBenchBoost) {
      decisionLog += ` Bench Boost: +${benchBoostPts} pts from bench.`;
    } else if (autoSubs.length > 0) {
      decisionLog += ` Auto-sub: ${autoSubs.map(a => `${a.inPlayer} (+${a.points} pts)`).join(', ')}.`;
    }

    return {
      gameweek: gw,
      transfers: userGwRecord?.event_transfers || transfersIn.length || 0,
      transfersCost: humanHit,
      grossPoints: humanGross,
      netPoints: humanNet,
      cumulativePoints: humanCum,
      overallRank: userGwRecord?.overall_rank,
      alphaDelta,
      cumulativeAlphaDelta,
      startingXI,
      bench,
      captain,
      viceCaptain,
      transfersIn,
      transfersOut,
      bankDisplay,
      squadValueDisplay,
      teamValueDisplay,
      decisionLog,
      autoSubs,
      activeChip,
      isFinalized: isGwFinalized
    };
  }

  /**
   * Run the Synced Team Replay / Counterfactual Duel starting from a user's real GW1 squad.
   */
  public static async getSyncedCareerReplay(
    teamId: string,
    fuel: string = 'fplform',
    riskMode: string = 'safe',
    endGw?: number,
    scenario: 'quant' | 'template' = 'quant',
    bypassFreeze: boolean = false
  ): Promise<CareerSeasonPayload> {
    const params = getParamsForRiskMode(riskMode, DEFAULT_PARAMETERS, scenario);
    const cleanId = String(teamId).trim();
    const baseData = await FPLService.getBaseData();
    const effectiveEndGw = (endGw !== undefined && !isNaN(endGw)) ? endGw : (baseData.currentEventId || 9);

    // 1. Fetch user's real history & entry details
    let userHistoryEvents: any[] = [];
    let managerName = 'Manager';
    let teamName = `Team ${cleanId}`;
    let userPicksGw1: any[] = [];
    let initialBank = 0;

    try {
      const [histRes, entryRes, picks1Res] = await Promise.all([
        axios.get(`${this.FPL_BASE}/entry/${cleanId}/history/`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 }),
        axios.get(`${this.FPL_BASE}/entry/${cleanId}/`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 }),
        axios.get(`${this.FPL_BASE}/entry/${cleanId}/event/1/picks/`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 })
      ]);

      userHistoryEvents = histRes.data.current || [];
      if (entryRes.data) {
        managerName = `${entryRes.data.player_first_name || ''} ${entryRes.data.player_last_name || ''}`.trim() || 'Manager';
        teamName = entryRes.data.name || teamName;
      }
      if (picks1Res.data?.picks && Array.isArray(picks1Res.data.picks)) {
        userPicksGw1 = picks1Res.data.picks;
        initialBank = picks1Res.data.entry_history?.bank || 0;
      }

      // If current active gameweek is underway and not yet finalized in history, fetch live picks
      const activeEventId = baseData.currentEventId;
      if (activeEventId && !userHistoryEvents.some((e: any) => e.event === activeEventId)) {
        try {
          const livePicksRes = await axios.get(`${this.FPL_BASE}/entry/${cleanId}/event/${activeEventId}/picks/`, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            timeout: 6000
          });
          if (livePicksRes.data?.picks && Array.isArray(livePicksRes.data.picks)) {
            const entryHist = livePicksRes.data.entry_history || {};
            userHistoryEvents.push({
              event: activeEventId,
              points: entryHist.points || 0,
              event_transfers: entryHist.event_transfers || 0,
              event_transfers_cost: entryHist.event_transfers_cost || 0,
              total_points: entryHist.total_points || 0,
              overall_rank: entryHist.overall_rank || 0,
              livePicks: livePicksRes.data.picks,
              active_chip: livePicksRes.data.active_chip || null
            });
          }
        } catch {
          // Live picks may not be published yet if deadline just passed
        }
      }
    } catch (e: any) {
      console.warn(`[CareerService] Error fetching user history for ${cleanId}:`, e.message);
      // Fallback to autonomous mode if sync fails
      return this.getAutonomousCareer(fuel, riskMode, endGw);
    }

    if (userPicksGw1.length !== 15) {
      console.warn(`[CareerService] Incomplete GW1 picks for ${cleanId}, falling back to autonomous mode.`);
      return this.getAutonomousCareer(fuel, riskMode, endGw);
    }

    // Ensure real historical picks and transfers are available for any team ID
    const userRealHistory = await this.ensureUserRealHistory(cleanId, effectiveEndGw);

    // Check for locked historical decisions in synced_career_history.json for permanent historical immutability
    const syncedHistoryFile = path.join(process.cwd(), 'data/snapshots/synced_career_history.json');
    let lockedSyncedGameweeks: CareerGameweek[] = [];
    const syncedHistRaw = !bypassFreeze ? LiveDataCache.readTextSync(syncedHistoryFile) : null;
    if (syncedHistRaw) {
      try {
        const histData = JSON.parse(syncedHistRaw);
        const normFuel = fuel === 'eye-test' ? 'eye_test' : fuel;
        const teamKey = `${cleanId}_${normFuel}_${riskMode}_${scenario}`;
        const fallbackKey = `${normFuel}_${riskMode}_${scenario}`;
        if (Array.isArray(histData[teamKey])) {
          lockedSyncedGameweeks = JSON.parse(JSON.stringify(histData[teamKey]));
        } else if (cleanId === '532002' && Array.isArray(histData[fallbackKey])) {
          lockedSyncedGameweeks = JSON.parse(JSON.stringify(histData[fallbackKey]));
        }
      } catch (e) {
        console.warn('[CareerService] Failed to read synced_career_history.json:', e);
      }
    }

    if (lockedSyncedGameweeks.length > 0 && effectiveEndGw <= lockedSyncedGameweeks.length) {
      const gws = lockedSyncedGameweeks.slice(0, effectiveEndGw);
      let runningTotal = 0;
      let runningAlpha = 0;
      let runningHumanTotal = 0;

      for (const g of gws) {
        g.isFrozen = true;
        if (g.expectedPoints === undefined || g.startingXI[0]?.xP === undefined) {
          let oracle: XPOracle | null = null;
          try {
            oracle = this.getOracleForGw(g.gameweek, baseData, fuel, riskMode);
          } catch { }

          if (oracle) {
            let expectedSum = 0;
            g.startingXI.forEach(p => {
              if (oracle && p.xP === undefined) {
                p.xP = Number((oracle.getXP(p.id, g.gameweek) || 0).toFixed(1));
              }
              const isCap = p.id === (g.activeCaptain?.id || g.captain?.id);
              const mult = isCap ? (g.activeCaptain?.multiplier || 2) : 1;
              if (p.xP !== undefined) {
                expectedSum += p.xP * mult;
              }
            });
            g.bench.forEach(p => {
              if (oracle && p.xP === undefined) {
                p.xP = Number((oracle.getXP(p.id, g.gameweek) || 0).toFixed(1));
              }
            });
            g.expectedPoints = Number(expectedSum.toFixed(1));
          }
        }

        const stats = await this.getLiveOrStoredPlayerStats(g.gameweek, baseData.currentEventId);
        if (Object.keys(stats).length > 0) {
          let gross = 0;
          let hasStats = false;
          g.startingXI.forEach(p => {
            if (stats[p.id]) {
              p.points = stats[p.id].points;
              p.minutes = stats[p.id].minutes;
              hasStats = true;
            }
            gross += p.points * p.multiplier;
          });
          g.bench.forEach(p => {
            if (stats[p.id]) {
              p.points = stats[p.id].points;
              p.minutes = stats[p.id].minutes;
            }
          });
          if (g.captain && stats[g.captain.id]) {
            g.captain.points = stats[g.captain.id].points;
            g.captain.minutes = stats[g.captain.id].minutes;
          }
          if (g.viceCaptain && stats[g.viceCaptain.id]) {
            g.viceCaptain.points = stats[g.viceCaptain.id].points;
            g.viceCaptain.minutes = stats[g.viceCaptain.id].minutes;
          }
          if (g.activeCaptain && stats[g.activeCaptain.id]) {
            g.activeCaptain.points = stats[g.activeCaptain.id].points;
            g.activeCaptain.minutes = stats[g.activeCaptain.id].minutes;
          }
          if (hasStats) {
            this.applyOfficialAutoSubsToFrozenGw(g, baseData, stats);
            gross = g.startingXI.reduce((sum, p) => sum + (p.points || 0) * (p.multiplier || 1), 0);
            g.grossPoints = gross;
            g.netPoints = gross - (g.hitCostPoints || 0);
          }
        }

        runningTotal += g.netPoints;
        g.cumulativePoints = runningTotal;
        g.averageScore = this.getOfficialAverageScore(baseData, g.gameweek, g.averageScore ?? 50);

        const userGwRecord = userHistoryEvents.find((e: any) => e.event === g.gameweek);
        if (userGwRecord || userRealHistory?.picksByGw?.[String(g.gameweek)] || userRealHistory?.picksByGw?.[g.gameweek]) {
          const existingHuman = g.humanComparison;
          const humanComparison = this.buildHumanComparison(
            g.gameweek,
            cleanId,
            userGwRecord,
            userRealHistory,
            baseData,
            null,
            stats,
            g.netPoints,
            runningAlpha,
            existingHuman
          );
          runningAlpha = humanComparison.cumulativeAlphaDelta;
          runningHumanTotal += humanComparison.netPoints;
          humanComparison.cumulativePoints = runningHumanTotal;
          g.humanComparison = humanComparison;

          const humanNet = humanComparison.netPoints;
          const alphaDelta = humanComparison.alphaDelta;

          if (g.gameweek === 1 && g.activeCaptain) {
            g.decisionLog = `Identical GW1 base squad. AI Captain: ${g.activeCaptain.web_name} (${g.activeCaptain.points * (g.activeCaptain.multiplier || 2)} pts).`;
          } else if (g.isRolledTransfer) {
            g.decisionLog = `AI Rolled FT (Saved for future). You scored ${humanNet} pts, AI scored ${g.netPoints} pts (${alphaDelta >= 0 ? `+${alphaDelta}` : alphaDelta} pts).`;
          } else if (g.transfersIn?.length > 0 && g.transfersOut?.length > 0) {
            const transferDesc = g.transfersIn.length > 1
              ? `Executed Double Transfer: ${g.transfersIn.map((t, i) => `${g.transfersOut[i]?.name || 'Player'} (${g.transfersOut[i]?.position || ''}) → ${t.name} (${t.position || ''})`).join(', ')} (${g.transfersIn.length} FTs used, 0 hit)`
              : `Transferred ${g.transfersOut[0].name} (${g.transfersOut[0].position || ''}) → ${g.transfersIn[0].name} (${g.transfersIn[0].position || ''})`;
            g.decisionLog = `AI ${transferDesc}. You scored ${humanNet} pts, AI scored ${g.netPoints} pts (${alphaDelta >= 0 ? `+${alphaDelta}` : alphaDelta} pts).`;
          }
        }
      }

      const lastGw = gws[gws.length - 1];
      const lastGwRecord = userHistoryEvents[userHistoryEvents.length - 1];

      return {
        mode: 'synced',
        teamId: cleanId,
        managerName,
        teamName,
        fuel,
        riskMode,
        scenario,
        syncedSource: 'frozen',
        startGw: 1,
        endGw: effectiveEndGw,
        totalPoints: runningTotal,
        totalHitsCost: gws.reduce((acc, g) => acc + (g.hitCostPoints || 0), 0),
        totalTransfersMade: gws.reduce((acc, g) => acc + (g.transfersIn?.length || 0), 0),
        totalTransfersRolled: gws.filter(g => g.isRolledTransfer).length,
        finalBank: lastGw ? lastGw.bankDisplay : '£0.0m',
        finalTeamValue: lastGw ? lastGw.teamValueDisplay : '£100.0m',
        humanSummary: {
          totalPoints: runningHumanTotal || lastGw?.humanComparison?.cumulativePoints || lastGwRecord?.total_points || 0,
          totalHitsCost: userHistoryEvents.reduce((acc: number, e: any) => acc + (e.event_transfers_cost || 0), 0),
          totalTransfersMade: userHistoryEvents.reduce((acc: number, e: any) => acc + (e.event_transfers || 0), 0),
          currentOverallRank: lastGwRecord?.overall_rank || 0,
          netAlphaVsHuman: runningAlpha
        },
        chipInventory: {
          currentSet: (lastGw?.gameweek || 1) <= 19 ? 'Set 1 (GW1–19)' : 'Set 2 (GW20–38)',
          deadlineGw: (lastGw?.gameweek || 1) <= 19 ? 19 : 38,
          chips: [
            { name: 'WC', label: 'Wildcard', status: 'AVAILABLE' },
            { name: 'TC', label: 'Triple Captain', status: 'AVAILABLE' },
            { name: 'BB', label: 'Bench Boost', status: 'AVAILABLE' },
            { name: 'FH', label: 'Free Hit', status: 'AVAILABLE' }
          ]
        },
        gameweeks: gws
      };
    }

    let state: SquadState;
    const gameweeks: CareerGameweek[] = [];
    let totalTransfersMade = 0;
    let totalTransfersRolled = 0;
    let totalHitsCost = 0;
    let cumulativeAlpha = 0;
    let startGw = 1;

    if (lockedSyncedGameweeks.length > 0) {
      lockedSyncedGameweeks.forEach(g => { g.isFrozen = true; });
      gameweeks.push(...lockedSyncedGameweeks);
      startGw = lockedSyncedGameweeks.length + 1;
      const lastLocked = lockedSyncedGameweeks[lockedSyncedGameweeks.length - 1];
      const lastLockedSquad = [...lastLocked.startingXI.map(p => p.id), ...lastLocked.bench.map(p => p.id)];
      const purchasePrices: Record<number, number> = {};
      const lastOracle = this.getOracleForGw(lockedSyncedGameweeks.length, baseData, fuel, riskMode);
      lastLockedSquad.forEach(id => {
        purchasePrices[id] = lastOracle.getCost(id);
      });

      state = {
        squad: lastLockedSquad,
        bank: lastLocked.bank,
        freeTransfers: lastLocked.freeTransfersRemaining,
        chipState: { 'WC': 1, 'FH': 1, 'BB': 1, 'TC': 1 },
        gameweek: lockedSyncedGameweeks.length,
        accumulatedScore: lastLocked.cumulativePoints,
        purchasePrices
      };

      totalTransfersMade = lockedSyncedGameweeks.reduce((acc, g) => acc + (g.transfersIn?.length || 0), 0);
      totalTransfersRolled = lockedSyncedGameweeks.filter(g => g.isRolledTransfer).length;
      totalHitsCost = lockedSyncedGameweeks.reduce((acc, g) => acc + (g.hitCostPoints || 0), 0);
      cumulativeAlpha = lastLocked.humanComparison?.cumulativeAlphaDelta || 0;
    } else {
      const initialSquad = userPicksGw1.map((p: any) => p.element);
      const oracleGw1 = this.getOracleForGw(1, baseData, fuel, riskMode);

      const purchasePrices: Record<number, number> = {};
      initialSquad.forEach(id => {
        purchasePrices[id] = oracleGw1.getCost(id);
      });

      state = {
        squad: initialSquad,
        bank: initialBank,
        freeTransfers: 1,
        chipState: { 'WC': 1, 'FH': 1, 'BB': 1, 'TC': 1 },
        gameweek: 1,
        accumulatedScore: 0,
        purchasePrices
      };
    }

    const maxGw = Math.max(effectiveEndGw, userHistoryEvents.length || effectiveEndGw);

    for (let gw = startGw; gw <= Math.min(effectiveEndGw, maxGw); gw++) {
      const oracle = this.getOracleForGw(gw, baseData, fuel, riskMode);
      const playerStats = await this.getLiveOrStoredPlayerStats(gw, baseData.currentEventId);
      const actualPoints: Record<number, number> = {};
      for (const id in playerStats) {
        actualPoints[id] = playerStats[id].points;
      }
      const userGwRecord = userHistoryEvents.find((e: any) => e.event === gw);

      let transfersInList: any[] = [];
      let transfersOutList: any[] = [];
      let isRolled = false;
      let hitsTaken = 0;
      let hitCostPoints = 0;
      let freeTransfersAvailable = state.freeTransfers;

      // AI transfer decisions from GW2 onward using the user's squad — supports single or banked multi-transfers (0 hit)
      if (gw > 1) {
        const availableFts = Math.min(5, state.freeTransfers);

        // Evaluate single transfer (k = 1)
        const tResult1 = solveOptimalTransfers(oracle, gw, state, 1, 8, params);
        const candidateXi1 = tResult1 && tResult1.transfersIn.length > 0
          ? solveStartingXI(oracle, gw, tResult1.squad, params)
          : [];
        const isValid1 = tResult1 && tResult1.transfersIn.length > 0 && candidateXi1.includes(tResult1.transfersIn[0]);

        let tResult = isValid1 ? tResult1 : null;

        // When 2 or more FTs are banked, evaluate a Double Transfer (k = 2) with 0 hit penalty
        if (availableFts >= 2) {
          const maxK = Math.min(availableFts, 2);
          const tResultMulti = solveOptimalTransfers(oracle, gw, state, maxK, 8, params);
          if (tResultMulti && tResultMulti.transfersIn.length >= 2) {
            const candidateXiMulti = solveStartingXI(oracle, gw, tResultMulti.squad, params);
            const startersIn = tResultMulti.transfersIn.filter(id => candidateXiMulti.includes(id));
            if (startersIn.length > 0) {
              const score1 = isValid1 ? candidateXi1.reduce((sum, id) => sum + (oracle.getXP(id, gw) || 0), 0) : 0;
              const scoreMulti = candidateXiMulti.reduce((sum, id) => sum + (oracle.getXP(id, gw) || 0), 0);
              if (scoreMulti >= score1 + 1.5) {
                tResult = tResultMulti;
              }
            }
          }
        }

        if (tResult && tResult.transfersIn.length > 0) {
          for (let i = 0; i < tResult.transfersIn.length; i++) {
            const inId = tResult.transfersIn[i];
            const outId = tResult.transfersOut[i];
            if (!inId || !outId) continue;
            const inCost = oracle.getCost(inId);
            const outSell = getSellingPrice(oracle.getCost(outId), state.purchasePrices[outId] || oracle.getCost(outId));

            state.bank = state.bank + outSell - inCost;
            delete state.purchasePrices[outId];
            state.purchasePrices[inId] = inCost;

            const pIn = baseData.players.find((p: any) => p.id === inId);
            const pOut = baseData.players.find((p: any) => p.id === outId);

            transfersInList.push({
              id: inId,
              name: pIn ? pIn.web_name : `Player ${inId}`,
              position: oracle.getPosition(inId),
              cost: inCost,
              costDisplay: `£${(inCost / 10).toFixed(1)}m`
            });
            transfersOutList.push({
              id: outId,
              name: pOut ? pOut.web_name : `Player ${outId}`,
              position: oracle.getPosition(outId),
              cost: oracle.getCost(outId),
              sellPrice: outSell,
              costDisplay: `£${(outSell / 10).toFixed(1)}m`
            });
          }

          state.squad = tResult.squad;
          totalTransfersMade += tResult.transfersIn.length;
          state.freeTransfers = Math.min(5, Math.max(0, state.freeTransfers - tResult.transfersIn.length) + 1);
        } else {
          isRolled = true;
          totalTransfersRolled += 1;
          state.freeTransfers = Math.min(5, state.freeTransfers + 1);
        }
      }

      // Starting XI and Captain selection
      const xiIds = solveStartingXI(oracle, gw, state.squad, params);
      const xiSet = new Set(xiIds);
      const rawBenchIds = state.squad.filter(id => !xiSet.has(id));
      const benchIds = this.orderBenchIds(rawBenchIds, oracle, gw);
      const { captain, viceCaptain } = solveCaptain(oracle, gw, xiIds, params);

      // Auto-subs: Official FPL rules (min 3 DEF, min 2 MID, min 1 FWD, 1 GKP)
      const { finalStarters, finalBench, autoSubs } = this.resolveOfficialAutoSubs(
        xiIds,
        benchIds,
        (id) => oracle.getPosition(id),
        gw,
        baseData,
        playerStats
      );

      let activeCapId = captain;
      const vcStats = playerStats[viceCaptain] ?? { points: 0, minutes: 0 };
      if (this.isEligibleForAutoSub(captain, gw, baseData, playerStats) && vcStats.minutes > 0) {
        activeCapId = viceCaptain;
      }

      let grossPoints = 0;
      finalStarters.forEach(id => {
        const pts = actualPoints[id] ?? 0;
        if (id === activeCapId) {
          grossPoints += pts * 2;
        } else {
          grossPoints += pts;
        }
      });

      const netPoints = grossPoints - hitCostPoints;
      state.accumulatedScore += netPoints;

      // Squad Value
      let squadValue = 0;
      state.squad.forEach(id => {
        squadValue += getSellingPrice(oracle.getCost(id), state.purchasePrices[id] || oracle.getCost(id));
      });
      const teamValue = squadValue + state.bank;

      // Human Comparison Stats for this GW
      const humanGross = userGwRecord ? userGwRecord.points : netPoints;
      const humanHit = userGwRecord ? userGwRecord.event_transfers_cost : 0;
      const humanNet = humanGross - humanHit;
      const humanCum = userGwRecord ? userGwRecord.total_points : state.accumulatedScore;
      const alphaDelta = netPoints - humanNet;
      cumulativeAlpha += alphaDelta;

      const startingXIModels = finalStarters.map(id => {
        const isCap = id === activeCapId;
        const isVc = id === viceCaptain && activeCapId !== viceCaptain;
        const pModel = this.mapPlayer(id, baseData, oracle, playerStats, isCap, isVc, isCap ? 2 : 1, gw);
        if (autoSubs.some(as => as.inPlayer === pModel.web_name)) {
          pModel.isAutoSubIn = true;
        }
        return pModel;
      });

      const benchModels = finalBench.map(id => {
        const pModel = this.mapPlayer(id, baseData, oracle, playerStats, false, false, 0, gw);
        if (autoSubs.some(as => as.outPlayer === pModel.web_name)) {
          pModel.isAutoSubOut = true;
        }
        return pModel;
      });

      const capModel = startingXIModels.find(p => p.id === captain) || this.mapPlayer(captain, baseData, oracle, playerStats, true, false, 2, gw);
      const vcModel = startingXIModels.find(p => p.id === viceCaptain) || this.mapPlayer(viceCaptain, baseData, oracle, playerStats, false, true, 1, gw);
      const activeCapModel = startingXIModels.find(p => p.id === activeCapId) || capModel;

      let log = '';
      if (gw === 1) {
        log = `Identical GW1 base squad. AI Captain: ${activeCapModel.web_name} (${activeCapModel.points * 2} pts).`;
      } else if (isRolled) {
        log = `AI Rolled FT (Saved for future). You scored ${humanNet} pts, AI scored ${netPoints} pts (${alphaDelta >= 0 ? `+${alphaDelta}` : alphaDelta} pts).`;
      } else if (transfersInList.length > 1) {
        const moves = transfersInList.map((t, i) => `${transfersOutList[i]?.name || 'Player'} → ${t.name}`).join(', ');
        log = `AI Executed Double Transfer: ${moves} (${transfersInList.length} FTs used, 0 hit). You scored ${humanNet} pts, AI scored ${netPoints} pts (${alphaDelta >= 0 ? `+${alphaDelta}` : alphaDelta} pts).`;
      } else {
        const tIn = transfersInList[0]?.name || '';
        const tOut = transfersOutList[0]?.name || '';
        log = `AI Transferred ${tOut} → ${tIn}. You scored ${humanNet} pts, AI scored ${netPoints} pts (${alphaDelta >= 0 ? `+${alphaDelta}` : alphaDelta} pts).`;
      }

      let expectedSum = 0;
      startingXIModels.forEach(p => {
        if (p.xP !== undefined) {
          expectedSum += p.xP * (p.multiplier || 1);
        }
      });
      const expectedPoints = Number(expectedSum.toFixed(1));

      gameweeks.push({
        gameweek: gw,
        startingXI: startingXIModels,
        bench: benchModels,
        captain: capModel,
        viceCaptain: vcModel,
        activeCaptain: activeCapModel,
        transfersIn: transfersInList,
        transfersOut: transfersOutList,
        isRolledTransfer: isRolled,
        freeTransfersAvailable,
        freeTransfersRemaining: state.freeTransfers,
        hitsTaken,
        hitCostPoints,
        autoSubs,
        grossPoints,
        netPoints,
        expectedPoints,
        cumulativePoints: state.accumulatedScore,
        bank: state.bank,
        bankDisplay: `£${(state.bank / 10).toFixed(1)}m`,
        squadValue,
        teamValue,
        teamValueDisplay: `£${(teamValue / 10).toFixed(1)}m`,
        isFrozen: false,
        decisionLog: log,
        averageScore: this.getOfficialAverageScore(baseData, gw, 50),
        humanComparison: (() => {
          const comp = this.buildHumanComparison(
            gw,
            cleanId,
            userGwRecord,
            userRealHistory,
            baseData,
            oracle,
            playerStats,
            netPoints,
            cumulativeAlpha,
            undefined
          );
          cumulativeAlpha = comp.cumulativeAlphaDelta;
          return comp;
        })()
      });
    }

    const lastGwRecord = userHistoryEvents[userHistoryEvents.length - 1];
    let runningAiTotal = 0;
    let runningHumanTotal = 0;
    let runningAlphaTotal = 0;
    for (const g of gameweeks) {
      runningAiTotal += g.netPoints;
      g.cumulativePoints = runningAiTotal;
      if (g.humanComparison) {
        runningHumanTotal += g.humanComparison.netPoints;
        g.humanComparison.cumulativePoints = runningHumanTotal;
        g.humanComparison.alphaDelta = g.netPoints - g.humanComparison.netPoints;
        runningAlphaTotal += g.humanComparison.alphaDelta;
        g.humanComparison.cumulativeAlphaDelta = runningAlphaTotal;
      }
    }

    return {
      mode: 'synced',
      teamId: cleanId,
      managerName,
      teamName: bypassFreeze ? (teamName ? `${teamName} (Dynamic AI)` : 'Dynamic AI Resolver') : teamName,
      fuel,
      riskMode,
      scenario,
      syncedSource: (!bypassFreeze && lockedSyncedGameweeks.length > 0) ? 'frozen' : 'dynamic',
      startGw: 1,
      endGw: maxGw,
      totalPoints: runningAiTotal,
      totalHitsCost,
      totalTransfersMade,
      totalTransfersRolled,
      finalBank: `£${(state.bank / 10).toFixed(1)}m`,
      finalTeamValue: `£${((gameweeks[gameweeks.length - 1]?.teamValue || 1000) / 10).toFixed(1)}m`,
      humanSummary: {
        totalPoints: runningHumanTotal || gameweeks[gameweeks.length - 1]?.humanComparison?.cumulativePoints || lastGwRecord?.total_points || 0,
        totalHitsCost: userHistoryEvents.reduce((acc, e) => acc + (e.event_transfers_cost || 0), 0),
        totalTransfersMade: userHistoryEvents.reduce((acc, e) => acc + (e.event_transfers || 0), 0),
        currentOverallRank: lastGwRecord?.overall_rank || 0,
        netAlphaVsHuman: runningAlphaTotal
      },
      gameweeks
    };
  }

  /**
   * Forward Career Roadmap: Simulates the next horizon of gameweeks (e.g. GW10-15) under 1-FT/week rules.
   */
  public static async getForwardCareerProjection(
    teamId?: string,
    fuel: string = 'fplform',
    riskMode: string = 'safe',
    horizonGws: number = 6,
    scenario: 'quant' | 'template' = 'quant',
    forwardSource: 'autonomous' | 'synced' | 'duel' = 'autonomous'
  ): Promise<CareerSeasonPayload> {
    const params = getParamsForRiskMode(riskMode, DEFAULT_PARAMETERS, scenario);
    const baseData = await FPLService.getBaseData();
    const currentGw = baseData.currentEventId || 9;
    const startGw = currentGw + 1;
    const endGw = Math.min(38, currentGw + horizonGws);

    let squad: number[] = [];
    let bank = 0;
    let initialFt = 1;
    let initialAccumulatedScore = 0;
    let managerName = 'Autonomous Squad';
    let teamName = 'AI Optimization Unit';

    const mapFplChipKey = (rawName?: string | null): 'WC' | 'FH' | 'BB' | 'TC' | null => {
      if (!rawName) return null;
      const normalized = String(rawName).toLowerCase().trim();
      if (normalized === 'wildcard' || normalized === 'wc') return 'WC';
      if (normalized === 'freehit' || normalized === 'fh') return 'FH';
      if (normalized === 'bboost' || normalized === 'bb') return 'BB';
      if (normalized === '3xc' || normalized === 'tc') return 'TC';
      return null;
    };

    const isStartingInSet1 = startGw <= 19;
    const activeSetMinGw = isStartingInSet1 ? 1 : 20;
    const activeSetMaxGw = isStartingInSet1 ? 19 : 38;
    const initialChipState: Record<'WC' | 'FH' | 'BB' | 'TC', number> = { WC: 1, FH: 1, BB: 1, TC: 1 };
    const initialChipUsedInGw: Partial<Record<'WC' | 'FH' | 'BB' | 'TC', number>> = {};

    const markChipUsedIfInActiveSet = (rawName: string | null | undefined, eventGw: number) => {
      const key = mapFplChipKey(rawName);
      if (!key) return;
      if (eventGw >= activeSetMinGw && eventGw <= activeSetMaxGw && eventGw <= currentGw) {
        initialChipState[key] = 0;
        initialChipUsedInGw[key] = eventGw;
      }
    };

    if (forwardSource === 'duel' && teamId) {
      const cleanId = String(teamId).trim();
      try {
        const duelCareer = await this.getSyncedCareerReplay(cleanId, fuel, riskMode, currentGw, scenario);
        const lastGw = duelCareer.gameweeks[duelCareer.gameweeks.length - 1];
        if (lastGw) {
          squad = [...lastGw.startingXI.map(p => p.id), ...lastGw.bench.map(p => p.id)];
          bank = typeof lastGw.bank === 'number' ? lastGw.bank : 0;
          initialFt = typeof lastGw.freeTransfersRemaining === 'number' ? lastGw.freeTransfersRemaining : 1;
          initialAccumulatedScore = duelCareer.totalPoints;
          managerName = duelCareer.managerName ? `${duelCareer.managerName} (AI Co-Pilot)` : 'AI Co-Pilot (Duel)';
          teamName = duelCareer.teamName ? `${duelCareer.teamName} (AI Co-Pilot)` : 'AI Co-Pilot Team';
        }
        for (const g of duelCareer.gameweeks) {
          if (g.chipActive) {
            markChipUsedIfInActiveSet(g.chipActive, g.gameweek);
          }
        }
      } catch (e: any) {
        console.warn(`[CareerService] Forward roadmap duel fetch failed for ${teamId}:`, e.message);
      }
    } else if (forwardSource === 'synced' && teamId) {
      const cleanId = String(teamId).trim();
      try {
        const [picksRes, entryRes, histRes] = await Promise.all([
          axios.get(`${this.FPL_BASE}/entry/${cleanId}/event/${currentGw}/picks/`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 }),
          axios.get(`${this.FPL_BASE}/entry/${cleanId}/`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 }),
          axios.get(`${this.FPL_BASE}/entry/${cleanId}/history/`, { headers: { 'User-Agent': 'Mozilla/5.0' }, timeout: 8000 })
        ]);
        if (picksRes.data?.picks && Array.isArray(picksRes.data.picks)) {
          squad = picksRes.data.picks.map((p: any) => p.element);
          bank = picksRes.data.entry_history?.bank || 0;
        }
        if (picksRes.data?.active_chip) {
          markChipUsedIfInActiveSet(picksRes.data.active_chip, currentGw);
        }
        if (entryRes.data) {
          managerName = `${entryRes.data.player_first_name || ''} ${entryRes.data.player_last_name || ''}`.trim() || 'Manager';
          teamName = entryRes.data.name || teamName;
          initialAccumulatedScore = Number(entryRes.data.summary_overall_points || 0);
        }
        const picksTotalPoints = Number(picksRes.data?.entry_history?.total_points || 0);
        if (histRes.data?.current && Array.isArray(histRes.data.current) && histRes.data.current.length > 0) {
          // Sum net points (points - transfer hit cost) across GW1..currentGw to avoid stale mid-GW /history/ total_points
          const priorEvents = histRes.data.current.filter((e: any) => Number(e.event) < currentGw);
          const currentEventRec = histRes.data.current.find((e: any) => Number(e.event) === currentGw);
          const priorNetSum = priorEvents.reduce((sum: number, e: any) => sum + (Number(e.points || 0) - Number(e.event_transfers_cost || 0)), 0);

          let currentGwGross = Number(currentEventRec?.points ?? picksRes.data?.entry_history?.points ?? 0);
          const currentGwHit = Number(currentEventRec?.event_transfers_cost ?? picksRes.data?.entry_history?.event_transfers_cost ?? 0);

          // If currentGw is still in progress, check live player stats so Base score reflects live matchday points immediately
          const curGwFixtures = Array.isArray(baseData?.fixtures)
            ? baseData.fixtures.filter((f: any) => f.event === currentGw)
            : [];
          const isCurGwFinalized = curGwFixtures.length > 0 && curGwFixtures.every((f: any) => Boolean(f.finished));
          if (!isCurGwFinalized && picksRes.data?.picks && Array.isArray(picksRes.data.picks)) {
            const liveStats = await this.getLiveOrStoredPlayerStats(currentGw, currentGw);
            if (Object.keys(liveStats).length > 0) {
              const activeChipNorm = String(picksRes.data?.active_chip || '').toLowerCase().trim();
              const isBB = activeChipNorm === 'bboost' || activeChipNorm === 'bb';
              let liveGross = 0;
              picksRes.data.picks.forEach((pk: any) => {
                const st = liveStats[pk.element];
                if (!st) return;
                const mult = pk.position <= 11 ? (pk.multiplier || 1) : (isBB ? 1 : 0);
                liveGross += st.points * mult;
              });
              if (liveGross > currentGwGross) {
                currentGwGross = liveGross;
              }
            }
          }

          const computedTotal = priorNetSum + (currentGwGross - currentGwHit);
          initialAccumulatedScore = isCurGwFinalized
            ? computedTotal
            : Math.max(computedTotal, picksTotalPoints);
        } else if (picksTotalPoints > 0) {
          initialAccumulatedScore = picksTotalPoints;
        }
        if (histRes.data?.chips && Array.isArray(histRes.data.chips)) {
          for (const chip of histRes.data.chips) {
            markChipUsedIfInActiveSet(chip?.name, Number(chip?.event || 0));
          }
        }
      } catch (e: any) {
        console.warn(`[CareerService] Forward roadmap picks fetch failed for ${teamId}:`, e.message);
      }
    } else {
      // Seed forward projection directly from the Autonomous AI's frozen cumulative playthrough
      try {
        const autoCareer = await this.getAutonomousCareer(fuel, riskMode, currentGw, scenario);
        const lastGw = autoCareer.gameweeks[autoCareer.gameweeks.length - 1];
        if (lastGw) {
          squad = [...lastGw.startingXI.map(p => p.id), ...lastGw.bench.map(p => p.id)];
          bank = lastGw.bank;
          initialFt = lastGw.freeTransfersRemaining;
          initialAccumulatedScore = autoCareer.totalPoints;
          managerName = 'Autonomous AI Squad';
          teamName = `AI Optimization Unit (GW${currentGw} Seed)`;
        }
        for (const g of autoCareer.gameweeks) {
          if (g.chipActive) {
            markChipUsedIfInActiveSet(g.chipActive, g.gameweek);
          }
        }
      } catch (e: any) {
        console.warn('[CareerService] Failed to seed from Autonomous Career:', e.message);
      }
    }

    const oracle = OracleFactory.create(
      path.join(process.cwd(), `data/${fuel === 'native' ? 'fpl_native.csv' : 'fplform.csv'}`),
      baseData.players,
      fuel,
      baseData.fixtures,
      baseData.teams,
      startGw,
      riskMode
    );

    if (squad.length !== 15) {
      squad = solveOptimalSquad(oracle, startGw, 1000, 6, params);
      let cost = 0;
      squad.forEach(id => { cost += oracle.getCost(id); });
      bank = 1000 - cost;
    }

    const purchasePrices: Record<number, number> = {};
    squad.forEach(id => {
      purchasePrices[id] = oracle.getCost(id);
    });

    let state: SquadState = {
      squad,
      bank,
      freeTransfers: initialFt,
      chipState: { ...initialChipState },
      gameweek: startGw,
      accumulatedScore: initialAccumulatedScore,
      purchasePrices
    };

    const gameweeks: CareerGameweek[] = [];
    let totalTransfersMade = 0;
    let totalTransfersRolled = 0;

    const simulatedSteps: {
      gw: number;
      squad: number[];
      xiIds: number[];
      benchIds: number[];
      captain: number;
      viceCaptain: number;
      transfersInList: any[];
      transfersOutList: any[];
      isRolled: boolean;
      freeTransfersAvailable: number;
      freeTransfersRemaining: number;
      bank: number;
      squadValue: number;
      teamValue: number;
      capXp: number;
      benchXp: number;
      bbQualityScore: number;
      isEliteTalisman: boolean;
    }[] = [];

    for (let gw = startGw; gw <= endGw; gw++) {
      let transfersInList: any[] = [];
      let transfersOutList: any[] = [];
      let isRolled = false;
      let freeTransfersAvailable = state.freeTransfers;

      const availableFts = Math.min(5, state.freeTransfers);

      // Evaluate single transfer (k = 1)
      const tResult1 = solveOptimalTransfers(oracle, gw, state, 1, 6, params);
      const candidateXi1 = tResult1 && tResult1.transfersIn.length > 0
        ? solveStartingXI(oracle, gw, tResult1.squad, params)
        : [];
      const isValid1 = tResult1 && tResult1.transfersIn.length > 0 && candidateXi1.includes(tResult1.transfersIn[0]);

      let tResult = isValid1 ? tResult1 : null;

      // When 2 or more FTs are banked, evaluate a Double Transfer (k = 2) with 0 hit penalty
      if (availableFts >= 2) {
        const maxK = Math.min(availableFts, 2);
        const tResultMulti = solveOptimalTransfers(oracle, gw, state, maxK, 6, params);
        if (tResultMulti && tResultMulti.transfersIn.length >= 2) {
          const candidateXiMulti = solveStartingXI(oracle, gw, tResultMulti.squad, params);
          const startersIn = tResultMulti.transfersIn.filter(id => candidateXiMulti.includes(id));
          if (startersIn.length > 0) {
            // Require double transfer to beat single transfer by at least 1.5 xP hurdle to justify burning the 2nd banked FT
            const score1 = isValid1 ? candidateXi1.reduce((sum, id) => sum + (oracle.getXP(id, gw) || 0), 0) : 0;
            const scoreMulti = candidateXiMulti.reduce((sum, id) => sum + (oracle.getXP(id, gw) || 0), 0);
            if (scoreMulti >= score1 + 1.5) {
              tResult = tResultMulti;
            }
          }
        }
      }

      if (tResult && tResult.transfersIn.length > 0) {
        for (let i = 0; i < tResult.transfersIn.length; i++) {
          const inId = tResult.transfersIn[i];
          const outId = tResult.transfersOut[i];
          if (!inId || !outId) continue;
          const inCost = oracle.getCost(inId);
          const outSell = getSellingPrice(oracle.getCost(outId), state.purchasePrices[outId] || oracle.getCost(outId));

          state.bank = state.bank + outSell - inCost;
          delete state.purchasePrices[outId];
          state.purchasePrices[inId] = inCost;

          const pIn = baseData.players.find((p: any) => p.id === inId);
          const pOut = baseData.players.find((p: any) => p.id === outId);

          transfersInList.push({
            id: inId,
            name: pIn ? this.getDisambiguatedName(pIn, baseData.players) : `Player ${inId}`,
            position: oracle.getPosition(inId),
            cost: inCost,
            costDisplay: `£${(inCost / 10).toFixed(1)}m`
          });
          transfersOutList.push({
            id: outId,
            name: pOut ? this.getDisambiguatedName(pOut, baseData.players) : `Player ${outId}`,
            position: oracle.getPosition(outId),
            cost: oracle.getCost(outId),
            sellPrice: outSell,
            costDisplay: `£${(outSell / 10).toFixed(1)}m`
          });
        }

        state.squad = tResult.squad;
        totalTransfersMade += tResult.transfersIn.length;
        state.freeTransfers = Math.min(5, Math.max(0, state.freeTransfers - tResult.transfersIn.length) + 1);
      } else {
        isRolled = true;
        totalTransfersRolled += 1;
        state.freeTransfers = Math.min(5, state.freeTransfers + 1);
      }

      const xiIds = solveStartingXI(oracle, gw, state.squad, params);
      const xiSet = new Set(xiIds);
      const rawBenchIds = state.squad.filter(id => !xiSet.has(id));
      const benchIds = this.orderBenchIds(rawBenchIds, oracle, gw);
      const { captain, viceCaptain } = solveCaptain(oracle, gw, xiIds, params);

      let squadValue = 0;
      state.squad.forEach(id => {
        squadValue += getSellingPrice(oracle.getCost(id), state.purchasePrices[id] || oracle.getCost(id));
      });
      const teamValue = squadValue + state.bank;

      const capXp = oracle.getXP(captain, gw);
      const benchXp = benchIds.reduce((sum, id) => sum + oracle.getXP(id, gw), 0);

      // Bench Boost Quality Guardrail:
      // Penalize tough FDR >= 4 bench games, dead/low-xP bench fodder, and negatively correlated head-to-head DEF/GKP clashes
      let bbQualityScore = benchXp;
      const gwFixtures = (baseData.fixtures || []).filter((f: any) => f.event === gw);
      const benchPlayersMeta = benchIds.map(id => {
        const pl = baseData.players.find((p: any) => p.id === id);
        return {
          id,
          teamId: pl?.team || 0,
          pos: oracle.getPosition(id),
          xp: oracle.getXP(id, gw),
          fdr: oracle.getFixtureDifficulty ? oracle.getFixtureDifficulty(id, gw) : 3
        };
      });
      for (const bp of benchPlayersMeta) {
        if (bp.fdr >= 4) bbQualityScore -= 0.8;
        if (bp.xp < 1.2) bbQualityScore -= 1.5;
      }
      for (let i = 0; i < benchPlayersMeta.length; i++) {
        for (let j = i + 1; j < benchPlayersMeta.length; j++) {
          const a = benchPlayersMeta[i];
          const b = benchPlayersMeta[j];
          if (a.teamId && b.teamId && a.teamId !== b.teamId) {
            const clash = gwFixtures.some((f: any) =>
              (f.team_h === a.teamId && f.team_a === b.teamId) ||
              (f.team_h === b.teamId && f.team_a === a.teamId)
            );
            if (clash && (a.pos === 'DEF' || a.pos === 'GKP' || b.pos === 'DEF' || b.pos === 'GKP')) {
              bbQualityScore -= 2.5;
            }
          }
        }
      }

      const capPlayer = baseData.players.find((p: any) => p.id === captain);
      const isEliteTalisman = Boolean(capPlayer && (capPlayer.now_cost >= 90 || (oracle.getPosition(captain) === 'FWD' && capPlayer.now_cost >= 75)));

      simulatedSteps.push({
        gw,
        squad: [...state.squad],
        xiIds,
        benchIds,
        captain,
        viceCaptain,
        transfersInList,
        transfersOutList,
        isRolled,
        freeTransfersAvailable,
        freeTransfersRemaining: state.freeTransfers,
        bank: state.bank,
        squadValue,
        teamValue,
        capXp,
        benchXp,
        bbQualityScore,
        isEliteTalisman
      });
    }

    // Pass 2: Global Peak Chip Selection per Half-Season Set (replaces greedy first-match trigger)
    const assignedChipByGw: Record<number, 'TC' | 'BB'> = {};
    const assignBestChipsForSet = (
      setSteps: typeof simulatedSteps,
      availTC: boolean,
      availBB: boolean,
      isSet1Set: boolean
    ) => {
      if (setSteps.length === 0) return;
      const deadlineGw = isSet1Set ? 19 : 38;
      const deadlineInHorizon = setSteps.some(s => s.gw === deadlineGw);
      const tcThreshold = isSet1Set ? 8.5 : 12.0;
      const bbRawThreshold = isSet1Set ? 13.5 : 16.5;
      const bbQualityThreshold = isSet1Set ? 11.5 : 15.0;

      // 1. Pick single global peak GW for Triple Captain
      if (availTC) {
        const eligibleTc = setSteps.filter(s => s.isEliteTalisman);
        const candidates = eligibleTc.length > 0 ? eligibleTc : setSteps;
        const bestTc = candidates.reduce((best, cur) => (cur.capXp > best.capXp ? cur : best), candidates[0]);
        if (bestTc && (bestTc.capXp >= tcThreshold || deadlineInHorizon)) {
          assignedChipByGw[bestTc.gw] = 'TC';
        }
      }

      // 2. Pick single global peak GW for Bench Boost (excluding any GW already assigned TC)
      if (availBB) {
        const eligibleBb = setSteps.filter(s => !assignedChipByGw[s.gw]);
        if (eligibleBb.length > 0) {
          const bestBb = eligibleBb.reduce((best, cur) => (cur.bbQualityScore > best.bbQualityScore ? cur : best), eligibleBb[0]);
          if (bestBb && ((bestBb.benchXp >= bbRawThreshold && bestBb.bbQualityScore >= bbQualityThreshold) || deadlineInHorizon)) {
            assignedChipByGw[bestBb.gw] = 'BB';
          }
        }
      }
    };

    const set1Steps = simulatedSteps.filter(s => s.gw <= 19);
    const set2Steps = simulatedSteps.filter(s => s.gw >= 20);
    if (set1Steps.length > 0) {
      assignBestChipsForSet(set1Steps, initialChipState['TC'] > 0, initialChipState['BB'] > 0, true);
    }
    if (set2Steps.length > 0) {
      // If forward horizon crossed from Set 1 into Set 2, Set 2 renews fresh chips; if already in Set 2, use initialChipState
      const set2TcAvail = isStartingInSet1 ? true : initialChipState['TC'] > 0;
      const set2BbAvail = isStartingInSet1 ? true : initialChipState['BB'] > 0;
      assignBestChipsForSet(set2Steps, set2TcAvail, set2BbAvail, false);
    }

    // Pass 3: Materialize final gameweeks using globally selected peak chips
    let runningScore = initialAccumulatedScore;
    for (const step of simulatedSteps) {
      const { gw, xiIds, benchIds, captain, viceCaptain, transfersInList, transfersOutList, isRolled } = step;
      const xiSet = new Set(xiIds);
      const activeChip = assignedChipByGw[gw];

      let grossPoints = 0;
      step.squad.forEach(id => {
        const xp = Math.round(oracle.getXP(id, gw));
        if (xiSet.has(id)) {
          if (id === captain) {
            grossPoints += activeChip === 'TC' ? xp * 3 : xp * 2;
          } else {
            grossPoints += xp;
          }
        }
      });

      if (activeChip === 'BB') {
        benchIds.forEach(id => {
          grossPoints += Math.round(oracle.getXP(id, gw));
        });
      }

      runningScore += grossPoints;
      state.accumulatedScore = runningScore;

      const emptyActualStats: Record<number, { points: number; minutes: number }> = {};
      const startingXIModels = xiIds.map(id => {
        const isCap = id === captain;
        const isVc = id === viceCaptain;
        const mult = isCap ? (activeChip === 'TC' ? 3 : 2) : 1;
        return this.mapPlayer(id, baseData, oracle, emptyActualStats, isCap, isVc, mult, gw);
      });

      const benchModels = benchIds.map(id => {
        return this.mapPlayer(id, baseData, oracle, emptyActualStats, false, false, activeChip === 'BB' ? 1 : 0, gw);
      });

      const capModel = startingXIModels.find(p => p.id === captain) || this.mapPlayer(captain, baseData, oracle, emptyActualStats, true, false, activeChip === 'TC' ? 3 : 2, gw);
      const vcModel = startingXIModels.find(p => p.id === viceCaptain) || this.mapPlayer(viceCaptain, baseData, oracle, emptyActualStats, false, true, 1, gw);

      let expectedSum = 0;
      xiIds.forEach(id => {
        const mult = id === captain ? (activeChip === 'TC' ? 3 : 2) : 1;
        expectedSum += oracle.getXP(id, gw) * mult;
      });
      if (activeChip === 'BB') {
        benchIds.forEach(id => {
          expectedSum += oracle.getXP(id, gw);
        });
      }
      const expectedPoints = Number(expectedSum.toFixed(1));

      const logPrefix = activeChip ? `[CHIP: ${activeChip === 'TC' ? 'Triple Captain' : activeChip === 'BB' ? 'Bench Boost' : activeChip}] ` : '';
      const capXpFormatted = Number((oracle.getXP(captain, gw) * (activeChip === 'TC' ? 3 : 2)).toFixed(1));
      let log = isRolled
        ? `${logPrefix}GW${gw} Projected: Roll Free Transfer (Bank: ${step.freeTransfersRemaining} FTs). Captain: ${capModel.web_name} (${capXpFormatted} xP).`
        : transfersInList.length > 1
          ? `${logPrefix}GW${gw} Projected: Double Transfer ${transfersInList.map((t, i) => `${transfersOutList[i]?.name || 'Player'} (${transfersOutList[i]?.position || ''}) → ${t.name} (${t.position || ''})`).join(', ')} (${transfersInList.length} FTs used, 0 hit). Captain: ${capModel.web_name} (${capXpFormatted} xP).`
          : `${logPrefix}GW${gw} Projected: Transfer ${transfersOutList[0]?.name} (${transfersOutList[0]?.position || ''}) → ${transfersInList[0]?.name} (${transfersInList[0]?.position || ''}). Captain: ${capModel.web_name} (${capXpFormatted} xP).`;
      if (activeChip === 'BB') {
        log += ` Bench Boost added +${step.benchXp.toFixed(1)} xP from bench.`;
      }

      gameweeks.push({
        gameweek: gw,
        startingXI: startingXIModels,
        bench: benchModels,
        captain: capModel,
        viceCaptain: vcModel,
        activeCaptain: capModel,
        transfersIn: transfersInList,
        transfersOut: transfersOutList,
        isRolledTransfer: isRolled,
        freeTransfersAvailable: step.freeTransfersAvailable,
        freeTransfersRemaining: step.freeTransfersRemaining,
        hitsTaken: 0,
        hitCostPoints: 0,
        autoSubs: [],
        grossPoints,
        netPoints: grossPoints,
        expectedPoints,
        cumulativePoints: runningScore,
        bank: step.bank,
        bankDisplay: `£${(step.bank / 10).toFixed(1)}m`,
        squadValue: step.squadValue,
        teamValue: step.teamValue,
        teamValueDisplay: `£${(step.teamValue / 10).toFixed(1)}m`,
        chipActive: activeChip,
        decisionLog: log
      });
    }

    const forwardPoints = state.accumulatedScore - initialAccumulatedScore;

    return {
      mode: 'forward',
      teamId,
      managerName,
      teamName,
      fuel,
      riskMode,
      scenario,
      forwardSource,
      startGw,
      endGw,
      totalPoints: state.accumulatedScore,
      basePoints: initialAccumulatedScore,
      forwardPoints,
      totalHitsCost: 0,
      totalTransfersMade,
      totalTransfersRolled,
      finalBank: `£${(state.bank / 10).toFixed(1)}m`,
      finalTeamValue: `£${((gameweeks[gameweeks.length - 1]?.teamValue || 1000) / 10).toFixed(1)}m`,
      chipInventory: {
        currentSet: isStartingInSet1 ? 'Set 1 (GW1–19)' : 'Set 2 (GW20–38)',
        deadlineGw: isStartingInSet1 ? 19 : 38,
        chips: [
          { name: 'WC', label: 'Wildcard', status: initialChipState['WC'] > 0 ? 'AVAILABLE' : 'USED', usedInGw: initialChipUsedInGw['WC'] },
          { name: 'TC', label: 'Triple Captain', status: initialChipState['TC'] > 0 ? 'AVAILABLE' : 'USED', usedInGw: initialChipUsedInGw['TC'] },
          { name: 'BB', label: 'Bench Boost', status: initialChipState['BB'] > 0 ? 'AVAILABLE' : 'USED', usedInGw: initialChipUsedInGw['BB'] },
          { name: 'FH', label: 'Free Hit', status: initialChipState['FH'] > 0 ? 'AVAILABLE' : 'USED', usedInGw: initialChipUsedInGw['FH'] }
        ]
      },
      gameweeks
    };
  }
}
