import { getFirestore } from "../lib/firestore.js";
import { tryVerifyAuth } from "./_lib/auth.js";
import type { Request, Response } from "express";

function mergeSnapshotHistory(
  existing: Record<string, any> | null | undefined,
  incoming: Record<string, any>,
  targetGwId?: string | number
): Record<string, any> {
  const merged: Record<string, any> = {};

  // 1. Preserve every existing GW in Firestore so a stale client never drops GWs
  if (existing && typeof existing === 'object') {
    for (const [gw, gwObj] of Object.entries(existing)) {
      if (gwObj && typeof gwObj === 'object') {
        merged[gw] = { ...gwObj };
      }
    }
  }

  // 2. Merge only the targeted GW (when provided) or all incoming GWs non-destructively
  const gwsToMerge = targetGwId !== undefined && targetGwId !== null && String(targetGwId).trim() !== ''
    ? [String(targetGwId)]
    : Object.keys(incoming);

  for (const gw of gwsToMerge) {
    const incomingGw = incoming[gw];
    if (!incomingGw || typeof incomingGw !== 'object') continue;

    const existingGw = (merged[gw] && typeof merged[gw] === 'object') ? { ...merged[gw] } : {};
    for (const [k, inVal] of Object.entries(incomingGw)) {
      if (!inVal || typeof inVal !== 'object') continue;
      const exVal = existingGw[k];
      if (!exVal || typeof exVal !== 'object') {
        existingGw[k] = inVal;
        continue;
      }

      const exPlayersLen = Array.isArray(exVal.players) ? exVal.players.length : 0;
      const inPlayersLen = Array.isArray(inVal.players) ? inVal.players.length : 0;

      // Never overwrite a populated snapshot with an empty stub
      if (exPlayersLen > 0 && inPlayersLen === 0) continue;

      // Always upgrade an empty stub with a populated snapshot
      if (exPlayersLen === 0 && inPlayersLen > 0) {
        existingGw[k] = inVal;
        continue;
      }

      // Only replace if incoming snapshot is at least as fresh as existing
      const exTs = typeof exVal.timestamp === 'number' ? exVal.timestamp : 0;
      const inTs = typeof inVal.timestamp === 'number' ? inVal.timestamp : 0;
      if (inTs >= exTs) {
        existingGw[k] = inVal;
      }
    }
    merged[gw] = existingGw;
  }

  return merged;
}

export default async function handler(req: Request, res: Response) {
  const origin = req.headers.origin || '';
  const allowedOrigin = origin.includes('localhost') || origin.includes('vercel.app') ? origin : (process.env.APP_URL || '*');
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Cache-Control', 'no-store, max-age=0');

  if (req.method === 'OPTIONS') return res.status(200).end();

  let rawUserId = (req.query.userId as string) || (req.body?.userId as string) || '';
  let userId = rawUserId;
  
  // Try safe auth verification without side-effecting res
  if (!rawUserId.startsWith('team_')) {
    const uid = await tryVerifyAuth(req);
    if (uid) userId = uid;
  }

  const isLocal = origin.includes('localhost') || !process.env.VERCEL;
  if (!userId) {
    if (isLocal) {
      userId = 'team_532002';
    } else {
      return res.status(400).json({ error: "Missing userId" });
    }
  }

  const db = getFirestore();

  try {
    if (req.method === 'GET') {
      const doc = await db.collection('user_snapshots').doc(userId).get();
      let history = (doc.exists && doc.data()?.history && typeof doc.data()?.history === 'object') ? doc.data()?.history : null;

      // If user doc has no history, check fallbacks:
      if (!history || Object.keys(history).length === 0) {
        // 1. Check if user has a profile with a linked fplTeamId
        try {
          const profileDoc = await db.collection('user_profiles').doc(userId).get();
          const profileTeamId = profileDoc.data()?.fplTeamId;
          if (profileTeamId) {
            const teamDoc = await db.collection('user_snapshots').doc(`team_${profileTeamId}`).get();
            if (teamDoc.exists && teamDoc.data()?.history && Object.keys(teamDoc.data()?.history).length > 0) {
              return res.json({ history: teamDoc.data()?.history });
            }
          }
        } catch (e) {
          // ignore
        }

        // 2. Local development fallback: load master team_532002 snapshots
        const isLocal = origin.includes('localhost') || !process.env.VERCEL;
        if (isLocal) {
          try {
            const masterDoc = await db.collection('user_snapshots').doc('team_532002').get();
            if (masterDoc.exists && masterDoc.data()?.history && Object.keys(masterDoc.data()?.history).length > 0) {
              return res.json({ history: masterDoc.data()?.history });
            }
          } catch (e) {
            // ignore
          }
        }

        return res.json({ history: {} });
      }

      return res.json({ history });
    }

    if (req.method === 'POST') {
      const { history, season, gwId } = req.body;
      if (!history || typeof history !== 'object') {
        return res.status(400).json({ error: "Invalid history payload" });
      }

      const docRef = db.collection('user_snapshots').doc(userId);
      const existingDoc = await docRef.get();
      const existingHistory = (existingDoc.exists && existingDoc.data()?.history && typeof existingDoc.data()?.history === 'object')
        ? existingDoc.data()?.history
        : {};

      const mergedHistory = mergeSnapshotHistory(existingHistory, history, gwId);

      await docRef.set({
        history: mergedHistory,
        season: season || '2026/27',
        updatedAt: new Date()
      });

      return res.json({ success: true, history: mergedHistory });
    }

    return res.status(405).json({ error: "Method not allowed" });
  } catch (error: any) {
    console.error("Snapshots API Error:", error);
    // In case Firestore is not initialized in dev, fail gracefully with 200 and empty object
    return res.json({ history: {}, warning: error.message });
  }
}
