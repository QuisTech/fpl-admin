import "dotenv/config";
import express from "express";
import http from "http";
import net from "net";
import { createServer as createViteServer } from "vite";
import { FPLService } from "./api/index";

const app = express();

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const tester = net.createServer()
      .once("error", () => resolve(false))
      .once("listening", () => {
        tester.once("close", () => resolve(true)).close();
      })
      .listen(port, "0.0.0.0");
  });
}

function parsePortArg(): number | null {
  for (let i = 2; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === "--port" || arg === "-p") {
      const next = process.argv[i + 1];
      if (next && !isNaN(Number(next))) {
        return Number(next);
      }
    } else if (arg.startsWith("--port=")) {
      const val = arg.split("=")[1];
      if (val && !isNaN(Number(val))) {
        return Number(val);
      }
    }
  }
  if (process.env.PORT && !isNaN(Number(process.env.PORT))) {
    return Number(process.env.PORT);
  }
  return null;
}

async function resolvePort(): Promise<number> {
  const explicitPort = parsePortArg();
  if (explicitPort !== null) {
    const available = await isPortAvailable(explicitPort);
    if (!available) {
      console.warn(`[GRAND CRU] Warning: Specified port ${explicitPort} is already in use.`);
    }
    return explicitPort;
  }

  let candidate = 3000;
  while (!(await isPortAvailable(candidate))) {
    console.log(`[GRAND CRU] Port ${candidate} is already in use, trying ${candidate + 1}...`);
    candidate++;
  }
  return candidate;
}

async function startServer() {
  const port = await resolvePort();
  const server = http.createServer(app);

  const vite = await createViteServer({
    server: {
      middlewareMode: true,
      hmr: process.env.DISABLE_HMR === 'true' ? false : { server },
      watch: {
        ignored: ['**/data/**', '**/data/snapshots/**', '**/*.md', '**/dist/**', '**/.git/**']
      }
    },
    appType: "spa",
  });

  // Request Logging
  app.use((req, res, next) => {
    console.log(`[REQUEST] ${req.method} ${req.url}`);
    next();
  });

  // Body parser for POST requests (support full multi-gameweek snapshot history)
  app.use(express.json({ limit: '50mb' }));
  app.use(express.urlencoded({ extended: true, limit: '50mb' }));

  // Local API Proxies to the Unified FPLService

  // Vercel serverless function proxy for local dev
  app.post("/api/create-checkout", async (req, res) => {
    try {
      const checkoutHandler = (await import("./api/create-checkout")).default;
      await checkoutHandler(req, res);
    } catch (error: any) {
      console.error("Local Dev Checkout Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.all("/api/user-profile", async (req, res) => {
    try {
      const handler = (await import("./api/user-profile")).default;
      await handler(req, res);
    } catch (error: any) {
      console.error("Local Dev Profile Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.all("/api/admin*", async (req, res) => {
    try {
      const adminHandler = (await import("./api/admin")).default;
      await adminHandler(req as any, res as any);
    } catch (error: any) {
      console.error("Local Dev Admin Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.all("/api/agent*", async (req, res) => {
    try {
      const handler = (await import("./api/index")).default;
      await handler(req as any, res as any);
    } catch (error: any) {
      console.error("Local Dev Agent Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.all("/api/snapshots*", async (req, res) => {
    try {
      const handler = (await import("./api/snapshots")).default;
      await handler(req as any, res as any);
    } catch (error: any) {
      console.error("Local Dev Snapshots Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.all("/api/decision-logs*", async (req, res) => {
    try {
      const handler = (await import("./api/decision-logs")).default;
      await handler(req as any, res as any);
    } catch (error: any) {
      console.error("Local Dev Decision Logs Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/user", async (req, res) => {
    try {
      const userId = req.query.userId as string;
      // For local dev, hardcode your tier
      const tier = userId === 'XpmBVLzU0ZOqmofB7RVXHN0HctI3' ? 'ai-agent' : 'free';
      res.json({ tier });
    } catch (error: any) {
      console.error("Local Dev User Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.all("/api/recommendations", async (req, res) => {
    try {
      const riskMode = ((req.query.riskMode || req.body?.riskMode) as string) || 'safe';
      const budget = (req.query.budget || req.body?.budget) ? parseInt((req.query.budget || req.body?.budget) as string) : 1000;
      const fuel = ((req.query.fuel || req.body?.fuel) as string) || 'fplform';
      const userId = ((req.query.userId || req.body?.userId) as string) || 'unknown';
      const tierParam = ((req.query.tier || req.body?.tier) as string) || 'ai-agent';
      const tier = tierParam === 'ai-agent' ? 'ai-agent' : 'free';
      const scenario = ((req.query.scenario === 'template' || req.body?.scenario === 'template') ? 'template' : 'quant') as 'quant' | 'template';

      const lockedStr = (req.query.locked as string) || req.body?.locked || '';
      const excludedStr = (req.query.excluded as string) || req.body?.excluded || '';
      const lockedIds = Array.isArray(req.body?.lockedIds)
        ? req.body.lockedIds
        : (lockedStr ? lockedStr.split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n)) : []);
      const excludedIds = Array.isArray(req.body?.excludedIds)
        ? req.body.excludedIds
        : (excludedStr ? excludedStr.split(',').map((s: string) => parseInt(s.trim())).filter((n: number) => !isNaN(n)) : []);
      const skipComparison = req.query.skipComparison === 'true' || req.body?.skipComparison === true;
      const targetGw = (req.query.gw || req.body?.gw) ? parseInt((req.query.gw || req.body?.gw) as string, 10) : undefined;

      console.log(`[Local Dev] Recommendations: riskMode=${riskMode}, budget=${budget}, fuel=${fuel}, scenario=${scenario}, locked=${lockedIds.length}, excluded=${excludedIds.length}, tier=${tier}`);

      const result = await FPLService.getRecommendations(
        riskMode,
        budget,
        tier,
        fuel,
        scenario,
        lockedIds,
        excludedIds,
        targetGw,
        skipComparison
      );
      res.json(result);
    } catch (error: any) {
      console.error("Local Dev Recommendations Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.all("/api/top-manager-insight", async (req, res) => {
    try {
      const rawGw = (req.query.gw || req.body?.gw) as string;
      const targetGw = rawGw ? parseInt(rawGw, 10) : undefined;
      let players: any[] = [];
      let currentGw = 5;
      try {
        const baseData = await FPLService.getBaseData();
        players = baseData.players || [];
        currentGw = baseData.nextEventId || 5;
      } catch (e: any) {
        console.warn("[TopManagerInsight] BaseData fetch warning:", e.message);
      }
      const effectiveGw = (targetGw && !isNaN(targetGw)) ? targetGw : currentGw;

      const { ManagerSnapshotService } = await import("./api/_lib/manager-snapshot-service");
      let topManagerInsight;
      try {
        topManagerInsight = await ManagerSnapshotService.getDynamicTopManagerInsight(players, effectiveGw);
      } catch (innerErr: any) {
        console.warn(`[TopManagerInsight] Fallback disk loading for GW${effectiveGw}:`, innerErr.message);
        topManagerInsight = await ManagerSnapshotService.getDynamicTopManagerInsight([], effectiveGw);
      }

      res.json({
        success: true,
        gameweek: effectiveGw,
        topManagerInsight
      });
    } catch (error: any) {
      console.error("Local Dev Top Manager Insight Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.all("/api/sync/:teamId", async (req, res) => {
    try {
      const { teamId } = req.params;
      const riskMode = ((req.query.riskMode || req.body?.riskMode) as string) || 'safe';
      const fuel = ((req.query.fuel || req.body?.fuel) as string) || 'fplform';
      const tier = ((req.query.tier || req.body?.tier) as string) || 'free';
      const targetGw = (req.query.gw || req.body?.gw) ? parseInt((req.query.gw || req.body?.gw) as string, 10) : undefined;
      const scenario = ((req.query.scenario === 'template' || req.body?.scenario === 'template') ? 'template' : 'quant') as 'quant' | 'template';

      console.log(`[Local Dev] Sync: teamId=${teamId}, riskMode=${riskMode}, fuel=${fuel}, scenario=${scenario}, tier=${tier}`);
      const result = await FPLService.syncTeam(teamId, riskMode, tier, fuel, targetGw, scenario);
      res.json(result);
    } catch (error: any) {
      console.error("Local Dev Sync Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/live/:eventId", async (req, res) => {
    try {
      const { eventId } = req.params;
      const axios = (await import('axios')).default;
      const [liveRes, fixturesRes] = await Promise.all([
        axios.get(`https://fantasy.premierleague.com/api/event/${eventId}/live/`, {
          headers: { "User-Agent": "Mozilla/5.0" }
        }),
        axios.get(`https://fantasy.premierleague.com/api/fixtures/?event=${eventId}`, {
          headers: { "User-Agent": "Mozilla/5.0" }
        }).catch(() => ({ data: [] }))
      ]);
      res.json({
        elements: liveRes.data.elements,
        fixtures: fixturesRes.data || []
      });
    } catch (error: any) {
      console.error("Local Dev Live Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.all("/api/career", async (req, res) => {
    try {
      const mode = ((req.query.mode || req.body?.mode) as string) || 'autonomous';
      const teamId = (req.query.teamId || req.body?.teamId) as string;
      const fuel = ((req.query.fuel || req.body?.fuel) as string) || 'fplform';
      const riskMode = ((req.query.riskMode || req.body?.riskMode) as string) || 'safe';
      const scenario = (((req.query.scenario || req.body?.scenario) as string) || 'template') as 'quant' | 'template';
      const forwardSource = (((req.query.forwardSource || req.body?.forwardSource) as string) || 'autonomous') as 'autonomous' | 'synced' | 'duel';
      const endGw = (req.query.endGw || req.body?.endGw) ? parseInt((req.query.endGw || req.body?.endGw) as string, 10) : undefined;

      const { CareerService } = await import("./api/_lib/career-service");
      if (mode === 'synced' && teamId) {
        const payload = await CareerService.getSyncedCareerReplay(teamId, fuel, riskMode, endGw, scenario);
        return res.json(payload);
      } else if (mode === 'forward') {
        const payload = await CareerService.getForwardCareerProjection(teamId, fuel, riskMode, 6, scenario, forwardSource);
        return res.json(payload);
      } else {
        const payload = await CareerService.getAutonomousCareer(fuel, riskMode, endGw, scenario);
        return res.json(payload);
      }
    } catch (error: any) {
      console.error("Local Dev Career Error:", error.message);
      res.status(500).json({ error: error.message });
    }
  });

  app.get("/api/ping", (req, res) => {
    res.json({ status: "ok", message: "Grand Cru Engine Online" });
  });

  // Serve data/ directory as static /data route (backtest results, CSV, etc.)
  app.use('/data', express.static('data'));

  app.use(vite.middlewares);

  server.listen(port, "0.0.0.0", () => {
    console.log(`[GRAND CRU] Development server running on http://localhost:${port}`);
  });
}

startServer();
