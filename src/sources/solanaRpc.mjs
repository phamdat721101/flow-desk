// Solana JSON-RPC client: serial queue at <= maxPerSec (public RPC allows ~10 calls per method per 10 s),
// confirmed tx reads that accept legacy, v0 and v1 transactions, on-disk cache by signature.
import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function createSolanaRpc({ url, maxPerSec = 1, fetcher = fetch, timeoutMs = 10_000, cacheFile = null, now = Date.now, log = () => {} }) {
  const stats = { ok: 0, errors: 0, rateLimited: 0, cacheHits: 0, lastError: null, queued: 0 };
  const cache = new Map();
  if (cacheFile && existsSync(cacheFile)) {
    for (const line of readFileSync(cacheFile, 'utf8').split('\n')) {
      if (!line) continue;
      try { const r = JSON.parse(line); cache.set(r.sig, r.tx); } catch { /* skip torn line */ }
    }
  }
  let last = 0; const gap = 1000 / maxPerSec;
  let backoffUntil = 0;
  // Two lanes: interactive calls (Route Advisor) go before the background decode queue.
  const lanes = { high: [], low: [] }; let running = false;
  async function pump() {
    if (running) return; running = true;
    while (lanes.high.length || lanes.low.length) {
      const job = lanes.high.shift() ?? lanes.low.shift();
      const wait = Math.max(last + gap, backoffUntil) - now();
      if (wait > 0) await new Promise(r => setTimeout(r, wait));
      last = now();
      try { job.resolve(await job.fn()); } catch (e) { job.reject(e); } finally { stats.queued--; }
    }
    running = false;
  }
  const schedule = (fn, priority = 'low') => new Promise((resolve, reject) => {
    stats.queued++; lanes[priority].push({ fn, resolve, reject }); pump();
  });
  /** Interactive calls retry once after a rate-limit backoff; background calls do not (the queue moves on). */
  const withRetry = async (fn, priority) => {
    try { return await fn(); } catch (e) { if (priority !== 'high' || !['RATE_LIMIT', 'RPC_-32005'].includes(e.code)) throw e; return fn(); }
  };
  async function call(method, params, priority = 'low') {
    return schedule(async () => {
      try {
        const res = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(timeoutMs) });
        if (res.status === 429 || res.status === 503) {
          stats.rateLimited++; backoffUntil = now() + 10_000;
          throw Object.assign(new Error(`${method}: HTTP 429 (backing off 10 s)`), { code: 'RATE_LIMIT' });
        }
        const body = await res.json();
        if (body.error?.code === -32005) { stats.rateLimited++; backoffUntil = now() + 10_000; }
        if (body.error) throw Object.assign(new Error(`${method}: ${body.error.message}`), { code: `RPC_${body.error.code}` });
        stats.ok++;
        return body.result;
      } catch (e) {
        stats.errors++; stats.lastError = { at: now(), method, message: e.message };
        log(`[solana-rpc] ${e.message}`);
        throw e;
      }
    }, priority);
  }
  return {
    stats,
    call,
    /** null = not found yet (never cached, so it can be retried). v1 transactions need maxSupportedTransactionVersion 1. */
    async getTransaction(sig) {
      if (cache.has(sig)) { stats.cacheHits++; return cache.get(sig); }
      const tx = await call('getTransaction', [sig, { encoding: 'jsonParsed', commitment: 'confirmed', maxSupportedTransactionVersion: 1 }]);
      if (tx) {
        cache.set(sig, tx);
        if (cacheFile) { mkdirSync(dirname(cacheFile), { recursive: true }); appendFileSync(cacheFile, JSON.stringify({ sig, tx }) + '\n'); }
      }
      return tx;
    },
    cached: sig => cache.get(sig) ?? null,
    getMultipleAccounts: (keys, o = {}) => withRetry(() => call('getMultipleAccounts', [keys, { encoding: 'jsonParsed', commitment: 'finalized' }], o.priority), o.priority),
    getTokenLargestAccounts: (mint, o = {}) => withRetry(() => call('getTokenLargestAccounts', [mint, { commitment: 'finalized' }], o.priority), o.priority),
    getSignaturesForAddress: (addr, limit = 10) => call('getSignaturesForAddress', [addr, { limit, commitment: 'finalized' }]),
  };
}
