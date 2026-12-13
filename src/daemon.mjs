// Vercel daemon: the live ingest loop without an HTTP server. Publishes the store to Redis for api/index.mjs.
// Restores the last snapshot on start, so a rollout or restart keeps the 24 h window.
import { readFileSync } from 'node:fs';
import { config } from './env.mjs';
import { Bucket } from './budget.mjs';
import { createCoinGecko } from './sources/coingecko.mjs';
import { createSolanaRpc } from './sources/solanaRpc.mjs';
import { createStore } from './store.mjs';
import { createIngest } from './ingest.mjs';
import { loadRegistry } from './classify/solanaTx.mjs';
import { makeRedactor } from './redact.mjs';
import { redisFromEnv, serialize, decode, hydrate, SNAPSHOT_KEY } from './snapshot.mjs';

const PUBLISH_MS = 15_000;
const cfg = config();
const redact = makeRedactor([cfg.coingeckoKey, process.env.KV_REST_API_TOKEN, process.env.UPSTASH_REDIS_REST_TOKEN]);
const store = createStore({ dir: null });
const log = msg => { const m = redact(msg); store.log(m); console.log(m); };
if (!cfg.coingeckoKey) { log('[daemon] COINGECKO_API_KEY is not set: refusing to run (replay belongs to the API function)'); process.exit(1); }
const redis = redisFromEnv();
if (!redis) { log('[daemon] KV_REST_API_URL / KV_REST_API_TOKEN are not set: nowhere to publish'); process.exit(1); }

const watch = JSON.parse(readFileSync(new URL('../config/watch.json', import.meta.url)));
const bucket = new Bucket({ perMin: cfg.cgPerMin });
const cg = createCoinGecko({ key: cfg.coingeckoKey, bucket, log });
const rpc = createSolanaRpc({ url: cfg.solanaRpc, maxPerSec: 1, log });
const ingest = createIngest({ cg, rpc, store, reg: loadRegistry(), watch, bucket, log });
const startedAt = Date.now();

const health = () => {
  const ing = ingest.snapshot();
  return { uptimeSec: Math.round((Date.now() - startedAt) / 1000), coingecko: { ...cg.stats, budget: bucket.snapshot(), credits: ing.credits ?? null },
    solanaRpc: { ...rpc.stats, url: cfg.solanaRpc.replace(/\?.*/, '') }, decode: { queue: ing.queue, decoded: ing.decoded, gaps: ing.gaps, lastGap: ing.lastGap } };
};
let publishing = false;
async function publish() {
  if (publishing) return; publishing = true;
  try { const enc = serialize(store, { health: health(), redact }); await redis.set(SNAPSHOT_KEY, enc); log(`[daemon] published ${store.flows.size} flows, ${store.trades.size} trades (${Math.round(enc.length / 1024)} KiB)`); }
  catch (e) { log(`[daemon] publish failed: ${e.message}`); }
  finally { publishing = false; }
}

try {
  const prev = await redis.get(SNAPSHOT_KEY);
  if (prev) { const snap = decode(prev); hydrate(store, snap); store.prune(); log(`[daemon] restored ${store.flows.size} flows, ${store.trades.size} trades from snapshot ${new Date(snap.publishedAt).toISOString()}`); }
} catch (e) { log(`[daemon] restore skipped: ${e.message}`); }

log(`[daemon] live ingest, CoinGecko budget ${cfg.cgPerMin}/min, publish every ${PUBLISH_MS / 1000}s`);
ingest.start();
const timer = setInterval(publish, PUBLISH_MS);
process.once('SIGTERM', async () => {
  log('[daemon] SIGTERM: final publish');
  clearInterval(timer); ingest.stop();
  await publish();
  process.exit(0);
});
