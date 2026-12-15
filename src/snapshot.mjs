// Live-state hand-off for Vercel: the ingest daemon publishes a bounded snapshot of the store to Redis,
// and the API function hydrates a read-only store from it. Upstash REST over fetch, gzip via node:zlib: no dependency.
import { gzipSync, gunzipSync } from 'node:zlib';
import { networkTradeStats } from './store.mjs';

export const SNAPSHOT_KEY = 'flowdesk:snapshot:v1';
/** Small side key: the daemon's last publish outcome, written even when the snapshot SET fails. */
export const STATUS_KEY = 'flowdesk:publish:v1';
/**
 * Publish cadence × size is a monthly bandwidth bill, not only a per-request limit: 8 MiB every 15 s is ~46 GB a day
 * and got the database blocked (HTTP 403 "plan limits"). 512 KiB every 60 s is at most ~23 GB a month of writes,
 * and the same again for one function instance reading every publish.
 */
export const PUBLISH_MS = 60_000;
export const MAX_SNAPSHOT_BYTES = 512 * 1024;
const LOG_TAIL = 60, DAY = 86_400_000;

export function redisFromEnv(env = process.env, fetcher = fetch) {
  const url = env.KV_REST_API_URL || env.UPSTASH_REDIS_REST_URL, token = env.KV_REST_API_TOKEN || env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const base = new URL(url);
  if (base.protocol !== 'https:') throw new Error('Redis REST URL must be https');
  const cmd = async (args, timeoutMs = 8000) => {
    const r = await fetcher(base, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(args), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    const body = await r.json().catch(() => ({}));
    if (!r.ok || body.error) throw new Error(`redis ${args[0]} failed: HTTP ${r.status}${body.error ? ' ' + String(body.error).slice(0, 120) : ''}`);
    return body.result;
  };
  return { get: key => cmd(['GET', key]), set: (key, value) => cmd(['SET', key, value], 15_000) };
}

/**
 * Plain JSON of everything the API reads. Strings only, no provider keys (the caller passes redact).
 * tradeWindowMs keeps only recent raw trades and ships the full 24 h per-network stats instead; maxBytes then drops
 * the oldest flows until the encoded snapshot fits, and says how many in `trimmed`.
 */
export function serialize(store, { health = {}, publishedAt = Date.now(), redact = s => s, tradeWindowMs = null, maxBytes = Infinity } = {}) {
  let trades = [...store.trades.values()], tradeStats = null;
  if (tradeWindowMs !== null) {
    const nets = new Set([...trades.map(t => t.network), ...store.pools.keys()]);
    tradeStats = Object.fromEntries([...nets].map(n => [n, networkTradeStats(
      trades.filter(t => t.network === n && Date.parse(t.blockTime) >= publishedAt - DAY),
      new Map((store.pools.get(n) ?? []).map(p => [p.pool, p.reserveUsd])))]));
    trades = trades.filter(t => Date.parse(t.blockTime) >= publishedAt - tradeWindowMs);
  }
  let flows = [...store.flows.values()];
  const encode = trimmed => gzipSync(Buffer.from(redact(JSON.stringify({
    v: 1, publishedAt, trades, flows, tradeStats, trimmed,
    marks: [...store.marks.entries()], pools: [...store.pools.entries()],
    netStatus: [...store.netStatus.entries()].map(([k, s]) => [k, { ...s, lastError: s.lastError ? { message: String(s.lastError.message ?? s.lastError) } : null }]),
    probes: store.probes, logs: store.logs.slice(-LOG_TAIL), health,
  })))).toString('base64');
  const total = flows.length;
  let enc = encode(null);
  if (enc.length > maxBytes) flows.sort((a, b) => (b.blockTime ?? '').localeCompare(a.blockTime ?? ''));
  while (enc.length > maxBytes && flows.length) {
    flows = flows.slice(0, Math.floor(flows.length * 0.8));
    enc = encode({ flows: total - flows.length, reason: `snapshot over ${maxBytes} bytes: oldest flows dropped` });
  }
  if (enc.length > maxBytes) throw new Error(`snapshot is ${enc.length} bytes even without flows (limit ${maxBytes})`);
  return enc;
}

export function decode(encoded) {
  const snap = JSON.parse(gunzipSync(Buffer.from(encoded, 'base64')).toString('utf8'));
  if (snap?.v !== 1) throw new Error('unknown snapshot version');
  return snap;
}

/** Replace the store's contents with the snapshot's (maps are cleared, then refilled; object identity is kept). */
export function hydrate(store, snap, { includeTrades = true } = {}) {
  for (const m of [store.trades, store.byTx, store.flows, store.marks, store.pools, store.netStatus]) m.clear();
  if (includeTrades) for (const t of snap.trades ?? []) {
    store.trades.set(t.id, t);
    const s = store.byTx.get(t.txHash) ?? new Set(); s.add(t.id); store.byTx.set(t.txHash, s);
  }
  for (const f of snap.flows ?? []) store.flows.set(f.id, f);
  for (const [k, v] of snap.marks ?? []) store.marks.set(k, v);
  for (const [k, v] of snap.pools ?? []) store.pools.set(k, v);
  for (const [k, v] of snap.netStatus ?? []) store.netStatus.set(k, v);
  store.probes.kamino = snap.probes?.kamino ?? null;
  store.tradeStats = snap.tradeStats ?? null;
  store.logs.splice(0, store.logs.length, ...(snap.logs ?? []));
  return store;
}
