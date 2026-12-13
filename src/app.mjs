// Request handler shared by the local server (src/server.mjs) and the Vercel function (api/index.mjs).
// It only reads the store; ingest runs elsewhere (in-process locally, in the Vercel daemon in production).
import { readFileSync } from 'node:fs';
import { ATTRIBUTION } from './sources/coingecko.mjs';
import { sumPriced } from './store.mjs';
import { walletProfiles } from './behaviour.mjs';

/**
 * @param {object} d store, watch, advisor, redact, log, startedAt,
 *   getMode() -> 'live'|'replay', health() -> provider/ingest stats for /api/v1/health.
 */
export function createApp({ store, watch, advisor, redact, log, getMode, health }) {
  // Replay windows anchor to the newest recorded trade, so recorded data does not age out of the 1 h / 24 h views.
  const clock = () => (getMode() === 'replay' ? Math.max(0, ...[...store.trades.values()].map(t => Date.parse(t.blockTime))) || Date.now() : Date.now());
  const reservesOf = net => new Map((store.pools.get(net) ?? []).map(p => [p.pool, p.reserveUsd]));
  const HTML = new URL('../public/index.html', import.meta.url);
  const send = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(redact(JSON.stringify(body))); };
  const wrap = (schema, data) => ({ schema, mode: getMode(), attribution: ATTRIBUTION, generatedAt: new Date().toISOString(), ...data });
  const inRange = (iso, from, to) => { const t = Date.parse(iso); return t >= from && t <= to; };

  /** Sampled trade volume against the reserve of the pools it traded in. > 50× in a day is the Shield wash-trading signal. */
  function washSignal(net, trades) {
    const reserve = new Map((store.pools.get(net) ?? []).map(p => [p.pool, p.reserveUsd]));
    const traded = [...new Set(trades.map(t => t.pool))].map(p => reserve.get(p) ?? null);
    const res = sumPriced(traded), vol = sumPriced(trades.map(t => t.volumeUsd));
    const turnover = res.value && vol.value !== null && res.nPriced === res.nTotal ? vol.value / res.value : null;
    return { sampledTurnover: turnover, washSignal: turnover !== null && turnover > 50 };
  }

  function overview() {
    const now = clock(), day = now - 86_400_000;
    const networks = Object.entries(watch.networks).map(([id, w]) => {
      const s = store.netStatus.get(id) ?? {};
      const trades = [...store.trades.values()].filter(t => t.network === id && Date.parse(t.blockTime) >= day);
      const age = s.lastOkAt ? (Date.now() - s.lastOkAt) / 1000 : null;
      return { id, label: w.label, decode: w.decode, explorer: w.explorer, watchedPools: (store.pools.get(id) ?? []).map(p => ({ pool: p.pool, name: p.name, dex: p.dex, reserveUsd: p.reserveUsd, volume24hUsd: p.volume24hUsd })),
        lastOkAgeSec: age, stale: getMode() === 'live' && (age === null || age > 2 * w.tradesEverySec), lastError: s.lastError?.message ?? null,
        trades: trades.length, tradeVolumeUsd: sumPriced(trades.map(t => t.volumeUsd)), traders: new Set(trades.map(t => t.trader)).size,
        ...washSignal(id, trades) };
    });
    const flows = [...store.flows.values()];
    const byKind = {}; for (const f of flows) { const k = byKind[f.kind] ??= { n: 0, nets: [] }; k.n++; k.nets.push(f.pnl.netUsd); }
    for (const k of Object.values(byKind)) { k.netUsd = sumPriced(k.nets); delete k.nets; }
    return { networks, flows: { total: flows.length, byKind }, failedProbe: store.probes.kamino, sampleNote: 'flows are a sample: transactions touching watched pools, decoded at ≤1 RPC call/s' };
  }


  return async function handle(req, res) {
    const u = new URL(req.url, 'http://x'); const q = u.searchParams; const p = u.pathname;
    try {
      if (p === '/' || p === '/index.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(readFileSync(HTML)); }
      if (p === '/api/v1/overview') return send(res, 200, wrap('overview/v1', overview()));
      if (p === '/api/v1/health') return send(res, 200, wrap('health/v1', health()));
      if (p === '/api/v1/flows') {
        const from = q.get('from') ? Date.parse(q.get('from')) : -Infinity, to = q.get('to') ? Date.parse(q.get('to')) : Infinity;
        if (Number.isNaN(from) || Number.isNaN(to)) return send(res, 400, { error: 'from/to must be ISO timestamps' });
        const minNet = q.get('minNet') !== null && q.get('minNet') !== '' ? Number(q.get('minNet')) : null;
        let rows = [...store.flows.values()].filter(f => (!q.get('kind') || f.kind === q.get('kind')) && (!q.get('role') || f.role === q.get('role'))
          && (!q.get('network') || f.network === q.get('network')) && (!f.blockTime || inRange(f.blockTime, from, to)) && (minNet === null || (f.pnl.netUsd !== null && f.pnl.netUsd >= minNet)));
        rows.sort((a, b) => (b.blockTime ?? '').localeCompare(a.blockTime ?? ''));
        const limit = Math.min(200, Math.max(1, Number(q.get('limit')) || 50)), offset = Math.max(0, Number(q.get('offset')) || 0);
        return send(res, 200, wrap('flows/v1', { total: rows.length, offset, limit, rows: rows.slice(offset, offset + limit) }));
      }
      if (p === '/api/v1/trades') {
        const net = q.get('network') || 'solana'; const limit = Math.min(300, Number(q.get('limit')) || 100);
        const rows = [...store.trades.values()].filter(t => t.network === net).sort((a, b) => b.blockTime.localeCompare(a.blockTime)).slice(0, limit);
        return send(res, 200, wrap('trades/v1', { network: net, rows }));
      }
      if (p === '/api/v1/wallets') return send(res, 200, wrap('wallets/v1', { rows: walletProfiles(store, { network: q.get('network') || 'solana', limit: Number(q.get('limit')) || 30, now: clock(), reserves: reservesOf(q.get('network') || 'solana') }).filter(w => !q.get('label') || w.label === q.get('label')) }));
      if (p.startsWith('/api/v1/wallets/')) {
        const addr = p.split('/').pop(); const w = walletProfiles(store, { network: q.get('network') || 'solana', limit: 10_000, now: clock(), reserves: reservesOf(q.get('network') || 'solana') }).find(x => x.address === addr);
        return w ? send(res, 200, wrap('wallet/v1', { wallet: w, flows: [...store.flows.values()].filter(f => f.signer === addr) })) : send(res, 404, { error: 'wallet not seen in the current window' });
      }
      if (p === '/api/v1/route') {
        const out = await advisor.advise(q.get('in') ?? '', q.get('out') ?? '', Number(q.get('sizeUsd') ?? 1000));
        return out.error ? send(res, 400, out) : send(res, 200, { mode: getMode(), ...out });
      }
      send(res, 404, { error: 'not found', endpoints: ['/api/v1/overview', '/api/v1/flows', '/api/v1/trades', '/api/v1/wallets', '/api/v1/wallets/{address}', '/api/v1/route?in=&out=&sizeUsd=', '/api/v1/health'] });
    } catch (e) { log(`[api] ${p}: ${e.message}`); send(res, 500, { error: redact(e.message) }); }
  };
}
