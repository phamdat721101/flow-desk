// Vercel function: dashboard + /api/v1/* for humans and agents. Reads the live snapshot the ingest daemon publishes
// to Redis; with no snapshot (or no Redis) it serves the recorded replay, labelled mode:"replay".
import { readFileSync } from 'node:fs';
import { config } from '../src/env.mjs';
import { Bucket } from '../src/budget.mjs';
import { createCoinGecko } from '../src/sources/coingecko.mjs';
import { createSolanaRpc } from '../src/sources/solanaRpc.mjs';
import { createJupiter } from '../src/sources/jupiter.mjs';
import { createStore } from '../src/store.mjs';
import { createRouteAdvisor } from '../src/route.mjs';
import { loadRegistry } from '../src/classify/solanaTx.mjs';
import { makeRedactor } from '../src/redact.mjs';
import { seedReplay } from '../src/replay.mjs';
import { createApp } from '../src/app.mjs';
import { redisFromEnv, decode, hydrate, SNAPSHOT_KEY, STATUS_KEY } from '../src/snapshot.mjs';

const REFRESH_MS = 5_000;
/** The daemon publishes every 15 s; a snapshot older than four rounds means publishing has stopped. */
const STALE_AFTER_SEC = 60;
const cfg = config();
const watch = JSON.parse(readFileSync(new URL('../config/watch.json', import.meta.url)));
const reg = loadRegistry();
const redact = makeRedactor([cfg.coingeckoKey, process.env.KV_REST_API_TOKEN, process.env.UPSTASH_REDIS_REST_TOKEN]);
const store = createStore({ dir: null });
const log = msg => { const m = redact(msg); store.log(m); console.log(m); };
const redis = redisFromEnv();
// Route Advisor: its own small CoinGecko budget per function instance, as in the local server.
const routeBucket = new Bucket({ perMin: 4, burst: 4 });
const cgRoute = createCoinGecko({ key: cfg.coingeckoKey, bucket: routeBucket, log });
const rpc = createSolanaRpc({ url: cfg.solanaRpc, maxPerSec: 1, log });
const jup = createJupiter({ log });
const advisor = createRouteAdvisor({ cg: cgRoute, rpc, jup, store, watch });

let mode = 'replay', snap = null, publish = null, checkedAt = 0, lastError = null, refreshing = null;
async function refresh() {
  if (Date.now() - checkedAt < REFRESH_MS) return;
  refreshing ??= (async () => {
    try {
      const [enc, status] = redis ? await Promise.all([redis.get(SNAPSHOT_KEY), redis.get(STATUS_KEY).catch(() => null)]) : [null, null];
      try { publish = status ? JSON.parse(status) : null; } catch { publish = null; }
      if (enc) { snap = decode(enc); hydrate(store, snap); mode = 'live'; lastError = null; }
      else if (mode !== 'replay' || !store.flows.size) { hydrate(store, {}); seedReplay({ store, reg, watch }); mode = 'replay'; lastError = redis ? 'no live snapshot published yet' : 'Redis is not configured'; }
    } catch (e) { lastError = redact(e.message); if (!store.flows.size) { hydrate(store, {}); seedReplay({ store, reg, watch }); mode = 'replay'; } }
    finally { checkedAt = Date.now(); refreshing = null; }
  })();
  await refreshing;
}
const health = () => {
  const ageSec = snap ? Math.round((Date.now() - snap.publishedAt) / 1000) : null;
  return {
  snapshot: { mode, publishedAt: snap ? new Date(snap.publishedAt).toISOString() : null, ageSec, stale: mode === 'live' && ageSec > STALE_AFTER_SEC,
    lastError: lastError ?? (publish && !publish.ok ? `daemon publish failing (${publish.failures}×): ${publish.error}` : null), publish, trimmed: snap?.trimmed ?? null },
  daemon: snap?.health ?? null, routeAdvisor: { coingecko: { ...cgRoute.stats, ...routeBucket.snapshot() }, jupiter: jup.stats }, logs: store.logs.slice(-60),
  };
};
const handle = createApp({ store, watch, advisor, redact, log, getMode: () => mode, health });

export default async function handler(req, res) {
  await refresh();
  return handle(req, res);
}
