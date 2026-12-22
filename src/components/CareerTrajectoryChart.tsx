import { useState, useMemo } from 'react';
import { TrendingUp, Activity, ChevronDown, ChevronUp } from 'lucide-react';
import { cn } from '../lib/utils';

export interface ChartGameweekItem {
  gameweek: number;
  netPoints: number;
  expectedPoints?: number;
  cumulativePoints: number;
  averageScore?: number;
  isRolledTransfer?: boolean;
  transfersIn?: { name: string }[];
  transfersOut?: { name: string }[];
  captain?: { web_name: string };
  activeCaptain?: { web_name: string };
  chipActive?: string | null;
  humanComparison?: {
    netPoints: number;
    cumulativePoints: number;
    transfersCost: number;
    alphaDelta: number;
    cumulativeAlphaDelta: number;
  };
}

interface CareerTrajectoryChartProps {
  mode: 'autonomous' | 'synced' | 'forward';
  gameweeks: ChartGameweekItem[];
  dynamicGameweeks?: ChartGameweekItem[] | null;
  selectedGw: number;
  onSelectGw: (gw: number) => void;
  basePoints?: number;
  isViewingDynamic?: boolean;
}

interface ChartPoint {
  gw: number;
  ai: number;
  cumAi: number;
  you: number | null;
  cumYou: number | null;
  hit: number;
  dyn: number | null;
  cumDyn: number | null;
  avg: number | null;
  cumAvg: number | null;
  moveSummary: string;
  captain: string;
  chip: string | null;
}

export function CareerTrajectoryChart({
  mode,
  gameweeks,
  dynamicGameweeks,
  selectedGw,
  onSelectGw,
  basePoints = 0,
  isViewingDynamic = false,
}: CareerTrajectoryChartProps) {
  const [viewMode, setViewMode] = useState<'weekly' | 'cumulative'>('weekly');
  const [hoveredGw, setHoveredGw] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState(false);

  const points: ChartPoint[] = useMemo(() => {
    if (!gameweeks || gameweeks.length === 0) return [];
    const dynMap = new Map<number, ChartGameweekItem>();
    if (Array.isArray(dynamicGameweeks)) {
      dynamicGameweeks.forEach((g) => dynMap.set(g.gameweek, g));
    }

    let runningAvg = 0;
    let runningForward = basePoints;

    return gameweeks.map((g) => {
      const isForward = mode === 'forward';
      const aiVal = isForward ? Number((g.expectedPoints ?? g.netPoints ?? 0).toFixed(1)) : g.netPoints;
      if (isForward) {
        runningForward = Number((runningForward + aiVal).toFixed(1));
      }
      const cumAi = isForward ? runningForward : g.cumulativePoints;

      const avgVal = !isForward && typeof g.averageScore === 'number' && g.averageScore > 0 ? g.averageScore : null;
      if (avgVal !== null) runningAvg += avgVal;

      const dynGw = dynMap.get(g.gameweek);
      const tIn = g.transfersIn || [];
      const tOut = g.transfersOut || [];
      let moveSummary = 'ROLL FT';
      if (g.gameweek === 1 && mode !== 'forward') {
        moveSummary = 'Base GW1 Squad';
      } else if (tIn.length > 0 && tOut.length > 0) {
        moveSummary = tIn
          .map((inP, idx) => `${tOut[idx]?.name || 'Out'} → ${inP.name}`)
          .join(', ');
      } else if (g.isRolledTransfer) {
        moveSummary = 'ROLL FT';
      }

      return {
        gw: g.gameweek,
        ai: aiVal,
        cumAi,
        you: g.humanComparison ? g.humanComparison.netPoints : null,
        cumYou: g.humanComparison ? g.humanComparison.cumulativePoints : null,
        hit: g.humanComparison?.transfersCost ? -Math.abs(g.humanComparison.transfersCost) : 0,
        dyn: dynGw ? dynGw.netPoints : null,
        cumDyn: dynGw ? dynGw.cumulativePoints : null,
        avg: avgVal,
        cumAvg: avgVal !== null ? runningAvg : null,
        moveSummary,
        captain: g.activeCaptain?.web_name || g.captain?.web_name || '—',
        chip: g.chipActive || null,
      };
    });
  }, [gameweeks, dynamicGameweeks, mode, basePoints]);

  if (points.length < 2) return null;

  const isWeekly = viewMode === 'weekly';
  const hasHuman = mode === 'synced' && points.some((p) => p.you !== null);
  const hasAvg = mode !== 'forward' && points.some((p) => p.avg !== null);
  const hasDynamicDiff =
    mode === 'synced' &&
    points.some((p) => p.dyn !== null && p.dyn !== p.ai);

  const aiMean = Number(
    (points.reduce((sum, p) => sum + p.ai, 0) / points.length).toFixed(1)
  );
  const minAi = Math.min(...points.map((p) => p.ai));
  const maxAi = Math.max(...points.map((p) => p.ai));

  // Auto-detect biggest patience rebounds (dip below mean followed by >= +18 pt bounce next GW)
  const rebounds: string[] = [];
  if (mode !== 'forward') {
    for (let i = 1; i < points.length; i++) {
      if (points[i - 1].ai < aiMean - 5 && points[i].ai - points[i - 1].ai >= 18) {
        rebounds.push(`GW${points[i - 1].gw}→${points[i].gw}: ${points[i - 1].ai}→${points[i].ai}`);
      }
    }
  }

  const activeGw = hoveredGw ?? selectedGw;
  const activePoint =
    points.find((p) => p.gw === activeGw) || points[points.length - 1];

  // SVG Geometry
  const svgW = Math.max(720, points.length * 50);
  const svgH = 250;
  const pad = { top: 24, right: 26, bottom: 32, left: 46 };
  const plotW = svgW - pad.left - pad.right;
  const plotH = svgH - pad.top - pad.bottom;

  const allYValues: number[] = [];
  points.forEach((p) => {
    allYValues.push(isWeekly ? p.ai : p.cumAi);
    if (hasHuman) allYValues.push(isWeekly ? (p.you ?? 0) : (p.cumYou ?? 0));
    if (hasDynamicDiff) allYValues.push(isWeekly ? (p.dyn ?? 0) : (p.cumDyn ?? 0));
    if (hasAvg) allYValues.push(isWeekly ? (p.avg ?? 0) : (p.cumAvg ?? 0));
  });

  const rawMax = Math.max(...allYValues, 10);
  const rawMin = isWeekly ? 0 : Math.max(0, Math.floor((Math.min(...allYValues) - 40) / 50) * 50);
  const maxY = isWeekly
    ? Math.ceil((rawMax + 12) / 25) * 25
    : Math.ceil((rawMax + 50) / 100) * 100;
  const minY = isWeekly ? 0 : rawMin;
  const spanY = Math.max(1, maxY - minY);

  const tickCount = 4;
  const yTicks = Array.from({ length: tickCount + 1 }, (_, i) =>
    Math.round(minY + (spanY * i) / tickCount)
  );

  const xFor = (idx: number) =>
    pad.left + (idx / Math.max(1, points.length - 1)) * plotW;
  const yFor = (val: number) =>
    pad.top + plotH - ((val - minY) / spanY) * plotH;

  const buildPath = (getter: (p: ChartPoint) => number | null) => {
    const segs: string[] = [];
    points.forEach((p, i) => {
      const v = getter(p);
      if (v === null) return;
      segs.push(`${segs.length === 0 ? 'M' : 'L'} ${xFor(i).toFixed(1)} ${yFor(v).toFixed(1)}`);
    });
    return segs.join(' ');
  };

  const aiPath = buildPath((p) => (isWeekly ? p.ai : p.cumAi));
  const aiAreaPath = `${aiPath} L ${xFor(points.length - 1).toFixed(1)} ${yFor(minY).toFixed(1)} L ${xFor(0).toFixed(1)} ${yFor(minY).toFixed(1)} Z`;
  const youPath = hasHuman ? buildPath((p) => (isWeekly ? p.you : p.cumYou)) : '';
  const dynPath = hasDynamicDiff ? buildPath((p) => (isWeekly ? p.dyn : p.cumDyn)) : '';
  const avgPath = hasAvg ? buildPath((p) => (isWeekly ? p.avg : p.cumAvg)) : '';

  const lastPt = points[points.length - 1];
  const aiLabel =
    mode === 'forward'
      ? 'Projected AI'
      : mode === 'autonomous'
      ? 'Autonomous AI'
      : isViewingDynamic
      ? 'Dynamic AI'
      : 'Frozen AI';

  const activeIdx = points.findIndex((p) => p.gw === activePoint.gw);
  const activeAiVal = isWeekly ? activePoint.ai : activePoint.cumAi;
  const activeYouVal = isWeekly ? activePoint.you : activePoint.cumYou;
  const activeDynVal = isWeekly ? activePoint.dyn : activePoint.cumDyn;
  const activeAvgVal = isWeekly ? activePoint.avg : activePoint.cumAvg;
  const activeDelta = activeYouVal !== null ? Number((activeAiVal - activeYouVal).toFixed(1)) : null;

  return (
    <div className="bg-slate-950/80 border border-fpl-border rounded-2xl p-4 shadow-sm space-y-3">
      {/* Header + Controls */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="p-1.5 rounded-lg bg-fpl-green/10 border border-fpl-green/25 text-fpl-green">
              {isWeekly ? <Activity className="w-4 h-4" /> : <TrendingUp className="w-4 h-4" />}
            </div>
            <div>
              <h3 className="text-xs font-black uppercase tracking-wider text-white">
                {mode === 'forward'
                  ? 'Forward Horizon xP Trajectory'
                  : 'GW-by-GW Performance & Variance Trajectory'}
              </h3>
              <p className="text-[10px] text-slate-400">
                Click any Gameweek dot to inspect its squad &amp; transfer decision below
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="lg:hidden p-1.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-white"
            title={collapsed ? 'Expand chart' : 'Collapse chart'}
          >
            {collapsed ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {/* Toggle Pill */}
          <div className="inline-flex bg-slate-900 border border-slate-800 rounded-xl p-0.5 text-[11px] font-bold">
            <button
              type="button"
              onClick={() => setViewMode('weekly')}
              className={cn(
                'px-2.5 py-1 rounded-lg transition-all',
                isWeekly
                  ? 'bg-fpl-green text-slate-950 shadow-sm font-black'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              Weekly Roller-Coaster
            </button>
            <button
              type="button"
              onClick={() => setViewMode('cumulative')}
              className={cn(
                'px-2.5 py-1 rounded-lg transition-all',
                !isWeekly
                  ? 'bg-fpl-green text-slate-950 shadow-sm font-black'
                  : 'text-slate-400 hover:text-white'
              )}
            >
              Cumulative Race
            </button>
          </div>

          {/* Legend */}
          <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <span className="w-2.5 h-2.5 rounded-full bg-fpl-green inline-block" />
              <span className="font-bold text-white">
                {aiLabel} ({lastPt.cumAi})
              </span>
            </span>
            {hasHuman && lastPt.cumYou !== null && (
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-cyan-400 inline-block" />
                <span>You ({lastPt.cumYou})</span>
              </span>
            )}
            {hasDynamicDiff && lastPt.cumDyn !== null && (
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-purple-400 inline-block" />
                <span>Dynamic ({lastPt.cumDyn})</span>
              </span>
            )}
            {hasAvg && lastPt.cumAvg !== null && (
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-slate-500 inline-block" />
                <span>Global Avg ({lastPt.cumAvg})</span>
              </span>
            )}
          </div>

          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="hidden lg:inline-flex p-1.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-400 hover:text-white"
            title={collapsed ? 'Expand chart' : 'Collapse chart'}
          >
            {collapsed ? <ChevronDown className="w-4 h-4" /> : <ChevronUp className="w-4 h-4" />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <>
          {/* Live Interactive Readout Bar (fixed 2-row height prevents vertical layout shift on hover) */}
          <div className="flex flex-col gap-1.5 bg-slate-900/70 border border-slate-800/80 rounded-xl px-3 py-2 text-xs">
            <div className="flex items-center gap-x-3 flex-nowrap overflow-x-auto custom-scrollbar min-h-[22px]">
              <span className="font-mono font-black text-white bg-slate-800 px-2 py-0.5 rounded-md shrink-0">
                GW{activePoint.gw}
              </span>
              <span className="text-slate-300 shrink-0">
                {aiLabel}:{' '}
                <strong className="font-mono text-fpl-green">
                  {activeAiVal} {mode === 'forward' && isWeekly ? 'xP' : 'pts'}
                </strong>
              </span>
              {hasHuman && activeYouVal !== null && (
                <span className="text-slate-300 shrink-0">
                  You:{' '}
                  <strong className="font-mono text-cyan-400">{activeYouVal} pts</strong>
                  {isWeekly && activePoint.hit < 0 && (
                    <span className="ml-1 font-mono font-bold text-rose-400">
                      (Hit {activePoint.hit})
                    </span>
                  )}
                </span>
              )}
              {hasDynamicDiff && activeDynVal !== null && (
                <span className="text-slate-300 shrink-0">
                  Dynamic:{' '}
                  <strong className="font-mono text-purple-400">{activeDynVal} pts</strong>
                </span>
              )}
              {hasAvg && activeAvgVal !== null && (
                <span className="text-slate-400 shrink-0">
                  Avg: <span className="font-mono text-slate-300">{activeAvgVal}</span>
                </span>
              )}
              {activeDelta !== null && (
                <span
                  className={cn(
                    'font-mono font-bold px-1.5 py-0.5 rounded shrink-0',
                    activeDelta >= 0
                      ? 'bg-emerald-500/15 text-emerald-400'
                      : 'bg-amber-500/15 text-amber-300'
                  )}
                >
                  {activeDelta >= 0 ? `+${activeDelta}` : activeDelta} vs You
                </span>
              )}
              {activePoint.chip && (
                <span className="font-mono font-black text-[10px] px-1.5 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/40 shrink-0">
                  CHIP: {activePoint.chip}
                </span>
              )}
            </div>

            <div className="text-[11px] text-slate-400 flex items-center justify-between gap-3 min-h-[18px]">
              <span className="min-w-0 truncate" title={activePoint.moveSummary}>
                Move: <strong className="text-slate-200">{activePoint.moveSummary}</strong>
              </span>
              <span className="shrink-0">
                (C): <strong className="text-amber-300">{activePoint.captain}</strong>
              </span>
            </div>
          </div>

          {/* Responsive SVG Chart */}
          <div
            className="w-full overflow-x-auto custom-scrollbar"
            onMouseLeave={() => setHoveredGw(null)}
          >
            <svg
              viewBox={`0 0 ${svgW} ${svgH}`}
              className="w-full h-auto block select-none"
              style={{ minWidth: `${Math.min(svgW, 560)}px` }}
              role="img"
              aria-label="Career Mode Points Trajectory Chart"
            >
              <defs>
                <linearGradient id="aiAreaGrad" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="#00ff87" stopOpacity="0.22" />
                  <stop offset="100%" stopColor="#00ff87" stopOpacity="0.01" />
                </linearGradient>
              </defs>

              {/* Y-Axis Gridlines & Labels */}
              {yTicks.map((tick) => {
                const y = yFor(tick);
                return (
                  <g key={tick}>
                    <line
                      x1={pad.left}
                      y1={y}
                      x2={svgW - pad.right}
                      y2={y}
                      stroke="#1e293b"
                      strokeWidth={1}
                      strokeDasharray={tick === minY ? undefined : '3,3'}
                    />
                    <text
                      x={pad.left - 8}
                      y={y + 4}
                      textAnchor="end"
                      fill="#64748b"
                      fontSize="11"
                      fontFamily="monospace"
                    >
                      {tick}
                    </text>
                  </g>
                );
              })}

              {/* AI Weekly Mean Reference Line */}
              {isWeekly && (
                <g>
                  <line
                    x1={pad.left}
                    y1={yFor(aiMean)}
                    x2={svgW - pad.right}
                    y2={yFor(aiMean)}
                    stroke="#00ff87"
                    strokeWidth={1.2}
                    strokeDasharray="5,4"
                    opacity={0.45}
                  />
                  <text
                    x={svgW - pad.right - 2}
                    y={yFor(aiMean) - 5}
                    textAnchor="end"
                    fill="#00ff87"
                    fontSize="10.5"
                    fontWeight="700"
                    fontFamily="monospace"
                    opacity={0.85}
                  >
                    AI Avg {aiMean}
                  </text>
                </g>
              )}

              {/* Area Fill under AI Curve */}
              <path d={aiAreaPath} fill="url(#aiAreaGrad)" />

              {/* Official Global Average Dashed Line */}
              {hasAvg && avgPath && (
                <path
                  d={avgPath}
                  fill="none"
                  stroke="#64748b"
                  strokeWidth={1.6}
                  strokeDasharray="4,4"
                  opacity={0.75}
                />
              )}

              {/* Dynamic AI Line (if differs from Frozen) */}
              {hasDynamicDiff && dynPath && (
                <path
                  d={dynPath}
                  fill="none"
                  stroke="#c084fc"
                  strokeWidth={1.8}
                  strokeDasharray="5,3"
                  opacity={0.8}
                />
              )}

              {/* Human Line */}
              {hasHuman && youPath && (
                <path
                  d={youPath}
                  fill="none"
                  stroke="#22d3ee"
                  strokeWidth={2.2}
                  strokeLinejoin="round"
                  strokeLinecap="round"
                />
              )}

              {/* Primary AI Line */}
              <path
                d={aiPath}
                fill="none"
                stroke="#00ff87"
                strokeWidth={2.8}
                strokeLinejoin="round"
                strokeLinecap="round"
              />

              {/* Active Cursor Line */}
              {activeIdx >= 0 && (
                <line
                  x1={xFor(activeIdx)}
                  y1={pad.top}
                  x2={xFor(activeIdx)}
                  y2={pad.top + plotH}
                  stroke="#f8fafc"
                  strokeWidth={1}
                  opacity={0.22}
                />
              )}

              {/* Data Points + Click/Hover Hit Targets */}
              {points.map((p, idx) => {
                const cx = xFor(idx);
                const aiY = yFor(isWeekly ? p.ai : p.cumAi);
                const isActive = p.gw === activePoint.gw;
                const isSelected = p.gw === selectedGw;
                const colW = plotW / Math.max(1, points.length - 1);

                const showPointLabel =
                  (isWeekly &&
                    (isActive ||
                      p.ai === maxAi ||
                      p.ai === minAi ||
                      idx === points.length - 1)) ||
                  (!isWeekly && idx === points.length - 1);

                const labelBelow = isWeekly && p.ai === minAi && !isActive;

                return (
                  <g key={p.gw}>
                    {/* X-axis label */}
                    <text
                      x={cx}
                      y={svgH - 9}
                      textAnchor="middle"
                      fill={isSelected ? '#00ff87' : isActive ? '#f8fafc' : '#64748b'}
                      fontSize="11"
                      fontFamily="monospace"
                      fontWeight={isSelected || isActive ? '700' : '400'}
                    >
                      G{p.gw}
                    </text>

                    {/* Human dot */}
                    {hasHuman && (isWeekly ? p.you : p.cumYou) !== null && (
                      <circle
                        cx={cx}
                        cy={yFor((isWeekly ? p.you : p.cumYou) as number)}
                        r={isActive ? 4.5 : 2.8}
                        fill={isWeekly && p.hit < 0 ? '#fb7185' : '#22d3ee'}
                        stroke="#020617"
                        strokeWidth={1.5}
                      />
                    )}

                    {/* Selected halo on AI dot */}
                    {isSelected && (
                      <circle
                        cx={cx}
                        cy={aiY}
                        r={8}
                        fill="#00ff87"
                        opacity={0.18}
                      />
                    )}

                    {/* AI dot */}
                    <circle
                      cx={cx}
                      cy={aiY}
                      r={isActive ? 5.2 : 3.5}
                      fill="#00ff87"
                      stroke="#020617"
                      strokeWidth={1.5}
                    />

                    {/* Chip tag on Forward Roadmap */}
                    {p.chip && (
                      <text
                        x={cx}
                        y={Math.max(14, aiY - 11)}
                        textAnchor="middle"
                        fill="#c084fc"
                        fontSize="10"
                        fontWeight="800"
                        fontFamily="monospace"
                      >
                        {p.chip}
                      </text>
                    )}

                    {/* Value label on extremes / active / final */}
                    {showPointLabel && !p.chip && (
                      <text
                        x={idx === points.length - 1 && !isWeekly ? cx - 4 : cx}
                        y={labelBelow ? aiY + 15 : Math.max(14, aiY - 9)}
                        textAnchor={idx === points.length - 1 && !isWeekly ? 'end' : 'middle'}
                        fill="#00ff87"
                        fontSize="11"
                        fontWeight="700"
                        fontFamily="monospace"
                      >
                        {isWeekly ? p.ai : p.cumAi}
                      </text>
                    )}

                    {/* Full-height transparent hover/click column (covers G1..G16 x-axis labels) */}
                    <rect
                      x={cx - colW / 2}
                      y={0}
                      width={colW}
                      height={svgH}
                      fill="transparent"
                      style={{ cursor: 'pointer' }}
                      onMouseEnter={() => setHoveredGw(p.gw)}
                      onClick={() => onSelectGw(p.gw)}
                    />
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Bottom Pattern Summary Strip */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
            <span>
              {aiLabel} Mean:{' '}
              <strong className="font-mono text-white">
                {aiMean} {mode === 'forward' ? 'xP' : 'pts'}/GW
              </strong>{' '}
              <span className="text-slate-500">
                (Range: {minAi}–{maxAi})
              </span>
            </span>
            {rebounds.length > 0 && (
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="text-slate-500">Patience rebounds:</span>
                {rebounds.slice(-4).map((r) => (
                  <span
                    key={r}
                    className="font-mono font-bold text-emerald-400 bg-emerald-500/10 border border-emerald-500/20 px-1.5 py-0.5 rounded"
                  >
                    {r}
                  </span>
                ))}
              </span>
            )}
          </div>
        </>
      )}
    </div>
  );
}
