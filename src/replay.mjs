// Replay mode: seed state from recorded fixtures so judges can run the app without a key. Everything is labelled REPLAY.
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { parsePools, parseTrades } from './sources/coingecko.mjs';
import { classifySolanaTx } from './classify/solanaTx.mjs';

const FX = new URL('../fixtures/', import.meta.url);
const read = f => JSON.parse(readFileSync(new URL(f, FX)));

export function seedReplay({ store, reg, watch }) {
  const at = Date.now();
  const pools = parsePools(read('cg-solana-top-pools.json'), 'solana', at).filter(p => p.reserveUsd !== null && p.reserveUsd >= watch.minReserveUsd).slice(0, watch.networks.solana.pools);
  store.pools.set('solana', pools);
  const orca = pools.find(p => p.pool === 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE') ?? pools[0];
  store.addTrades(parseTrades(read('cg-solusdc-orca-trades.json'), 'solana', orca.pool, orca.dex, at));
  store.netStatus.set('solana', { lastPollAt: at, lastOkAt: at, lastError: null, watched: pools.length, replay: true });
  for (const net of Object.keys(watch.networks)) {
    const f = `cg-${net}-top-pools.json`;
    if (net !== 'solana' && existsSync(new URL(f, FX))) {
      store.pools.set(net, parsePools(read(f), net, at).filter(p => p.reserveUsd >= watch.minReserveUsd).slice(0, watch.networks[net].pools));
      const tf = `cg-${net}-trades.json`;
      if (existsSync(new URL(tf, FX))) { const p = store.pools.get(net)[0]; store.addTrades(parseTrades(read(tf), net, p.pool, p.dex, at)); }
      store.netStatus.set(net, { lastPollAt: at, lastOkAt: at, lastError: null, watched: store.pools.get(net).length, replay: true });
    }
  }
  for (const f of readdirSync(FX).filter(f => f.startsWith('sol-tx-'))) {
    const { sig, tx } = read(f);
    const t = (tx.blockTime ?? 0) * 1000;
    const price = mint => { const m = store.markAt(mint, t, 7 * 86_400_000); return m ? { usd: m.usd, source: `${m.source} (replay)`, at: m.at } : null; };
    store.addFlow({ ...classifySolanaTx(tx, { reg, sig, price, fetchedAt: at }), replay: true });
  }
  if (existsSync(new URL('kamino-probe.json', FX))) store.probes.kamino = { ...read('kamino-probe.json'), replay: true };
  store.log('[replay] seeded from recorded fixtures: numbers are historical, not live');
}
