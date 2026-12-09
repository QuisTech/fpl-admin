import { loadWeights } from './weights-loader.js';
const DEFAULT_PARAMETERS = loadWeights('baseline');
import { XPOracle } from "./ingestion.js";
import { calculateUtility } from "./utility.js";
import { UtilityParameters, } from './projection.js';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const solver = require("javascript-lp-solver");

interface LPSolverModel {
  optimize: string;
  opType: "max" | "min";
  constraints: Record<string, { max?: number; min?: number; equal?: number }>;
  variables: Record<string, Record<string, number>>;
  ints: Record<string, 1>;
  options?: {
    timeout?: number;
    tolerance?: number;
  };
}

function getPlayerScore(oracle: XPOracle, gameweek: number, id: number, horizon: number, params: UtilityParameters): number {
  const decay = params.horizonDecayFactor ?? 0.88;
  let xp = 0;
  let varSum = 0;
  for (let i = 0; i < horizon; i++) {
    const weight = Math.pow(decay, i);
    xp += oracle.getXP(id, gameweek + i) * weight;
    varSum += oracle.getVariance(id, gameweek + i) * weight;
  }
  const eo = oracle.getTop1kEO?.(id) ?? 0;
  return calculateUtility(xp, varSum, eo, params, id);
}

function getRawXP(oracle: XPOracle, gameweek: number, id: number, horizon: number, decay: number = 0.88): number {
  let xp = 0;
  for (let i = 0; i < horizon; i++) {
    const weight = Math.pow(decay, i);
    xp += oracle.getXP(id, gameweek + i) * weight;
  }
  return xp;
}

export function solveOptimalSquad(
  oracle: XPOracle, 
  gameweek: number, 
  budget: number, 
  horizon: number = 8, 
  params: UtilityParameters = DEFAULT_PARAMETERS,
  availableIds?: Set<number>,
  lockedIds?: Set<number>,
  excludedIds?: Set<number>
): number[] {
  const allIds = oracle.getAllPlayerIds();
  
  const actualBudget = params.budgetMultiplier ? Math.floor(budget * params.budgetMultiplier) : budget;
  
  const model: LPSolverModel = {
    optimize: "score",
    opType: "max",
    constraints: { 
      cost: { max: actualBudget }, 
      total: { equal: 15 }, 
      gkp: { equal: 2 }, 
      def: { equal: 5 }, 
      mid: { equal: 5 }, 
      fwd: { equal: 3 },
      total_cap: { max: 1 }
    },
    variables: {},
    ints: {},
    options: {
      timeout: 3000,
      tolerance: 0.0
    }
  };

  if (params.minEoTotal) {
    model.constraints['eo_total'] = { min: params.minEoTotal };
  }
  if (params.minElitePlayers) {
    model.constraints['elite_total'] = { min: params.minElitePlayers };
  }

  // 1. Pre-calculate candidate stats to prune redundant variables
  const candidates: Array<{
    id: number;
    pos: string;
    team: string;
    score: number;
    rawXP: number;
    cost: number;
    capScore: number;
    isLocked: boolean;
  }> = [];

  allIds.forEach(id => {
    if (availableIds && !availableIds.has(id)) return;
    if (excludedIds && excludedIds.has(id)) return;

    const isLocked = !!(lockedIds && lockedIds.has(id));
    const score = getPlayerScore(oracle, gameweek, id, horizon, params);
    const rawXP = getRawXP(oracle, gameweek, id, horizon);
    const cost = oracle.getCost(id);
    const capScore = getPlayerScore(oracle, gameweek, id, 1, params);
    const pos = oracle.getPosition(id).toLowerCase();
    const team = oracle.getTeam(id);

    if (rawXP > 0 || cost <= 45 || isLocked) {
      candidates.push({ id, pos, team, score, rawXP, cost, capScore, isLocked });
    }
  });

  // Keep top candidates per position + best value budget enablers + all locked
  const posLimit: Record<string, number> = { gkp: 15, def: 25, mid: 25, fwd: 20 };
  const filteredCandidates: typeof candidates = [];

  (['gkp', 'def', 'mid', 'fwd'] as const).forEach(pos => {
    const posList = candidates.filter(c => c.pos === pos);
    const sortedByVFM = [...posList].sort((a, b) => (b.score / (b.cost / 10)) - (a.score / (a.cost / 10)));
    const sortedByScore = [...posList].sort((a, b) => b.score - a.score);
    const sortedByCost = [...posList].sort((a, b) => a.cost - b.cost);

    const limit = posLimit[pos] || 25;
    const selectedIds = new Set<number>();

    // Top points scorers
    sortedByScore.slice(0, limit).forEach(c => selectedIds.add(c.id));
    // Top value-for-money
    sortedByVFM.slice(0, limit).forEach(c => selectedIds.add(c.id));
    // Cheapest budget enablers (top 8 cheapest per position to guarantee knapsack feasibility with expensive anchors)
    sortedByCost.slice(0, 8).forEach(c => selectedIds.add(c.id));
    // Any locked player
    posList.filter(c => c.isLocked).forEach(c => selectedIds.add(c.id));
    // Any elite premium asset (>= 10.0m) to ensure minElitePlayers feasibility
    posList.filter(c => c.cost >= 100).forEach(c => selectedIds.add(c.id));

    posList.forEach(c => {
      if (selectedIds.has(c.id)) {
        filteredCandidates.push(c);
      }
    });
  });

  // Top captain contenders only (top 8 highest scoring attackers)
  const topCaptainIds = new Set(
    filteredCandidates
      .filter(c => (c.capScore >= 3.5 && (c.pos === 'mid' || c.pos === 'fwd')) || c.isLocked)
      .sort((a, b) => b.capScore - a.capScore)
      .slice(0, 8)
      .map(c => c.id)
  );

  // Dynamic Defensive Diversification Setup
  const enableDiversification = params.enableDefensiveDiversification !== false;
  const maxStandardDef = params.maxStandardDefendersPerTeam ?? 1;
  const maxEliteDef = params.maxEliteDefendersPerTeam ?? 2;
  const elitePercentile = params.eliteDefensePercentile ?? 0.80;
  const eliteDefensiveTeams = oracle.getEliteDefensiveTeams?.(elitePercentile) ?? new Set<string>();

  filteredCandidates.forEach(c => {
    const v = `p_${c.id}`;
    const capVar = `c_${c.id}`;

    if (!model.constraints[`team_${c.team}`]) {
      model.constraints[`team_${c.team}`] = { max: 3 };
    }

    // Enforce defensive concentration constraint: max 1 per standard club, max 2 per elite defense
    if (enableDiversification && c.pos === 'def') {
      const defKey = `def_team_${c.team}`;
      if (!model.constraints[defKey]) {
        const lockedDefCount = filteredCandidates.filter(cand => cand.isLocked && cand.pos === 'def' && cand.team === c.team).length;
        const baseAllowed = eliteDefensiveTeams.has(c.team) ? maxEliteDef : maxStandardDef;
        const maxAllowed = Math.max(baseAllowed, lockedDefCount);
        model.constraints[defKey] = { max: maxAllowed };
      }
    }

    const hasCapOption = topCaptainIds.has(c.id);

    model.variables[v] = { 
      score: c.score, 
      cost: c.cost, 
      total: 1, 
      [c.pos]: 1, 
      [`team_${c.team}`]: 1, 
      [v]: 1
    };

    if (enableDiversification && c.pos === 'def') {
      model.variables[v][`def_team_${c.team}`] = 1;
    }

    if (hasCapOption) {
      model.variables[v][`cap_link_${c.id}`] = -1;
      model.constraints[`cap_link_${c.id}`] = { max: 0 };
    }

    if (params.minEoTotal) {
      model.variables[v]['eo_total'] = oracle.getTop1kEO?.(c.id) ?? 0;
    }
    if (params.minElitePlayers) {
      model.variables[v]['elite_total'] = c.cost >= 100 ? 1 : 0;
    }

    model.constraints[v] = c.isLocked ? { equal: 1 } : { max: 1 };
    model.ints[v] = 1;

    // Captaincy 2x decision variable: scales captain bonus across the multi-gameweek horizon
    if (hasCapOption && c.capScore > 0) {
      // An elite captain is retained across ~70% of gameweeks over a multi-week block.
      // Scaling by horizon ensures ultra-premiums (Haaland, Salah) are credited with their true 2x ceiling
      // against their multi-week price tag, preventing knapsack PPM distortion.
      const horizonCaptainBonus = Math.round(c.capScore * (1 + (horizon - 1) * 0.70) * 10) / 10;

      model.variables[capVar] = {
        score: horizonCaptainBonus,
        total_cap: 1,
        [`cap_link_${c.id}`]: 1,
        [capVar]: 1
      };
      model.constraints[capVar] = { max: 1 };
      model.ints[capVar] = 1;
    }
  });

  let solution = solver.Solve(model) as Record<string, any>;
  
  // Dynamic Constraint Relaxation Fallback (Per V3 Architecture)
  // If strict constraints (eo_total, elite_total, or captaincy links) cause infeasibility,
  // progressively relax constraints so the LP solver STILL outputs an optimal mathematical squad
  // rather than crashing into the unconstrained raw heuristic sort.
  if (!solution || !solution.feasible) {
    // Stage 1: Relax EO total and elite player constraints
    if (model.constraints['eo_total']) {
      model.constraints['eo_total'] = { min: Math.floor((params.minEoTotal || 250) * 0.6) };
    }
    if (model.constraints['elite_total'] && params.minElitePlayers) {
      delete model.constraints['elite_total'];
    }
    solution = solver.Solve(model) as Record<string, any>;
  }

  if (!solution || !solution.feasible) {
    // Stage 2: Relax defensive diversification and pure EO
    delete model.constraints['eo_total'];
    delete model.constraints['total_cap'];
    Object.keys(model.constraints).forEach(k => {
      if (k.startsWith('def_team_') || k.startsWith('cap_link_') || k.startsWith('c_')) {
        delete model.constraints[k];
      }
    });
    solution = solver.Solve(model) as Record<string, any>;
  }

  if (!solution || !solution.feasible) {
    return []; 
  }
  
  const squadIds: number[] = [];
  for (const key in solution) {
    if (key.startsWith('p_')) {
      const val = solution[key];
      if (val === true || val === 1 || (typeof val === 'number' && val > 0.5)) {
        squadIds.push(parseInt(key.replace('p_', '')));
      }
    }
  }

  return squadIds;
}

export function solveStartingXI(
  oracle: XPOracle,
  gameweek: number,
  squadIds: number[],
  params: UtilityParameters = DEFAULT_PARAMETERS,
  lockedIds?: Set<number>,
  excludedIds?: Set<number>
): number[] {
  // Score each player in the squad for the upcoming gameweek (horizon = 1)
  const scored = squadIds.map(id => {
    const rawPos = (oracle.getPosition(id) || 'MID').toUpperCase();
    const pos = rawPos === 'GK' ? 'GKP' : rawPos;
    return {
      id,
      pos,
      isLocked: lockedIds ? lockedIds.has(id) : false,
      isExcluded: excludedIds ? excludedIds.has(id) : false,
      score: getPlayerScore(oracle, gameweek, id, 1, params)
    };
  });

  const sortPlayers = (a: typeof scored[0], b: typeof scored[0]) => {
    // 1. Locked players MUST always be prioritized for Starting XI
    if (a.isLocked && !b.isLocked) return -1;
    if (!a.isLocked && b.isLocked) return 1;

    // 2. Excluded players MUST always be deprioritized to bench
    if (!a.isExcluded && b.isExcluded) return -1;
    if (a.isExcluded && !b.isExcluded) return 1;

    // 3. Otherwise sort descending by expected utility score
    return b.score - a.score;
  };

  const gkps = scored.filter(p => p.pos === 'GKP').sort(sortPlayers);
  const defs = scored.filter(p => p.pos === 'DEF').sort(sortPlayers);
  const mids = scored.filter(p => p.pos === 'MID').sort(sortPlayers);
  const fwds = scored.filter(p => p.pos === 'FWD').sort(sortPlayers);

  // Exact FPL formation rules: 1 GKP, 3 DEF, 2 MID, 1 FWD mandatory (7 players)
  if (gkps.length >= 1 && defs.length >= 3 && mids.length >= 2 && fwds.length >= 1) {
    // 1. Mandatory base: 1 GKP (respects locked keeper first, non-excluded, then highest score)
    const starters: typeof scored = [gkps[0]];

    // 2. Add all locked consensus outfielders directly into starting XI (respecting FPL max: 5 DEF, 5 MID, 3 FWD)
    const lockedDefs = defs.filter(p => p.isLocked && !p.isExcluded).slice(0, 5);
    const lockedMids = mids.filter(p => p.isLocked && !p.isExcluded).slice(0, 5);
    const lockedFwds = fwds.filter(p => p.isLocked && !p.isExcluded).slice(0, 3);
    starters.push(...lockedDefs, ...lockedMids, ...lockedFwds);

    const starterIdSet = new Set(starters.map(p => p.id));

    // 3. Satisfy FPL positional minimums: min 3 DEF, min 2 MID, min 1 FWD
    const currentDefs = starters.filter(p => p.pos === 'DEF').length;
    const currentMids = starters.filter(p => p.pos === 'MID').length;
    const currentFwds = starters.filter(p => p.pos === 'FWD').length;

    const neededDefs = Math.max(0, 3 - currentDefs);
    const neededMids = Math.max(0, 2 - currentMids);
    const neededFwds = Math.max(0, 1 - currentFwds);

    if (neededDefs > 0) {
      const remainingDefs = defs.filter(p => !starterIdSet.has(p.id));
      for (let i = 0; i < neededDefs && i < remainingDefs.length; i++) {
        starters.push(remainingDefs[i]);
        starterIdSet.add(remainingDefs[i].id);
      }
    }

    if (neededMids > 0) {
      const remainingMids = mids.filter(p => !starterIdSet.has(p.id));
      for (let i = 0; i < neededMids && i < remainingMids.length; i++) {
        starters.push(remainingMids[i]);
        starterIdSet.add(remainingMids[i].id);
      }
    }

    if (neededFwds > 0) {
      const remainingFwds = fwds.filter(p => !starterIdSet.has(p.id));
      for (let i = 0; i < neededFwds && i < remainingFwds.length; i++) {
        starters.push(remainingFwds[i]);
        starterIdSet.add(remainingFwds[i].id);
      }
    }

    // 4. Fill remaining flex slots up to 11 players from highest scoring eligible outfielders
    // (FPL limits: max 5 DEF, max 5 MID, max 3 FWD)
    if (starters.length < 11) {
      const flexPool = [
        ...defs.filter(p => !starterIdSet.has(p.id)),
        ...mids.filter(p => !starterIdSet.has(p.id)),
        ...fwds.filter(p => !starterIdSet.has(p.id))
      ].sort(sortPlayers);

      for (const candidate of flexPool) {
        if (starters.length >= 11) break;
        const countPos = starters.filter(p => p.pos === candidate.pos).length;
        // Cap starting DEF at max 4 to favor attacking formations (3-5-2, 3-4-3, 4-4-2, 4-3-3) over passive 5-DEF setups
        const maxPos = candidate.pos === 'DEF' ? 4 : candidate.pos === 'MID' ? 5 : 3;
        if (countPos < maxPos) {
          starters.push(candidate);
          starterIdSet.add(candidate.id);
        }
      }
    }

    return starters.map(p => p.id);
  }

  // Failsafe fallback
  return squadIds.slice(0, 11);
}

function getCorrelation(oracle: XPOracle, p1: number, p2: number): number {
  if (p1 === p2) return 1.0;
  
  const team1 = oracle.getTeam(p1);
  const team2 = oracle.getTeam(p2);
  const pos1 = oracle.getPosition(p1);
  const pos2 = oracle.getPosition(p2);

  if (team1 === team2) {
    if ((pos1 === 'GKP' && pos2 === 'DEF') || (pos1 === 'DEF' && pos2 === 'GKP')) return 0.75;
    if ((pos1 === 'MID' && pos2 === 'FWD') || (pos1 === 'FWD' && pos2 === 'MID')) return 0.55;
    if (pos1 === 'DEF' && pos2 === 'DEF') return 0.60;
    return 0.30;
  }
  
  return 0.02;
}

export function solveCaptain(
  oracle: XPOracle,
  gameweek: number,
  xiIds: number[],
  params: UtilityParameters = DEFAULT_PARAMETERS
): { captain: number; viceCaptain: number } {
  if (xiIds.length === 0) return { captain: 0, viceCaptain: 0 };
  
  const getCaptainScore = (id: number) => {
    const dist = oracle.getDistribution(id, gameweek);
    const eo = oracle.getTop1kEO?.(id) ?? 0;
    const pos = oracle.getPosition(id);
    const cost = oracle.getCost(id);
    const posMultiplier = (pos === 'FWD' || pos === 'MID') ? 1.25 : 0.80; // Heavily penalize defenders/GKPs as captains
    
    // Premium Talisman Weight: Captaincy belongs to elite talismans (Haaland, Salah, Palmer, Saka, etc.)
    // Budget assets (< £6.5m) or low-ceiling players are strongly discouraged from captaincy
    const premiumAnchor = cost >= 110 ? 2.5 : cost >= 90 ? 1.5 : cost >= 75 ? 0.5 : (cost < 65 ? -1.5 : 0.0);

    const targetTail = params.betaVariance > 0 ? (dist.tails[15] || 0) : (dist.tails[8] || 0);
    const tailWeight = Math.abs(params.betaVariance) * 10; 
    const skewReward = params.betaVariance > 0 ? ((dist.skewness || 0) * 0.5) : 0;
    const capEOWeight = Math.max(0, params.betaEO);

    return (dist.mean + premiumAnchor + (tailWeight * targetTail) + skewReward + (capEOWeight * eo / 100)) * posMultiplier;
  };

  const playersWithScores = xiIds.map(id => ({
    id,
    score: getCaptainScore(id)
  }));
  
  playersWithScores.sort((a, b) => b.score - a.score);
  const captain = playersWithScores[0];
  
  const vcParams = { ...params };
  if (vcParams.betaEO < 0) {
    vcParams.betaEO = Math.abs(vcParams.betaEO);
  }
  
  const getVCScore = (id: number) => {
    const dist = oracle.getDistribution(id, gameweek);
    const eo = oracle.getTop1kEO?.(id) ?? 0;
    const pos = oracle.getPosition(id);
    const cost = oracle.getCost(id);
    const posMultiplier = (pos === 'FWD' || pos === 'MID') ? 1.25 : 0.80;
    const premiumAnchor = cost >= 110 ? 2.5 : cost >= 90 ? 1.5 : cost >= 75 ? 0.5 : (cost < 65 ? -1.5 : 0.0);
    
    const targetTail = vcParams.betaVariance > 0 ? (dist.tails[15] || 0) : (dist.tails[8] || 0);
    const tailWeight = Math.abs(vcParams.betaVariance) * 10; 
    
    const baseScore = dist.mean + premiumAnchor + (tailWeight * targetTail) + (vcParams.betaEO * eo / 100);
    const lambda = 5.0;
    const correlation = getCorrelation(oracle, captain.id, id);
    
    return (baseScore * posMultiplier) - (lambda * correlation);
  };

  const vcCandidates = xiIds
    .filter(id => id !== captain.id)
    .map(id => ({ id, score: getVCScore(id) }));

  vcCandidates.sort((a, b) => b.score - a.score);
  const viceCaptain = vcCandidates[0] ? vcCandidates[0].id : captain.id;

  return { captain: captain.id, viceCaptain };
}

import { SquadState, getSellingPrice } from './simulator.js';

export function solveOptimalTransfers(
  oracle: XPOracle, 
  gameweek: number, 
  state: SquadState, 
  maxTransfers: number,
  horizon: number = 8,
  params: UtilityParameters = DEFAULT_PARAMETERS
): { squad: number[]; transfersIn: number[]; transfersOut: number[] } | null {
  const allIds = oracle.getAllPlayerIds();
  const currentSet = new Set(state.squad);
  
  let squadValue = 0;
  state.squad.forEach(id => {
    squadValue += getSellingPrice(oracle.getCost(id), state.purchasePrices[id] || oracle.getCost(id));
  });
  const budget = squadValue + state.bank;

  // Dynamic Defensive Diversification Setup
  const enableDiversification = params.enableDefensiveDiversification !== false;
  const maxStandardDef = params.maxStandardDefendersPerTeam ?? 1;
  const maxEliteDef = params.maxEliteDefendersPerTeam ?? 2;
  const elitePercentile = params.eliteDefensePercentile ?? 0.80;
  const eliteTeams = oracle.getEliteDefensiveTeams?.(elitePercentile) ?? new Set<string>();

  // Count existing players & defenders owned from each club in the current squad
  const currentTeamCounts: Record<string, number> = {};
  const currentDefTeamCounts: Record<string, number> = {};
  state.squad.forEach(id => {
    const team = oracle.getTeam(id);
    currentTeamCounts[team] = (currentTeamCounts[team] || 0) + 1;
    if (oracle.getPosition(id).toLowerCase() === 'def') {
      currentDefTeamCounts[team] = (currentDefTeamCounts[team] || 0) + 1;
    }
  });

  // Exact deterministic solver for k = 1 and k = 2 transfers.
  // Eliminates javascript-lp-solver branch-and-bound fragility on 500-variable binary MILPs,
  // guarantees the true global optimum in ~2-5ms, and produces 100% deterministic tie-breaking.
  if (maxTransfers === 1 || maxTransfers === 2) {
    interface TransferNode {
      id: number;
      pos: string;
      team: string;
      cost: number;
      score: number;
    }

    const getMaxDefAllowed = (team: string): number => {
      const baseAllowed = eliteTeams.has(team) ? maxEliteDef : maxStandardDef;
      return Math.max(baseAllowed, currentDefTeamCounts[team] || 0);
    };

    const currentNodes: TransferNode[] = state.squad.map(id => ({
      id,
      pos: oracle.getPosition(id).toLowerCase(),
      team: oracle.getTeam(id),
      cost: getSellingPrice(oracle.getCost(id), state.purchasePrices[id] || oracle.getCost(id)),
      score: getPlayerScore(oracle, gameweek, id, horizon, params)
    }));

    const candsByPos: Record<string, TransferNode[]> = { gkp: [], def: [], mid: [], fwd: [] };
    for (const id of allIds) {
      if (currentSet.has(id)) continue;
      const pos = oracle.getPosition(id).toLowerCase();
      if (!candsByPos[pos]) continue;
      const cost = oracle.getCost(id);
      let score = getPlayerScore(oracle, gameweek, id, horizon, params);
      const immediateDiff = oracle.getFixtureDifficulty?.(id, gameweek) ?? 3;
      if (immediateDiff >= 5) {
        score *= 0.65;
      }
      if (score > 0 || cost <= 45) {
        candsByPos[pos].push({ id, pos, team: oracle.getTeam(id), cost, score });
      }
    }

    const minCostByPos: Record<string, number> = {};
    for (const pos of Object.keys(candsByPos)) {
      candsByPos[pos].sort((a, b) => {
        if (Math.abs(b.score - a.score) > 1e-12) return b.score - a.score;
        if (a.cost !== b.cost) return a.cost - b.cost;
        return a.id - b.id;
      });
      minCostByPos[pos] = candsByPos[pos].reduce((m, c) => Math.min(m, c.cost), Infinity);
    }

    let bestGain = 0;
    let bestCostSum = Infinity;
    let bestInKey = '';
    let bestOut: number[] = [];
    let bestIn: number[] = [];

    const isStrictlyBetter = (gain: number, costSum: number, inIds: number[]): boolean => {
      if (gain > bestGain + 1e-9) return true;
      if (Math.abs(gain - bestGain) <= 1e-9 && gain > 1e-9) {
        if (costSum < bestCostSum) return true;
        if (costSum === bestCostSum) {
          const key = [...inIds].sort((a, b) => a - b).join(',');
          return bestInKey === '' || key < bestInKey;
        }
      }
      return false;
    };

    const recordMove = (gain: number, costSum: number, outIds: number[], inIds: number[]) => {
      bestGain = gain;
      bestCostSum = costSum;
      bestInKey = [...inIds].sort((a, b) => a - b).join(',');
      bestOut = outIds;
      bestIn = inIds;
    };

    // 1-transfer exhaustive scan
    for (const outA of currentNodes) {
      const remBudget = state.bank + outA.cost;
      const listA = candsByPos[outA.pos] || [];
      for (const inA of listA) {
        const gain = inA.score - outA.score;
        if (gain < bestGain - 1e-9) break;
        if (inA.cost > remBudget) continue;

        const teamCnt = (currentTeamCounts[inA.team] || 0) - (inA.team === outA.team ? 1 : 0) + 1;
        if (teamCnt > 3) continue;

        if (enableDiversification && outA.pos === 'def') {
          const defCnt = (currentDefTeamCounts[inA.team] || 0) - (inA.team === outA.team ? 1 : 0) + 1;
          if (defCnt > getMaxDefAllowed(inA.team)) continue;
        }

        if (isStrictlyBetter(gain, inA.cost, [inA.id])) {
          recordMove(gain, inA.cost, [outA.id], [inA.id]);
        }
      }
    }

    // 2-transfer exact sorted branch-and-bound scan
    if (maxTransfers >= 2) {
      for (let i = 0; i < currentNodes.length; i++) {
        const outA = currentNodes[i];
        const listA = candsByPos[outA.pos] || [];
        if (listA.length === 0) continue;

        for (let j = i + 1; j < currentNodes.length; j++) {
          const outB = currentNodes[j];
          const listB = candsByPos[outB.pos] || [];
          if (listB.length === 0) continue;

          const remBudget = state.bank + outA.cost + outB.cost;
          const baseOutScore = outA.score + outB.score;
          const samePos = outA.pos === outB.pos;
          const maxScoreB = listB[0].score;
          const minCostB = minCostByPos[outB.pos];

          for (let aIdx = 0; aIdx < listA.length; aIdx++) {
            const inA = listA[aIdx];
            if (inA.score + maxScoreB - baseOutScore < bestGain - 1e-9) break;
            if (inA.cost + minCostB > remBudget) continue;

            const bStart = samePos ? aIdx + 1 : 0;
            for (let bIdx = bStart; bIdx < listB.length; bIdx++) {
              const inB = listB[bIdx];
              const gain = inA.score + inB.score - baseOutScore;
              if (gain < bestGain - 1e-9) break;

              const pairCost = inA.cost + inB.cost;
              if (pairCost > remBudget) continue;

              // Verify max-3-per-club for both incoming players' clubs
              const deltaTeamA = (inA.team === inB.team ? 2 : 1) - (outA.team === inA.team ? 1 : 0) - (outB.team === inA.team ? 1 : 0);
              if ((currentTeamCounts[inA.team] || 0) + deltaTeamA > 3) continue;
              if (inB.team !== inA.team) {
                const deltaTeamB = 1 - (outA.team === inB.team ? 1 : 0) - (outB.team === inB.team ? 1 : 0);
                if ((currentTeamCounts[inB.team] || 0) + deltaTeamB > 3) continue;
              }

              // Verify defensive diversification for any incoming defender(s)
              if (enableDiversification) {
                if (inA.pos === 'def') {
                  const deltaDefA =
                    1 +
                    (inB.pos === 'def' && inB.team === inA.team ? 1 : 0) -
                    (outA.pos === 'def' && outA.team === inA.team ? 1 : 0) -
                    (outB.pos === 'def' && outB.team === inA.team ? 1 : 0);
                  if ((currentDefTeamCounts[inA.team] || 0) + deltaDefA > getMaxDefAllowed(inA.team)) continue;
                }
                if (inB.pos === 'def' && !(inA.pos === 'def' && inA.team === inB.team)) {
                  const deltaDefB =
                    1 -
                    (outA.pos === 'def' && outA.team === inB.team ? 1 : 0) -
                    (outB.pos === 'def' && outB.team === inB.team ? 1 : 0);
                  if ((currentDefTeamCounts[inB.team] || 0) + deltaDefB > getMaxDefAllowed(inB.team)) continue;
                }
              }

              if (isStrictlyBetter(gain, pairCost, [inA.id, inB.id])) {
                recordMove(gain, pairCost, [outA.id, outB.id], [inA.id, inB.id]);
              }
            }
          }
        }
      }
    }

    const outSet = new Set(bestOut);
    const newSquad = state.squad.filter(id => !outSet.has(id)).concat(bestIn);
    return { squad: newSquad, transfersIn: bestIn, transfersOut: bestOut };
  }

  const model: LPSolverModel = {
    optimize: "score",
    opType: "max",
    constraints: { 
      cost: { max: budget }, 
      total: { equal: 15 }, 
      gkp: { equal: 2 }, 
      def: { equal: 5 }, 
      mid: { equal: 5 }, 
      fwd: { equal: 3 },
      keep: { min: 15 - maxTransfers }
    },
    variables: {},
    ints: {},
    options: {
      timeout: 3000,
      tolerance: 0.0
    }
  };

  allIds.forEach(id => {
    const team = oracle.getTeam(id);
    if (!model.constraints[`team_${team}`]) {
      model.constraints[`team_${team}`] = { max: 3 };
    }

    const v = `p_${id}`;
    const pos = oracle.getPosition(id).toLowerCase();

    // Resulting squad defensive constraint: existing + incoming <= maxAllowed
    if (enableDiversification && pos === 'def') {
      const defKey = `def_team_${team}`;
      if (!model.constraints[defKey]) {
        const baseAllowed = eliteTeams.has(team) ? maxEliteDef : maxStandardDef;
        const currentCount = currentDefTeamCounts[team] || 0;
        const maxAllowed = Math.max(baseAllowed, currentCount);
        model.constraints[defKey] = { max: maxAllowed };
      }
    }
    
    let score = getPlayerScore(oracle, gameweek, id, horizon, params);
    const isCurrent = currentSet.has(id);
    const cost = isCurrent 
      ? getSellingPrice(oracle.getCost(id), state.purchasePrices[id] || oracle.getCost(id)) 
      : oracle.getCost(id);

    // Immediate Transfer-In Fixture Gate:
    // If transferring in a new player (!isCurrent) whose immediate fixture in `gameweek` is an FDR 5 match
    // (e.g. away at Man City / Arsenal), apply an immediate timing discount so the solver prefers
    // rolling the transfer or acquiring them on their green fixture swing instead.
    if (!isCurrent) {
      const immediateDiff = oracle.getFixtureDifficulty?.(id, gameweek) ?? 3;
      if (immediateDiff >= 5) {
        score *= 0.65;
      }
    }

    if (isCurrent || score > 0 || cost <= 45) {
      model.variables[v] = { 
        score, 
        cost, 
        total: 1, 
        [pos]: 1, 
        [`team_${team}`]: 1, 
        keep: isCurrent ? 1 : 0,
        [v]: 1
      };
      if (enableDiversification && pos === 'def') {
        model.variables[v][`def_team_${team}`] = 1;
      }
      model.constraints[v] = { max: 1 };
      model.ints[v] = 1;
    }
  });

  const solution = solver.Solve(model) as Record<string, any>;
  
  if (!solution || !solution.feasible) {
    return null;
  }

  const squad: number[] = [];
  for (const key in solution) {
    if (key.startsWith('p_')) {
      const val = solution[key];
      if (val === true || val === 1 || (typeof val === 'number' && val > 0.5)) {
        squad.push(parseInt(key.replace('p_', '')));
      }
    }
  }

  const newSet = new Set(squad);
  const transfersIn = squad.filter(id => !currentSet.has(id));
  const transfersOut = state.squad.filter(id => !newSet.has(id));

  return { squad, transfersIn, transfersOut };
}

