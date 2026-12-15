// Scheduler: discovery → trades → candidate selection → decode (Solana) + price marks, probes and the credit guard.
import { parsePools, parseTrades } from './sources/coingecko.mjs';
import { groupTrades, isCandidate } from './classify/tradeGroups.mjs';
import { classifySolanaTx, WSOL, DECODER } from './classify/solanaTx.mjs';

const KAMINO = 'KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD';

export function createIngest({ cg, rpc, store, reg, watch, bucket, now = Date.now, log }) {
  const queue = []; const queued = new Set(); const decodeStats = { decoded: 0, gaps: 0, lastGap: null };
  const timers = []; const lastRun = new Map(); let decoding = null; let credits = null;

  const due = (k, sec) => !lastRun.has(k) || now() - lastRun.get(k) >= sec * 1000;
  const done = k => lastRun.set(k, now());
  const status = net => { const s = store.netStatus.get(net) ?? { lastPollAt: null, lastOkAt: null, lastError: null, watched: 0 }; store.netStatus.set(net, s); return s; };

  async function discover(net) {
    const s = status(net);
    try {
      const pools = parsePools(await cg.topPools(net), net, now())
        .filter(p => p.reserveUsd !== null && p.reserveUsd >= watch.minReserveUsd)
        .slice(0, watch.networks[net].pools);
      store.pools.set(net, pools); s.watched = pools.length;
      log(`[discover] ${net}: watching ${pools.map(p => p.name).join(', ') || 'none'}`);
      return true;
    } catch (e) { s.lastError = { at: now(), message: e.message }; return e.code !== 'BUDGET'; }
  }

  /**
   * Poll each watched pool on its own cadence. A budget refusal stops this round without re-polling the pools
   * already done (per-pool timestamps), and whatever was fetched still goes to candidate selection.
   */
  async function pollTrades(net) {
    const s = status(net); s.lastPollAt = now();
    const fresh = [], every = watch.networks[net].tradesEverySec;
    for (const p of store.pools.get(net) ?? []) {
      const k = `pool:${net}:${p.pool}`;
      if (!due(k, every)) continue;
      try {
        fresh.push(...store.addTrades(parseTrades(await cg.poolTrades(net, p.pool, watch.minTradeUsd || undefined), net, p.pool, p.dex, now())));
        done(k); s.lastOkAt = now(); s.lastError = null;
      } catch (e) {
        if (e.code === 'BUDGET') break;
        done(k); s.lastError = { at: now(), message: e.message }; // a hard error waits a full cycle: errors cost credits too
      }
    }
    if (watch.networks[net].decode && fresh.length) select(fresh);
  }

  /** Bots: ≥5 trades in 15 min. Candidate groups go to a bounded queue (oldest dropped). */
  function select(fresh) {
    const cut = now() - 15 * 60_000, counts = new Map();
    for (const t of store.trades.values()) if (t.network === 'solana' && Date.parse(t.blockTime) >= cut) counts.set(t.trader, (counts.get(t.trader) ?? 0) + 1);
    const bots = new Set([...counts].filter(([, n]) => n >= 5).map(([a]) => a));
    for (const g of groupTrades(fresh)) {
      if (queued.has(g.txHash) || store.flows.has(`solana:${g.txHash}`) || !isCandidate(g, { minUsd: watch.candidateMinUsd, botTraders: bots })) continue;
      queue.push(g.txHash); queued.add(g.txHash);
      while (queue.length > watch.decodeQueueMax) queued.delete(queue.shift());
    }
    pump();
  }

  /** USD for a mint inside one tx: same-tx CoinGecko trade price first, else nearest mark to the block time. */
  function priceFor(sig, blockTimeMs) {
    const rows = store.tradesOfTx(sig);
    return mint => {
      for (const t of rows) {
        if (t.fromMint === mint && t.priceFromUsd) return { usd: t.priceFromUsd, source: 'coingecko same-tx trade', at: Date.parse(t.blockTime) };
        if (t.toMint === mint && t.priceToUsd) return { usd: t.priceToUsd, source: 'coingecko same-tx trade', at: Date.parse(t.blockTime) };
      }
      const m = store.markAt(mint, blockTimeMs);
      return m ? { usd: m.usd, source: `${m.source} (${Math.round(Math.abs(m.at - blockTimeMs) / 1000)} s from block)`, at: m.at } : null;
    };
  }

  /** One decode loop at a time; every caller gets the same promise, so a serverless host can keep it alive. */
  const pump = () => (decoding ??= drain().finally(() => { decoding = null; }));
  async function drain() {
    while (queue.length) {
      const sig = queue.shift(); queued.delete(sig);
      try {
        const tx = await rpc.getTransaction(sig);
        if (!tx) { decodeStats.gaps++; decodeStats.lastGap = { sig, reason: 'not found at confirmed commitment' }; continue; }
        const f = classifySolanaTx(tx, { reg, sig, price: priceFor(sig, (tx.blockTime ?? 0) * 1000), fetchedAt: now(), coingeckoTrades: store.tradesOfTx(sig).length });
        store.addFlow(f); decodeStats.decoded++;
        if (f.kind === 'flashloan-arb' || f.kind === 'atomic-arb') log(`[flow] ${f.kind} ${sig.slice(0, 10)} net ${f.pnl.netUsd === null ? 'unpriced' : '$' + f.pnl.netUsd.toFixed(4)}`);
      } catch (e) {
        decodeStats.gaps++; decodeStats.lastGap = { sig, reason: e.message };
        if (e.code === 'RATE_LIMIT') { queue.unshift(sig); queued.add(sig); break; }
      }
    }
  }

  async function probeKamino() {
    try {
      const sigs = await rpc.getSignaturesForAddress(KAMINO, 20);
      store.probes.kamino = { at: now(), total: sigs.length, failed: sigs.filter(s => s.err).length, program: KAMINO };
    } catch (e) { store.probes.kamino = { ...(store.probes.kamino ?? {}), error: e.message, at: now() }; }
  }

  /** Halve the CoinGecko cadence when monthly credits run low. The raw /key body never leaves the server. */
  async function checkKey() {
    try {
      const k = await cg.key();
      const left = Number(k.current_remaining_monthly_calls), total = Number(k.monthly_call_credit);
      credits = { at: now(), remaining: Number.isFinite(left) ? left : null, monthly: Number.isFinite(total) ? total : null, plan: k.plan ?? null };
      bucket.setScale(credits.remaining !== null && credits.monthly ? (credits.remaining / credits.monthly < watch.lowCreditShare ? 0.5 : 1) : 1);
      return true;
    } catch (e) { credits = { ...(credits ?? {}), error: e.message, at: now() }; return e.code !== 'BUDGET'; }
  }

  /**
   * Mints left unpriced in recent flows get a CoinGecko onchain price now; flows whose block is within the
   * 15 min mark window are re-priced. Older flows stay null: a current price must not value an old trade.
   */
  async function priceUnpriced() {
    const recent = [...store.flows.values()].filter(f => f.blockTime && now() - Date.parse(f.blockTime) < 15 * 60_000 && f.pnl.priced !== 'full');
    const mints = [...new Set(recent.flatMap(f => f.pnl.deltas.filter(d => d.usd === null).map(d => d.mint)))].slice(0, 100);
    if (!mints.length) return true;
    try {
      const body = await cg.tokenPrices('solana', mints);
      const prices = body?.data?.attributes?.token_prices ?? {};
      for (const [m, v] of Object.entries(prices)) store.addMark(m, Number(v), now(), 'coingecko onchain token_price');
      let n = 0;
      for (const f of recent) {
        const tx = rpc.cached?.(f.txHash);
        if (!tx) continue;
        const re = classifySolanaTx(tx, { reg, sig: f.txHash, price: priceFor(f.txHash, Date.parse(f.blockTime)), fetchedAt: f.evidence.fetchedAt, coingeckoTrades: f.evidence.coingeckoTrades });
        if (re.pnl.priced !== f.pnl.priced) { store.flows.set(f.id, re); n++; }
      }
      if (n) log(`[prices] re-priced ${n} recent flows from ${Object.keys(prices).length}/${mints.length} token prices`);
      return true;
    } catch (e) { log(`[prices] ${e.message}`); return e.code !== 'BUDGET'; }
  }

  async function tick() {
    // Priority: credits guard, then Solana (the decode lane), then the other networks.
    if (due('key', watch.keyCheckEverySec) && await checkKey()) done('key');
    const nets = Object.keys(watch.networks).sort((a, b) => (b === 'solana') - (a === 'solana'));
    // Discovery for every network first (one call each), so no network is starved of pools by another's polling.
    for (const net of nets) if (due(`disc:${net}`, watch.discoveryEverySec) && await discover(net)) done(`disc:${net}`);
    for (const net of nets) await pollTrades(net);
    if (due('prices', 120) && await priceUnpriced()) done('prices');
    if (due('kamino', watch.kaminoProbeEverySec)) { await probeKamino(); done('kamino'); }
    store.prune();
  }

  /** Restored flows decoded by an older decoder are re-decoded from the tx cache, or dropped if not cached. */
  function redecode() {
    let re = 0, dropped = 0;
    for (const f of [...store.flows.values()]) {
      if (f.evidence?.decoder === DECODER) continue;
      const tx = rpc.cached(f.txHash);
      if (!tx) { store.flows.delete(f.id); dropped++; continue; }
      const live = priceFor(f.txHash, (tx.blockTime ?? 0) * 1000);
      const prior = new Map((f.pnl?.deltas ?? []).filter(d => d.usd !== null && d.raw !== '0').map(d => [d.mint, { usd: d.usd / (Number(d.raw) / 10 ** d.decimals), source: d.priceSource, at: Date.parse(f.blockTime) }]));
      store.flows.set(f.id, classifySolanaTx(tx, { reg, sig: f.txHash, price: m => live(m) ?? prior.get(m) ?? null, fetchedAt: f.evidence?.fetchedAt ?? now(), coingeckoTrades: f.evidence?.coingeckoTrades ?? 0 }));
      re++;
    }
    if (re || dropped) log(`[decode] re-decoded ${re} restored flows with ${DECODER}, dropped ${dropped} uncached`);
  }

  return {
    redecode,
    start() { const run = () => tick().catch(e => log(`[ingest] ${e.message}`)); run(); timers.push(setInterval(run, 15_000)); },
    stop() { timers.forEach(clearInterval); },
    tick, select, pump, priceFor, discover, pollTrades,
    snapshot: () => ({ queue: queue.length, ...decodeStats, credits }),
  };
}
export { WSOL };
