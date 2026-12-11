import axios from 'axios';
import fs from 'fs';
import path from 'path';

export const TRACKED_ACCOUNTS = [
  { email: 'michquis@gmail.com', teamId: 532002, mode: 'fplform-s-mode', label: 'FPLForm (Safe Mode)', group: 'FPLForm' },
  { email: 'quismich@gmail.com', teamId: 1884833, mode: 'fplform-risky-mode', label: 'FPLForm (Risky Mode)', group: 'FPLForm' },
  { email: 'smichqui@gmail.com', teamId: 3097103, mode: 'fplform-value-mode', label: 'FPLForm (Value Mode)', group: 'FPLForm' },

  { email: 'michael.marquis05@gmail.com', teamId: 902458, mode: 'eye-test-risky-mode', label: 'Eye-Test (Risky Mode)', group: 'Eye-Test' },
  { email: 'michaelmabbing8@gmail.com', teamId: 904491, mode: 'eye-test-value-mode', label: 'Eye-Test (Value Mode)', group: 'Eye-Test' },
  { email: 'abimbolamarquis@gmail.com', teamId: 601847, mode: 'eye-test-safe-mode', label: 'Eye-Test (Safe Mode)', group: 'Eye-Test' },

  { email: 'michaelmabbing@gmail.com', teamId: 906422, mode: 'native-risky-mode', label: 'Native FPL (Risky Mode)', group: 'Native FPL' },
  { email: 'michaelmabbing@yahoo.com', teamId: 1921923, mode: 'native-safe-mode', label: 'Native FPL (Safe Mode)', group: 'Native FPL' },
  { email: 'michealmabbing@gmail.com', teamId: 1924837, mode: 'native-value-mode', label: 'Native FPL (Value Mode)', group: 'Native FPL' },

  { email: 'brucelans@gmail.com', teamId: 600311, mode: 'fpl-strategist-s-m', label: 'FPL Strategist (Safe Mode)', group: 'Strategist' },

  { email: 'hydroquisc@gmail.com', teamId: 3274378, mode: 'fpl-optimizer-s-m', label: 'FPL Optimizer (Safe Mode)', group: 'Optimizer' },
  { email: 'cwfacwfa@gmail.com', teamId: 9291073, mode: 'fpl-optimizer-r-m', label: 'FPL Optimizer (Risky Mode)', group: 'Optimizer' },

  { email: 'inspirenovaent@gmail.com', teamId: 903137, mode: 'fpl-horizon-s-m', label: 'FPL Horizon (Safe Mode)', group: 'Horizon Flagship' },
  { email: 'inspirenovaenterprises@gmail.com', teamId: 903827, mode: 'fpl-horizon-r-m', label: 'FPL Horizon (Risky Mode)', group: 'Horizon Flagship' },

  { email: 'loanfinancingllc@gmail.com', teamId: 11400035, mode: 'autonomous-ai-s-m', label: 'Autonomous AI (Safe Mode · GW15)', group: 'Autonomous AI' },
];

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Accept-Language': 'en-GB,en-US;q=0.9,en;q=0.8',
  'Referer': 'https://fantasy.premierleague.com/',
  'Origin': 'https://fantasy.premierleague.com'
};

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function fetchAccountWithRetry(teamId: number, retries = 2): Promise<any> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const res = await axios.get(`https://fantasy.premierleague.com/api/entry/${teamId}/`, {
        headers: BROWSER_HEADERS,
        timeout: 8000
      });
      return res.data;
    } catch (err: any) {
      if (attempt === retries) throw err;
      await sleep(500 * (attempt + 1));
    }
  }
}

async function main() {
  const outPath = path.resolve(process.cwd(), 'data/fpl_tracker_snapshot.json');
  let existingById: Record<string, any> = {};
  if (fs.existsSync(outPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      for (const acc of prev.trackedAccounts || []) {
        if (acc?.teamId && acc.status !== 'error') {
          existingById[String(acc.teamId)] = acc;
        }
      }
    } catch {}
  }

  const now = Date.now();
  const results: any[] = [];
  const batchSize = 4;

  for (let i = 0; i < TRACKED_ACCOUNTS.length; i += batchSize) {
    const batch = TRACKED_ACCOUNTS.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map(async (acc) => {
        try {
          const data = await fetchAccountWithRetry(acc.teamId, 2);
          return {
            ...acc,
            teamName: data.name || 'Unknown Squad',
            managerName: `${data.player_first_name || ''} ${data.player_last_name || ''}`.trim(),
            overallPoints: data.summary_overall_points ?? 0,
            overallRank: data.summary_overall_rank ?? null,
            gwPoints: data.summary_event_points ?? 0,
            gwRank: data.summary_event_rank ?? null,
            lastGw: data.current_event ?? null,
            updatedAt: now,
            status: 'active'
          };
        } catch (err: any) {
          const prev = existingById[String(acc.teamId)];
          if (prev) return prev;
          return {
            ...acc,
            teamName: 'Unavailable',
            managerName: 'Unknown',
            overallPoints: 0,
            overallRank: null,
            gwPoints: 0,
            gwRank: null,
            lastGw: null,
            status: 'error',
            error: err?.response?.status ? `HTTP ${err.response.status}` : err.message
          };
        }
      })
    );
    results.push(...batchResults);
    if (i + batchSize < TRACKED_ACCOUNTS.length) {
      await sleep(250);
    }
  }

  const okCount = results.filter(r => r.status === 'active').length;
  if (okCount === 0 && Object.keys(existingById).length > 0) {
    console.warn('[TrackerSnapshot] All 14 fetches failed — preserving existing snapshot.');
    return;
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ timestamp: now, trackedAccounts: results }, null, 2), 'utf8');
  console.log(`[TrackerSnapshot] Saved ${okCount}/${TRACKED_ACCOUNTS.length} active benchmark accounts to ${outPath}`);
}

main().catch(err => {
  console.error('[TrackerSnapshot] Fatal error:', err.message);
  process.exit(1);
});
