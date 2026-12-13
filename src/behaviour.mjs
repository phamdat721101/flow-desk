// Per-wallet trading behaviour from CoinGecko trades + decoded flows. Labels come with the rule that fired.
import { median, sumPriced } from './store.mjs';

export function walletProfiles(store, { network = 'solana', windowMs = 3_600_000, now = Date.now(), limit = 50, reserves = new Map() } = {}) {
  const cut = now - windowMs, by = new Map();
  for (const t of store.trades.values()) {
    if (t.network !== network || Date.parse(t.blockTime) < cut) continue;
    const w = by.get(t.trader) ?? { trades: [], flows: [] }; w.trades.push(t); by.set(t.trader, w);
  }
  for (const f of store.flows.values()) {
    if (f.network !== network || !f.blockTime || Date.parse(f.blockTime) < cut) continue;
    const w = by.get(f.signer) ?? { trades: [], flows: [] }; w.flows.push(f); by.set(f.signer, w);
  }
  const rows = [];
  for (const [address, w] of by) {
    const times = w.trades.map(t => Date.parse(t.blockTime)).sort((a, b) => a - b);
    const gaps = times.slice(1).map((t, i) => (t - times[i]) / 1000);
    const vol = sumPriced(w.trades.map(t => t.volumeUsd));
    const kinds = w.flows.map(f => f.kind);
    const share = k => (w.flows.length ? kinds.filter(x => k.includes(x)).length / w.flows.length : null);
    const p = {
      schema: 'wallet/v1', network, address, windowSec: windowMs / 1000,
      trades: w.trades.length, volumeUsd: vol, buyShare: w.trades.length ? w.trades.filter(t => t.side === 'buy').length / w.trades.length : null,
      medianGapSec: median(gaps), p50SizeUsd: median(w.trades.map(t => t.volumeUsd)), pools: new Set(w.trades.map(t => t.pool)).size,
      decoded: w.flows.length, flashShare: share(['flashloan-arb', 'flash-other']), solverShare: share(['solver-route']), arbShare: share(['atomic-arb', 'flashloan-arb']),
      netUsd: sumPriced(w.flows.map(f => f.pnl.netUsd)),
    };
    // Volume vs the reserve of the pools this wallet traded: round trips far larger than the pool are wash flow.
    const res = sumPriced([...new Set(w.trades.map(t => t.pool))].map(pl => reserves.get(pl) ?? null));
    p.volumeToReserve = res.value && res.nPriced === res.nTotal && vol.value !== null ? vol.value / res.value : null;
    [p.label, p.labelReason] = label(p);
    rows.push(p);
  }
  return rows.sort((a, b) => (b.volumeUsd.value ?? 0) - (a.volumeUsd.value ?? 0)).slice(0, limit);
}

function label(p) {
  if (p.volumeToReserve !== null && p.volumeToReserve > 5 && p.buyShare !== null && p.buyShare >= 0.3 && p.buyShare <= 0.7 && p.trades >= 4)
    return ['wash-trader', `two-sided volume ${p.volumeToReserve.toFixed(1)}× the pool reserve in 1 h`];
  if (p.flashShare) return ['flash-hunter', `${Math.round(p.flashShare * 100)}% of decoded txs use a flash loan`];
  if (p.arbShare) return ['arb-bot', `${Math.round(p.arbShare * 100)}% of decoded txs are closed cycles`];
  if (p.trades >= 20 && p.medianGapSec !== null && p.medianGapSec < 60 && p.buyShare > 0.3 && p.buyShare < 0.7)
    return ['arb-bot', `${p.trades} trades/h, median gap ${Math.round(p.medianGapSec)} s, two-sided flow`];
  if (p.solverShare !== null && p.solverShare >= 0.5) return ['solver-filler', `${Math.round(p.solverShare * 100)}% of decoded txs routed by an aggregator`];
  return ['other', p.decoded ? 'no rule matched' : 'trades only, no decoded tx'];
}
