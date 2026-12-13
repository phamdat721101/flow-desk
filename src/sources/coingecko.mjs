// CoinGecko onchain + coins REST client. Key stays server-side; every call passes the budget bucket first.
export const CG_PRO = 'https://pro-api.coingecko.com/api/v3';
export const ATTRIBUTION = 'Data by CoinGecko API';

const num = v => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const strip = id => (typeof id === 'string' && id.includes('_') ? id.slice(id.indexOf('_') + 1) : id ?? null);

export function createCoinGecko({ key, bucket, fetcher = fetch, timeoutMs = 8_000, now = Date.now, log = () => {} }) {
  const stats = { ok: 0, errors: 0, lastError: null, lastOkAt: null };
  async function get(path, params = {}) {
    if (!key) throw Object.assign(new Error('COINGECKO_API_KEY missing'), { code: 'NO_KEY' });
    if (!bucket.take()) throw Object.assign(new Error('CoinGecko budget exhausted for this minute'), { code: 'BUDGET' });
    const qs = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== null && v !== ''));
    const url = `${CG_PRO}${path}${qs.size ? `?${qs}` : ''}`;
    const ctl = AbortSignal.timeout(timeoutMs);
    try {
      const res = await fetcher(url, { headers: { 'x-cg-pro-api-key': key, accept: 'application/json' }, signal: ctl });
      const body = await res.json().catch(() => null);
      if (!res.ok) {
        const msg = body?.status?.error_message ?? body?.error ?? `HTTP ${res.status}`;
        throw Object.assign(new Error(`CoinGecko ${path}: ${msg}`), { code: res.status === 429 ? 'RATE_LIMIT' : `HTTP_${res.status}`, status: res.status });
      }
      stats.ok++; stats.lastOkAt = now();
      return body;
    } catch (e) {
      stats.errors++; stats.lastError = { at: now(), path, message: e.message };
      log(`[coingecko] ${e.message}`);
      throw e;
    }
  }
  return {
    stats,
    key: () => get('/key'),
    topPools: (network, page = 1) => get(`/onchain/networks/${network}/pools`, { page, sort: 'h24_volume_usd_desc', include: 'base_token,quote_token,dex' }),
    trendingPools: (network, duration = '1h') => get(`/onchain/networks/${network}/trending_pools`, { duration, include: 'base_token,quote_token,dex' }),
    poolTrades: (network, pool, minUsd) => get(`/onchain/networks/${network}/pools/${pool}/trades`, { trade_volume_in_usd_greater_than: minUsd }),
    tokenPrices: (network, addresses) => get(`/onchain/simple/networks/${network}/token_price/${addresses.join(',')}`, { include_market_cap: 'false' }),
    tokenPools: (network, token) => get(`/onchain/networks/${network}/tokens/${token}/pools`, { include: 'base_token,quote_token,dex' }),
    topHolders: (network, token) => get(`/onchain/networks/${network}/tokens/${token}/top_holders`, { holders: 20 }),
    topTraders: (network, token) => get(`/onchain/networks/${network}/tokens/${token}/top_traders`, { traders: 20, sort: 'realized_pnl_usd_desc' }),
    simplePrice: ids => get('/simple/price', { ids: ids.join(','), vs_currencies: 'usd', include_last_updated_at: 'true' }),
  };
}

/** Pools response (top/trending) → PoolRef[]. Network-prefixed ids ("solana_<addr>") are stripped. */
export function parsePools(body, network, fetchedAt) {
  const tokens = new Map((body?.included ?? []).filter(x => x.type === 'token').map(t => [t.id, t.attributes]));
  return (body?.data ?? []).map(p => {
    const a = p.attributes ?? {}, r = p.relationships ?? {};
    const base = tokens.get(r.base_token?.data?.id), quote = tokens.get(r.quote_token?.data?.id);
    return {
      schema: 'pool-ref/v1', network, pool: a.address ?? strip(p.id), name: a.name ?? null, dex: strip(r.dex?.data?.id) ?? null,
      base: { mint: strip(r.base_token?.data?.id), symbol: base?.symbol ?? null, decimals: base?.decimals ?? null },
      quote: { mint: strip(r.quote_token?.data?.id), symbol: quote?.symbol ?? null, decimals: quote?.decimals ?? null },
      reserveUsd: num(a.reserve_in_usd), volume24hUsd: num(a.volume_usd?.h24),
      tx1h: a.transactions?.h1 ? { buys: a.transactions.h1.buys ?? null, sells: a.transactions.h1.sells ?? null, traders: a.transactions.h1.unique_traders ?? null } : null,
      poolCreatedAt: a.pool_created_at ?? null, source: 'coingecko', fetchedAt,
    };
  });
}

/** Pool trades → TradeObs[]. Amounts stay decimal strings exactly as CoinGecko returns them (UI units, not raw atoms). */
export function parseTrades(body, network, pool, dex, fetchedAt) {
  return (body?.data ?? []).map(t => {
    const a = t.attributes ?? {};
    return {
      schema: 'trade-obs/v1', id: strip(t.id), network, pool, dex: dex ?? null,
      txHash: a.tx_hash, block: a.block_number ?? null, blockTime: a.block_timestamp, side: a.kind === 'sell' ? 'sell' : 'buy',
      fromMint: a.from_token_address, toMint: a.to_token_address, fromAmt: a.from_token_amount, toAmt: a.to_token_amount,
      volumeUsd: num(a.volume_in_usd), priceFromUsd: num(a.price_from_in_usd), priceToUsd: num(a.price_to_in_usd),
      trader: a.tx_from_address, anomalous: a.is_anomalous === true, source: 'coingecko', fetchedAt,
    };
  }).filter(t => t.txHash && t.blockTime);
}
