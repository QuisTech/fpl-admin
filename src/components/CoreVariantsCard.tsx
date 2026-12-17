import { useState, useMemo } from 'react';
import { cn } from '../lib/utils';
import { CoreVariantPlayer, RecommendationResponse, TeamSyncResponse } from '../types';
import { Layers, ShieldCheck, Sparkles, TrendingUp, Users, AlertTriangle } from 'lucide-react';

interface CoreVariantsCardProps {
  data: RecommendationResponse | null;
  syncedData?: TeamSyncResponse | null;
}

type VariantTab = 'top1k' | 'ai' | 'early' | 'mine';

const POS_BADGE: Record<string, string> = {
  GKP: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
  DEF: 'bg-sky-500/15 text-sky-300 border-sky-500/30',
  MID: 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30',
  FWD: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
};

export const CoreVariantsCard = ({ data, syncedData }: CoreVariantsCardProps) => {
  const radar = data?.coreVariants;
  const hasSynced = Boolean(syncedData?.squad && syncedData.squad.length > 0);
  const [activeTab, setActiveTab] = useState<VariantTab>('top1k');

  const syncedIds = useMemo(() => {
    const s = new Set<number>();
    syncedData?.squad?.forEach(p => s.add(p.id));
    return s;
  }, [syncedData]);

  const anchorIds = useMemo(() => {
    const s = new Set<number>();
    radar?.sharedAnchor?.forEach(p => s.add(p.id));
    return s;
  }, [radar]);

  const top40Map = useMemo(() => {
    const m = new Map<number, CoreVariantPlayer>();
    radar?.top40XpPool?.forEach(p => m.set(p.id, p));
    return m;
  }, [radar]);

  const myVariantAnalysis = useMemo(() => {
    if (!hasSynced || !syncedData?.squad || !radar) return null;

    const anchorOwned = radar.sharedAnchor.filter(p => syncedIds.has(p.id)).length;
    const myNonAnchorCore: Array<CoreVariantPlayer & { isEarly: boolean }> = [];
    const myFlaggedOrWeak: Array<{ id: number; name: string; pos: string; team: string; reason: string; isFlagged: boolean }> = [];

    for (const sp of syncedData.squad) {
      if (anchorIds.has(sp.id)) continue;
      const chance = sp.chance_of_playing_next_round;
      const isFlagged = sp.status === 'd' || sp.status === 'i' || sp.status === 's' || (chance !== null && chance !== undefined && chance < 100);
      const poolHit = top40Map.get(sp.id);

      if (isFlagged) {
        myFlaggedOrWeak.push({
          id: sp.id,
          name: sp.web_name,
          pos: sp.position,
          team: sp.team_short_name,
          reason: sp.news ? `${chance ?? 0}% • ${sp.news.split('-')[0].trim()}` : `${chance ?? 0}% flag`,
          isFlagged: true
        });
      } else if (poolHit) {
        myNonAnchorCore.push({
          ...poolHit,
          isEarly: poolHit.eo < 15
        });
      } else {
        myFlaggedOrWeak.push({
          id: sp.id,
          name: sp.web_name,
          pos: sp.position,
          team: sp.team_short_name,
          reason: 'Outside Top 40 5GW xP',
          isFlagged: false
        });
      }
    }

    myNonAnchorCore.sort((a, b) => b.xp5 - a.xp5);
    const earlyCount = myNonAnchorCore.filter(p => p.isEarly).length;
    const totalTop40Owned = anchorOwned + myNonAnchorCore.length;

    let diagnosis = '';
    if (anchorOwned >= 4 && earlyCount >= 3) {
      diagnosis = `In Core (${anchorOwned}/${radar.sharedAnchor.length} anchor) + ${earlyCount} early weapons — hold steady, avoid sideways swaps.`;
    } else if (anchorOwned >= 3) {
      diagnosis = `Solid Core (${anchorOwned}/${radar.sharedAnchor.length} anchor, ${totalTop40Owned}/15 in Top 40 xP). Upgrade flagged bench spots first.`;
    } else {
      diagnosis = `Light on Core Anchor (${anchorOwned}/${radar.sharedAnchor.length}). Prioritize missing anchor picks before punts.`;
    }

    return {
      anchorOwned,
      myNonAnchorCore,
      myFlaggedOrWeak,
      earlyCount,
      totalTop40Owned,
      diagnosis
    };
  }, [hasSynced, syncedData, radar, syncedIds, anchorIds, top40Map]);

  if (!radar || !radar.sharedAnchor || radar.sharedAnchor.length === 0) return null;

  const effectiveTab: VariantTab = activeTab === 'mine' && !hasSynced ? 'top1k' : activeTab;

  const activeList: CoreVariantPlayer[] =
    effectiveTab === 'top1k'
      ? radar.top1kCrowd
      : effectiveTab === 'ai'
      ? radar.aiForwardXp
      : effectiveTab === 'early'
      ? radar.earlyNextCore
      : [];

  const tabHint =
    effectiveTab === 'top1k'
      ? 'High Top 1k ownership picks outside the shared anchor.'
      : effectiveTab === 'ai'
      ? 'Highest 5-GW forward xP alternatives outside the shared anchor.'
      : effectiveTab === 'early'
      ? 'Top-35 forward xP picks still under 15% Top 1k EO (2–3 wks early).'
      : 'Your non-anchor core weapons & flagged spots to fix first.';

  const renderPlayerRow = (p: CoreVariantPlayer, idx: number, total: number, highlightEarly?: boolean) => {
    const isOwned = syncedIds.has(p.id);
    return (
      <div
        key={p.id}
        className={cn(
          'flex items-center justify-between py-1.5 border-b border-fpl-border/60 gap-2',
          idx >= total - 1 && 'border-0 pb-0'
        )}
      >
        <div className="flex items-center gap-2 min-w-0">
          <span
            className={cn(
              'text-[8.5px] font-black px-1.5 py-0.5 rounded border shrink-0',
              POS_BADGE[p.position] || 'bg-slate-800 text-slate-300 border-slate-700'
            )}
          >
            {p.position}
          </span>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <span className="text-xs font-bold text-slate-100 truncate">{p.web_name}</span>
              {isOwned && (
                <span className="text-[8px] font-black uppercase px-1 py-0.2 rounded bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 shrink-0">
                  OWN
                </span>
              )}
              {highlightEarly && (
                <span className="text-[8px] font-black uppercase px-1 py-0.2 rounded bg-cyan-500/20 text-cyan-300 border border-cyan-500/30 shrink-0">
                  EARLY
                </span>
              )}
            </div>
            <div className="text-[9.5px] text-slate-500 font-mono">
              {p.team_short_name} · £{(p.now_cost / 10).toFixed(1)}m · #{p.overallXpRank} xP
            </div>
          </div>
        </div>
        <div className="text-right shrink-0">
          <div className="text-xs font-mono font-bold text-fpl-green">{p.xp5.toFixed(1)} xP</div>
          <div className="text-[9px] font-mono text-slate-400">
            {p.eo > 0 ? `${p.eo.toFixed(0)}% EO` : `${p.ownership.toFixed(0)}% Own`}
          </div>
        </div>
      </div>
    );
  };

  return (
    <div className="bg-card-bg border border-fpl-border rounded-3xl p-4 sm:p-5 flex flex-col shadow-sm">
      {/* Header */}
      <div className="flex items-center justify-between mb-1.5">
        <div className="flex items-center gap-1.5">
          <Layers className="w-3.5 h-3.5 text-fpl-green" />
          <h2 className="text-[10px] font-black text-slate-400 uppercase tracking-widest">
            Core &amp; Variants Radar
          </h2>
        </div>
        <span className="text-[8.5px] font-mono font-bold px-2 py-0.5 rounded-md bg-slate-950 border border-fpl-border/60 text-emerald-400">
          GW{radar.gameweek} · {radar.horizonGws}GW
        </span>
      </div>
      <p className="text-[10px] text-slate-500 mb-3 leading-snug">
        Shared anchor + swappable high-xP variants so you never chase sideways.
      </p>

      {/* Section 1: Shared Core Anchor */}
      <div className="bg-slate-950/60 border border-fpl-border/70 rounded-2xl p-3 mb-3">
        <div className="flex items-center justify-between mb-2">
          <div className="flex items-center gap-1.5">
            <ShieldCheck className="w-3 h-3 text-emerald-400" />
            <span className="text-[9.5px] font-black uppercase tracking-wider text-slate-300">
              Shared Anchor ({radar.sharedAnchor.length})
            </span>
          </div>
          {myVariantAnalysis && (
            <span
              className={cn(
                'text-[8.5px] font-mono font-bold px-1.5 py-0.5 rounded border',
                myVariantAnalysis.anchorOwned >= 4
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : myVariantAnalysis.anchorOwned >= 3
                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                  : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
              )}
            >
              {myVariantAnalysis.anchorOwned}/{radar.sharedAnchor.length} Owned
            </span>
          )}
        </div>
        <div>
          {radar.sharedAnchor.map((p, i) => renderPlayerRow(p, i, radar.sharedAnchor.length))}
        </div>
      </div>

      {/* Section 2: Swappable Core Variants Switcher */}
      <div className="flex items-center justify-between mb-2">
        <span className="text-[9.5px] font-black uppercase tracking-wider text-slate-400">
          Swappable Variants
        </span>
      </div>

      <div className={cn('grid gap-1 bg-slate-950 p-1 rounded-xl border border-fpl-border mb-2.5', hasSynced ? 'grid-cols-4' : 'grid-cols-3')}>
        <button
          onClick={() => setActiveTab('top1k')}
          className={cn(
            'flex items-center justify-center gap-1 py-1 px-1.5 rounded-lg text-[9.5px] font-black uppercase tracking-wide transition-all cursor-pointer',
            effectiveTab === 'top1k'
              ? 'bg-fpl-purple text-white shadow-sm'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
          )}
          title="Top 1k Crowd Core Variant"
        >
          <Users className="w-2.5 h-2.5 hidden sm:inline" />
          <span>Top 1k</span>
        </button>
        <button
          onClick={() => setActiveTab('ai')}
          className={cn(
            'flex items-center justify-center gap-1 py-1 px-1.5 rounded-lg text-[9.5px] font-black uppercase tracking-wide transition-all cursor-pointer',
            effectiveTab === 'ai'
              ? 'bg-fpl-green text-slate-950 shadow-sm'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
          )}
          title="AI Forward 5-GW xP Variant"
        >
          <TrendingUp className="w-2.5 h-2.5 hidden sm:inline" />
          <span>AI xP</span>
        </button>
        <button
          onClick={() => setActiveTab('early')}
          className={cn(
            'flex items-center justify-center gap-1 py-1 px-1.5 rounded-lg text-[9.5px] font-black uppercase tracking-wide transition-all cursor-pointer',
            effectiveTab === 'early'
              ? 'bg-cyan-400 text-slate-950 shadow-sm'
              : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
          )}
          title="Early Next-Core Weapons (<15% Top 1k EO)"
        >
          <Sparkles className="w-2.5 h-2.5 hidden sm:inline" />
          <span>Early</span>
        </button>
        {hasSynced && (
          <button
            onClick={() => setActiveTab('mine')}
            className={cn(
              'flex items-center justify-center gap-1 py-1 px-1.5 rounded-lg text-[9.5px] font-black uppercase tracking-wide transition-all cursor-pointer',
              effectiveTab === 'mine'
                ? 'bg-emerald-400 text-slate-950 shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
            )}
            title="Your Synced Squad Variant Diagnosis"
          >
            <span>Mine</span>
          </button>
        )}
      </div>

      <p className="text-[9.5px] text-slate-500 mb-2 leading-snug">{tabHint}</p>

      {/* Active Variant List */}
      {effectiveTab !== 'mine' ? (
        <div className="space-y-0.5">
          {activeList.length > 0 ? (
            activeList.map((p, i) => renderPlayerRow(p, i, activeList.length, effectiveTab === 'early'))
          ) : (
            <div className="text-[10px] text-slate-500 py-3 text-center">No candidates match this filter right now.</div>
          )}
        </div>
      ) : myVariantAnalysis ? (
        <div className="space-y-2.5">
          <div className="text-[10px] leading-snug p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/25 text-emerald-200">
            {myVariantAnalysis.diagnosis}
          </div>

          {myVariantAnalysis.myNonAnchorCore.length > 0 && (
            <div>
              <div className="text-[9px] font-black uppercase tracking-wider text-slate-400 mb-1">
                Your Core Variant ({myVariantAnalysis.myNonAnchorCore.length})
              </div>
              {myVariantAnalysis.myNonAnchorCore.slice(0, 6).map((p, i, arr) =>
                renderPlayerRow(p, i, arr.length, p.isEarly)
              )}
            </div>
          )}

          {myVariantAnalysis.myFlaggedOrWeak.length > 0 && (
            <div className="pt-2 border-t border-fpl-border/60">
              <div className="flex items-center gap-1 text-[9px] font-black uppercase tracking-wider text-amber-400 mb-1">
                <AlertTriangle className="w-3 h-3" />
                <span>Flagged / Bench Watch ({myVariantAnalysis.myFlaggedOrWeak.length})</span>
              </div>
              <div className="space-y-1">
                {myVariantAnalysis.myFlaggedOrWeak.slice(0, 4).map(item => (
                  <div key={item.id} className="flex items-center justify-between text-[10px]">
                    <span className="font-bold text-slate-300 truncate">
                      {item.name} <span className="text-slate-500 font-mono">({item.team})</span>
                    </span>
                    <span
                      className={cn(
                        'font-mono text-[9px] truncate max-w-[140px]',
                        item.isFlagged ? 'text-amber-300' : 'text-slate-500'
                      )}
                    >
                      {item.reason}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
};
