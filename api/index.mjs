// Vercel function: dashboard + /api/v1/* for humans and agents. Reads the live snapshot the ingest daemon publishes
// to Redis; with no fresh snapshot it polls CoinGecko itself, and only when that fails too does it serve the
// recorded replay, labelled mode:"replay".
import { readFileSync } from 'node:fs';
import { config } from '../src/env.mjs';
import { Bucket } from '../src/budget.mjs';
import { createCoinGecko } from '../src/sources/coingecko.mjs';
import { createSolanaRpc } from '../src/sources/solanaRpc.mjs';
import { createJupiter } from '../src/sources/jupiter.mjs';
import { createStore } from '../src/store.mjs';
import { createIngest } from '../src/ingest.mjs';
import { createRouteAdvisor } from '../src/route.mjs';
import { loadRegistry } from '../src/classify/solanaTx.mjs';
import { makeRedactor } from '../src/redact.mjs';
import { seedReplay } from '../src/replay.mjs';
import { createApp } from '../src/app.mjs';
import { redisFromEnv, serialize, decode, hydrate, SNAPSHOT_KEY, STATUS_KEY, PUBLISH_MS } from '../src/snapshot.mjs';

const REFRESH_MS = 5_000;
/** A snapshot older than four publish rounds means publishing has stopped. */
const STALE_AFTER_SEC = 4 * PUBLISH_MS / 1000;
/** Wait before asking a failed provider (Redis or CoinGecko) again. */
const RETRY_MS = 60_000;
/** A first direct round is ~16 CoinGecko calls: key, one discovery per network, one trades call per watched pool. */
const DIRECT_BURST = 20, DIRECT_WAIT_MS = 15_000, DIRECT_IDLE_MS = 90_000;
/** Background decoding per request. Wait + background must stay under maxDuration (60 s): a timeout kills the instance and its data. */
const BACKGROUND_MS = 25_000;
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

// Direct ingest: the daemon's own poller, run inside this function on request when Redis has no fresh snapshot.
const bucket = new Bucket({ perMin: cfg.cgPerMin, burst: DIRECT_BURST });
const cg = createCoinGecko({ key: cfg.coingeckoKey, bucket, log });
/** Keep work alive after the response (what @vercel/functions waitUntil does); elsewhere the process just runs on. */
const waitUntil = p => globalThis[Symbol.for('@vercel/request-context')]?.get?.()?.waitUntil?.(p);

let source = null; // what the store holds now: 'snapshot' | 'direct' | 'replay'
let snap = null, snapStamp = null, publish = null, redisRetryAt = 0, lastError = null;
let direct = null, directRetryAt = 0, checkedAt = 0, refreshing = null;
const mode = () => (source === 'replay' ? 'replay' : 'live');
const isFresh = s => s !== null && Date.now() - s.publishedAt <= STALE_AFTER_SEC * 1000;

/** Reads the small status key first and the snapshot only when it changed. True when a new snapshot arrived. */
async function readSnapshot() {
  if (!redis) { lastError = 'Redis is not configured'; return false; }
  if (Date.now() < redisRetryAt) return false;
  try {
    const raw = await redis.get(STATUS_KEY);
    try { publish = raw ? JSON.parse(raw) : null; } catch { publish = null; }
    if (snap && publish && (!publish.ok || publish.at === snapStamp)) return false;
    const enc = await redis.get(SNAPSHOT_KEY);
    if (!enc) { lastError = 'no live snapshot published yet'; return false; }
    snap = decode(enc); snapStamp = publish?.at ?? null; lastError = null;
    return true;
  } catch (e) { lastError = redact(e.message); redisRetryAt = Date.now() + RETRY_MS; return false; }
}

/** One poll round into a separate store, so recorded rows never mix with live ones. True when it holds live data. */
async function pollDirect() {
  if (!cfg.coingeckoKey || Date.now() < directRetryAt) return false;
  if (!direct) {
    const live = createStore({ dir: null });
    if (snap) { hydrate(live, snap); live.tradeStats = null; live.prune(); }
    direct = { store: live, ingest: createIngest({ cg, rpc, store: live, reg, watch, bucket, log }), startedAt: Date.now(), doneAt: 0, running: null };
  }
  const d = direct;
  d.running ??= d.ingest.tick().catch(e => log(`[direct] ${e.message}`)).finally(() => { d.running = null; d.doneAt = Date.now(); });
  waitUntil(Promise.race([d.running.then(() => d.ingest.pump()), new Promise(r => setTimeout(r, BACKGROUND_MS))]));
  // A cold or long-idle instance waits for data; a warm one answers now and shows this round on the next request.
  if (Date.now() - d.doneAt > DIRECT_IDLE_MS) await Promise.race([d.running, new Promise(r => setTimeout(r, DIRECT_WAIT_MS))]);
  if ([...d.store.netStatus.values()].some(s => s.lastOkAt >= d.startedAt)) return true;
  if (!d.running) { direct = null; directRetryAt = Date.now() + RETRY_MS; }
  return false;
}

async function refresh() {
  if (Date.now() - checkedAt < REFRESH_MS) return;
  refreshing ??= (async () => {
    try {
      const arrived = await readSnapshot();
      if (isFresh(snap)) { if (arrived || source !== 'snapshot') hydrate(store, snap); source = 'snapshot'; direct = null; }
      else if (await pollDirect()) { hydrate(store, decode(serialize(direct.store))); source = 'direct'; }
      else if (snap) { if (arrived || source !== 'snapshot') hydrate(store, snap); source = 'snapshot'; }
      else if (source !== 'replay') { hydrate(store, {}); seedReplay({ store, reg, watch }); source = 'replay'; }
    } finally { checkedAt = Date.now(); refreshing = null; }
  })();
  await refreshing;
}
const directHealth = () => {
  const ing = direct.ingest.snapshot();
  return { uptimeSec: Math.round((Date.now() - direct.startedAt) / 1000), coingecko: { ...cg.stats, budget: bucket.snapshot(), credits: ing.credits ?? null },
    solanaRpc: { ...rpc.stats, url: cfg.solanaRpc.replace(/\?.*/, '') }, decode: { queue: ing.queue, decoded: ing.decoded, gaps: ing.gaps, lastGap: ing.lastGap } };
};
const health = () => {
  const fromSnapshot = source === 'snapshot', ageSec = snap ? Math.round((Date.now() - snap.publishedAt) / 1000) : null;
  return {
  source,
  snapshot: { mode: mode(), publishedAt: snap ? new Date(snap.publishedAt).toISOString() : null, ageSec, stale: fromSnapshot && !isFresh(snap),
    lastError: lastError ?? (publish && !publish.ok ? `daemon publish failing (${publish.failures}×): ${publish.error}` : null), publish, trimmed: snap?.trimmed ?? null },
  daemon: source === 'direct' && direct ? directHealth() : fromSnapshot ? snap.health ?? null : null,
  routeAdvisor: { coingecko: { ...cgRoute.stats, ...routeBucket.snapshot() }, jupiter: jup.stats }, logs: store.logs.slice(-60),
  };
};
const notice = () => {
  if (source === 'direct' && direct) return `Live from CoinGecko and Solana RPC. The 24 h history store is unavailable, so totals cover only what was fetched since ${new Date(direct.startedAt).toISOString().slice(11, 16)} UTC${snap ? ' and the last saved snapshot' : ''}, and decoded flows fill in at about one per second.`;
  return source === 'replay' ? `The live feed is unavailable: ${cfg.coingeckoKey ? 'CoinGecko and the history store are both unreachable; retrying every minute' : 'no CoinGecko key is configured'}.` : null;
};
const handle = createApp({ store, watch, advisor, redact, log, getMode: mode, getNotice: notice, health });

export default async function handler(req, res) {
  await refresh();
  return handle(req, res);
}
