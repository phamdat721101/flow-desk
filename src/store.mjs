// In-memory state with append-only JSONL persistence (state/ is gitignored). Rows keep their source timestamps.
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const DAY = 86_400_000;

export function createStore({ dir = null, now = Date.now } = {}) {
  const trades = new Map();     // id -> TradeObs (24 h)
  const byTx = new Map();       // txHash -> Set(trade id)
  const flows = new Map();      // id -> FlowRecord
  const marks = new Map();      // mint -> [{usd, at, source}] newest last (24 h, ≤ 300 per mint)
  const pools = new Map();      // network -> PoolRef[]
  const netStatus = new Map();  // network -> {lastPollAt, lastOkAt, lastError, watched}
  const probes = { kamino: null };
  const logs = [];
  if (dir) mkdirSync(dir, { recursive: true });
  const persist = (file, row) => { if (dir) appendFileSync(join(dir, file), JSON.stringify(row) + '\n'); };

  function addMark(mint, usd, at, source) {
    if (!mint || !Number.isFinite(usd) || usd <= 0) return;
    const arr = marks.get(mint) ?? []; arr.push({ usd, at, source });
    if (arr.length > 300) arr.splice(0, arr.length - 300);
    marks.set(mint, arr);
  }
  /** Nearest mark to time t (ms) within maxGapMs; null when none. */
  function markAt(mint, t, maxGapMs = 15 * 60_000) {
    let best = null;
    for (const m of marks.get(mint) ?? []) { const d = Math.abs(m.at - t); if (d <= maxGapMs && (!best || d < Math.abs(best.at - t))) best = m; }
    return best;
  }
  function addTrades(rows) {
    const fresh = [];
    for (const t of rows) {
      if (trades.has(t.id)) continue;
      trades.set(t.id, t); fresh.push(t);
      const s = byTx.get(t.txHash) ?? new Set(); s.add(t.id); byTx.set(t.txHash, s);
      const at = Date.parse(t.blockTime);
      addMark(t.fromMint, t.priceFromUsd, at, `coingecko trade ${t.pool.slice(0, 6)}`);
      addMark(t.toMint, t.priceToUsd, at, `coingecko trade ${t.pool.slice(0, 6)}`);
    }
    return fresh;
  }
  function addFlow(f) { if (!flows.has(f.id)) { flows.set(f.id, f); persist('flows.jsonl', f); } }
  function prune() {
    const cut = now() - DAY;
    for (const [id, t] of trades) if (Date.parse(t.blockTime) < cut) { trades.delete(id); byTx.get(t.txHash)?.delete(id); if (!byTx.get(t.txHash)?.size) byTx.delete(t.txHash); }
    for (const [id, f] of flows) if (f.blockTime && Date.parse(f.blockTime) < cut) flows.delete(id);
  }
  function load() {
    if (!dir || !existsSync(join(dir, 'flows.jsonl'))) return 0;
    let n = 0; const cut = now() - DAY;
    for (const line of readFileSync(join(dir, 'flows.jsonl'), 'utf8').split('\n')) {
      if (!line) continue;
      try { const f = JSON.parse(line); if (!f.blockTime || Date.parse(f.blockTime) >= cut) { flows.set(f.id, f); n++; } } catch { /* torn line */ }
    }
    return n;
  }
  function log(msg) { logs.push({ at: now(), msg }); if (logs.length > 200) logs.shift(); }
  return {
    trades, byTx, flows, marks, pools, netStatus, probes, logs,
    tradeStats: null, // network -> 24 h trade stats, set from a trimmed snapshot (null: compute from trades)
    addMark, markAt, addTrades, addFlow, prune, load, log,
    tradesOfTx: tx => [...(byTx.get(tx) ?? [])].map(id => trades.get(id)).filter(Boolean),
  };
}

/** Sum over priced values only; never turns null into 0. */
export function sumPriced(values) {
  let value = 0, nPriced = 0;
  for (const v of values) if (v !== null && v !== undefined && Number.isFinite(v)) { value += v; nPriced++; }
  return { value: nPriced ? value : null, nPriced, nTotal: values.length };
}
/**
 * 24 h trade stats for one network: count, priced volume, unique traders and the Shield wash signal
 * (sampled volume against the reserve of the pools it traded in; > 50× in a day).
 */
export function networkTradeStats(trades, reserves = new Map()) {
  const vol = sumPriced(trades.map(t => t.volumeUsd));
  const res = sumPriced([...new Set(trades.map(t => t.pool))].map(p => reserves.get(p) ?? null));
  const turnover = res.value && vol.value !== null && res.nPriced === res.nTotal ? vol.value / res.value : null;
  return { trades: trades.length, tradeVolumeUsd: vol, traders: new Set(trades.map(t => t.trader)).size,
    sampledTurnover: turnover, washSignal: turnover !== null && turnover > 50 };
}
export function median(xs) {
  const a = xs.filter(Number.isFinite).sort((x, y) => x - y);
  if (!a.length) return null;
  const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
