// HTTP server: dashboard + JSON API for humans and agents. Provider keys never leave this process.
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { loadEnv, config } from './env.mjs';
import { Bucket } from './budget.mjs';
import { createCoinGecko } from './sources/coingecko.mjs';
import { createSolanaRpc } from './sources/solanaRpc.mjs';
import { createJupiter } from './sources/jupiter.mjs';
import { createStore } from './store.mjs';
import { createIngest } from './ingest.mjs';
import { createRouteAdvisor } from './route.mjs';
import { createApp } from './app.mjs';
import { loadRegistry } from './classify/solanaTx.mjs';
import { makeRedactor } from './redact.mjs';
import { seedReplay } from './replay.mjs';

loadEnv();
const cfg = config();
const watch = JSON.parse(readFileSync(new URL('../config/watch.json', import.meta.url)));
const reg = loadRegistry();
const redact = makeRedactor([cfg.coingeckoKey]);
const store = createStore({ dir: cfg.mode === 'live' ? new URL('../state/', import.meta.url).pathname : null });
const log = msg => { const m = redact(msg); store.log(m); console.log(m); };
const bucket = new Bucket({ perMin: cfg.cgPerMin });
const cg = createCoinGecko({ key: cfg.coingeckoKey, bucket, log });
const rpc = createSolanaRpc({ url: cfg.solanaRpc, maxPerSec: 1, cacheFile: cfg.mode === 'live' ? new URL('../state/tx-cache.jsonl', import.meta.url).pathname : null, log });
const jup = createJupiter({ log });
const ingest = createIngest({ cg, rpc, store, reg, watch, bucket, log });
// Route Advisor gets its own CoinGecko budget (4 calls/min) so a user's question never waits behind the poller.
const routeBucket = new Bucket({ perMin: 4, burst: 4 });
const cgRoute = createCoinGecko({ key: cfg.coingeckoKey, bucket: routeBucket, log });
const advisor = createRouteAdvisor({ cg: cgRoute, rpc, jup, store, watch });
const startedAt = Date.now();

let mode = cfg.mode;
if (mode === 'live' && !cfg.coingeckoKey) { log('[server] MODE=live but COINGECKO_API_KEY is empty: falling back to replay'); mode = 'replay'; }
if (mode === 'replay') seedReplay({ store, reg, watch });
else { log(`[server] live mode, CoinGecko budget ${cfg.cgPerMin}/min`); log(`[server] restored ${store.load()} flows from state/`); ingest.redecode(); ingest.start(); }

function health() {
  const ing = ingest.snapshot();
  return { uptimeSec: Math.round((Date.now() - startedAt) / 1000), coingecko: { ...cg.stats, budget: bucket.snapshot(), routeBudget: { ...cgRoute.stats, ...routeBucket.snapshot() }, credits: ing.credits ? { remaining: ing.credits.remaining, monthly: ing.credits.monthly, at: ing.credits.at, error: ing.credits.error ?? null } : null },
    solanaRpc: { ...rpc.stats, url: cfg.solanaRpc.replace(/\?.*/, '') }, jupiter: jup.stats, decode: { queue: ing.queue, decoded: ing.decoded, gaps: ing.gaps, lastGap: ing.lastGap }, logs: store.logs.slice(-60) };
}

const handle = createApp({ store, watch, advisor, redact, log, getMode: () => mode, health,
  getNotice: () => (mode === 'replay' ? 'Set COINGECKO_API_KEY and MODE=live to stream live data.' : null) });
const server = createServer(handle);
server.listen(cfg.port, process.env.HOST || '127.0.0.1', () => log(`[server] http://${process.env.HOST || '127.0.0.1'}:${cfg.port} (${mode})`));
