// Group CoinGecko trade rows by transaction (works on every network, no RPC needed).
// Trade ids look like "<block>_<txHash>_<logOrIxIndex>_<ts>"; the index orders hops inside one tx.

export function hopIndex(tradeId) {
  const parts = String(tradeId ?? '').split('_');
  const n = Number(parts.length >= 4 ? parts[parts.length - 2] : NaN);
  return Number.isInteger(n) ? n : null;
}

/** TradeObs[] → TxGroup[], newest first. Duplicate rows (same id seen in two polls) are collapsed. */
export function groupTrades(trades) {
  const byTx = new Map();
  for (const t of trades) {
    const g = byTx.get(t.txHash) ?? new Map();
    g.set(t.id ?? `${t.pool}:${t.fromAmt}:${t.toAmt}`, t);
    byTx.set(t.txHash, g);
  }
  const groups = [];
  for (const [txHash, rows] of byTx) {
    const hops = [...rows.values()].sort((a, b) => (hopIndex(a.id) ?? 0) - (hopIndex(b.id) ?? 0));
    const first = hops[0], lastHop = hops[hops.length - 1];
    const ordered = hops.every(h => hopIndex(h.id) !== null);
    const cyclic = hops.length >= 2 && ordered && first.fromMint === lastHop.toMint;
    const usd = hops.map(h => h.volumeUsd);
    groups.push({
      schema: 'tx-group/v1', network: first.network, txHash, block: first.block, blockTime: first.blockTime, trader: first.trader,
      hops: hops.map(h => ({ pool: h.pool, dex: h.dex, inMint: h.fromMint, outMint: h.toMint, inAmt: h.fromAmt, outAmt: h.toAmt, volumeUsd: h.volumeUsd })),
      pools: new Set(hops.map(h => h.pool)).size,
      cyclic, ordered,
      // Gross edge of a cycle from CoinGecko's own USD prices: out leg minus in leg. null when either is unpriced.
      cycleEdgeUsd: cyclic && first.priceFromUsd !== null && lastHop.priceToUsd !== null
        ? Number(lastHop.toAmt) * lastHop.priceToUsd - Number(first.fromAmt) * first.priceFromUsd : null,
      maxHopUsd: usd.some(v => v === null) ? null : Math.max(...usd),
      anomalous: hops.some(h => h.anomalous),
    });
  }
  return groups.sort((a, b) => (b.blockTime > a.blockTime ? 1 : b.blockTime < a.blockTime ? -1 : 0));
}

/** Which groups deserve an RPC decode (Solana only). Bounded by the caller's queue. */
export function isCandidate(g, { minUsd = 5_000, botTraders = new Set() } = {}) {
  if (g.network !== 'solana') return false;
  return g.hops.length >= 2 || g.cyclic || (g.maxHopUsd !== null && g.maxHopUsd >= minUsd) || botTraders.has(g.trader);
}
