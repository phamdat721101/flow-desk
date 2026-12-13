// Route Advisor + Shield risk layer (Shield PRD REQ-SHIELD-01..03, REQ-SIZE-01..02, REQ-CRITIC; nullable where data is missing).
import { parsePools } from './sources/coingecko.mjs';
import { CLIPS_USD } from './sources/jupiter.mjs';
import { median, sumPriced } from './store.mjs';
import { WSOL } from './classify/solanaTx.mjs';

export const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY5zx3vahSZ1kqFG';
const SKIP_HOLDERS = new Set([USDC, USDT, WSOL]);
const CEX_ID = { [WSOL]: 'solana', [USDC]: 'usd-coin', [USDT]: 'tether' };
const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const LIVE_MAX_AGE_MS = 60_000;

/** Parse a jsonParsed mint account into Shield checks. */
export function mintChecks(acct) {
  const parsed = acct?.data?.parsed;
  if (!parsed || parsed.type !== 'mint') return null;
  const info = parsed.info, ext = new Map((info.extensions ?? []).map(e => [e.extension, e.state]));
  const fee = ext.get('transferFeeConfig');
  return {
    tokenProgram: acct.owner === 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb' ? 'Token-2022' : 'SPL',
    decimals: info.decimals, supplyRaw: info.supply,
    mintAuthorityRevoked: info.mintAuthority === null || info.mintAuthority === undefined,
    freezeAuthorityRevoked: info.freezeAuthority === null || info.freezeAuthority === undefined,
    permanentDelegateNone: !ext.get('permanentDelegate')?.delegate,
    transferFeeBps: fee ? Number(fee.newerTransferFee?.transferFeeBasisPoints ?? fee.olderTransferFee?.transferFeeBasisPoints ?? 0) : 0,
    nonTransferable: ext.has('nonTransferable'),
    defaultFrozen: ext.get('defaultAccountState')?.accountState === 'frozen',
    extensions: [...ext.keys()],
  };
}

/** Deterministic score: base 100 minus PRD penalties; null inputs skip a penalty and add a coverage note. */
export function shieldScore(c, { top10Pct, turnover, poolAgeH, impact1kBps, safeClipUsd, sizeUsd, maxTradeUsd }) {
  let score = 100; const kills = [], notes = [];
  if (!c) return { score: null, grade: 'BLOCKED', kills: ['KILL_UNVERIFIED_MINT'], notes: ['mint account could not be read'] };
  if (!c.freezeAuthorityRevoked || !c.permanentDelegateNone) { score -= 40; kills.push('KILL_HONEYPOT_AUTHORITY'); }
  if (!c.mintAuthorityRevoked) score -= 30;
  if (c.transferFeeBps > 500) { score -= 100; kills.push('KILL_HONEYPOT_AUTHORITY'); } else if (c.transferFeeBps > 100) score -= 25;
  if (c.nonTransferable || c.defaultFrozen) { score -= 40; kills.push('KILL_HONEYPOT_AUTHORITY'); }
  if (top10Pct === null) notes.push('top-10 holder share unavailable'); else if (top10Pct > 45) score -= 25;
  const wash = turnover !== null && turnover > 50;
  if (wash || (poolAgeH !== null && poolAgeH < 24)) score -= 20;
  if (impact1kBps === null) notes.push('$1k impact unavailable'); else if (impact1kBps > 200) score -= 20;
  if (safeClipUsd !== null && safeClipUsd < 100) kills.push('KILL_ILLIQUID_TRAP');
  if (sizeUsd > maxTradeUsd) kills.push('KILL_POLICY_BREACH');
  score = Math.max(0, score);
  const uniq = [...new Set(kills)];
  return { score, grade: uniq.length ? 'BLOCKED' : score >= 70 ? 'SAFE' : 'CAUTION', kills: uniq, notes, washTradingFlag: wash };
}

export function createRouteAdvisor({ cg, rpc, jup, store, watch, now = Date.now }) {
  const cache = new Map(); const mintCache = new Map();
  const memo = async (map, key, ttlMs, fn) => {
    const c = map.get(key); if (c && now() - c.at < ttlMs) return c.value;
    const value = await fn();
    if (!value?.error && !value?.transient) map.set(key, { at: now(), value }); // never cache a failure
    return value;
  };

  async function holderShare(mint, supplyRaw, poolAddrs) {
    if (SKIP_HOLDERS.has(mint)) return { pct: null, why: 'skipped for stablecoins and wSOL' };
    // CoinGecko first: the public RPC rejects getTokenLargestAccounts (HTTP 429 on every call).
    try {
      const list = (await cg.topHolders('solana', mint))?.data?.attributes?.holders ?? [];
      const kept = list.filter(h => !poolAddrs.has(h.address)).slice(0, 10);
      if (kept.length) {
        const pct = kept.reduce((a, h) => a + Number(h.percentage), 0);
        const excluded = list.filter(h => poolAddrs.has(h.address)).length;
        return { pct, source: 'CoinGecko top_holders', why: `top 10 non-pool holders (CoinGecko top_holders)${excluded ? `, ${excluded} pool address excluded` : ''}` };
      }
    } catch { /* fall through to RPC */ }
    const largest = await rpc.getTokenLargestAccounts(mint, { priority: 'high' }).catch(e => ({ error: e.message }));
    if (!largest?.value) return { pct: null, transient: true, why: `getTokenLargestAccounts failed: ${largest?.error ?? 'no data'}` };
    const top = largest.value.slice(0, 20);
    const owners = await rpc.getMultipleAccounts(top.map(a => a.address), { priority: 'high' }).catch(() => null);
    const ownerOf = i => owners?.value?.[i]?.data?.parsed?.info?.owner ?? null;
    let excluded = 0, held = 0n, n = 0;
    for (let i = 0; i < top.length && n < 10; i++) {
      const o = ownerOf(i);
      if (o && poolAddrs.has(o)) { excluded++; continue; }
      held += BigInt(top[i].amount); n++;
    }
    if (!owners) return { pct: null, why: 'owners unreadable: LP vaults not excluded' };
    return { pct: Number((held * 10_000n) / BigInt(supplyRaw || 1)) / 100, why: `top 10 of ${top.length} largest accounts, ${excluded} pool vault account(s) excluded`, excluded };
  }

  async function advise(inMint, outMint, sizeUsd) {
    if (!B58.test(inMint) || !B58.test(outMint)) return { error: 'in and out must be base-58 mint addresses (tickers are rejected: REQ-SHIELD-01)' };
    if (!(sizeUsd > 0)) return { error: 'sizeUsd must be > 0' };
    const key = `${inMint}|${outMint}|${sizeUsd}`;
    return memo(cache, key, watch.routeCacheSec * 1000, () => build(inMint, outMint, sizeUsd));
  }

  async function build(inMint, outMint, sizeUsd) {
    const asOf = now(), risks = [], sources = [];
    const risk = (code, detail, evidence) => risks.push({ code, detail, evidence });

    // 1. Mint identity and authorities (finalized accounts, 10 min cache).
    const accts = await memo(mintCache, `${inMint},${outMint}`, 600_000, () => rpc.getMultipleAccounts([inMint, outMint], { priority: 'high' }).catch(e => ({ error: e.message })));
    const inC = mintChecks(accts?.value?.[0]), outC = mintChecks(accts?.value?.[1]);
    sources.push({ name: 'Solana RPC getMultipleAccounts (jsonParsed)', fetchedAt: asOf });
    if (!inC || !outC) risk('MINT_UNREADABLE', 'one of the mints could not be read on-chain', accts?.error ?? 'no parsed mint data');

    // 2. Market context for the output token (CoinGecko onchain pools).
    let pools = [];
    try { pools = parsePools(await memo(mintCache, `pools:${outMint}`, 300_000, () => cg.tokenPools('solana', outMint)), 'solana', asOf); sources.push({ name: 'CoinGecko /onchain/networks/solana/tokens/{mint}/pools', fetchedAt: asOf }); }
    catch (e) { risk('NO_MARKET_DATA', 'CoinGecko pool data unavailable', e.message); }
    const top = pools.filter(p => p.reserveUsd !== null).sort((a, b) => b.reserveUsd - a.reserveUsd)[0] ?? null;
    const reserve = sumPriced(pools.map(p => p.reserveUsd)), vol = sumPriced(pools.map(p => p.volume24hUsd));
    const turnover = reserve.value && vol.value !== null ? vol.value / reserve.value : null;
    const poolAgeH = top?.poolCreatedAt ? (asOf - Date.parse(top.poolCreatedAt)) / 3_600_000 : null;

    // 3. Input price (to size clips), then the Jupiter ladder.
    const inPx = inMint === USDC ? { usd: 1, source: 'USDC treated as $1 for clip sizing' } : store.markAt(inMint, asOf, 5 * 60_000);
    if (!inPx) risk('NO_INPUT_PRICE', 'no fresh USD mark for the input mint, ladder skipped', 'store marks');
    const ladder = inPx && inC ? await jup.ladder(inMint, outMint, { decimals: inC.decimals, priceUsd: inPx.usd }, [...new Set([...CLIPS_USD, sizeUsd])].sort((a, b) => a - b)) : [];
    if (ladder.length) sources.push({ name: 'Jupiter lite-api /swap/v1/quote', fetchedAt: Math.max(...ladder.map(r => r.quotedAt ?? 0)) });
    const okRungs = ladder.filter(r => r.ok && r.impactBps !== null);
    const maxClipImpactOk = okRungs.filter(r => r.impactBps <= 200).reduce((m, r) => Math.max(m, r.clipUsd), 0);
    const caps = [okRungs.length ? maxClipImpactOk : null, vol.value !== null ? 0.01 * vol.value : null, watch.maxTradeUsd];
    const safeClipUsd = caps[0] === null ? null : Math.min(...caps.filter(v => v !== null));
    const rung1k = ladder.find(r => r.clipUsd === 1000);
    const atSize = ladder.find(r => r.clipUsd === sizeUsd);

    // 4. Holder concentration (LP vaults excluded via known pool addresses).
    const holders = outC ? await memo(mintCache, `holders:${outMint}`, 600_000, () => holderShare(outMint, outC.supplyRaw, new Set(pools.map(p => p.pool)))) : { pct: null, why: 'mint unreadable' };

    // 5. Alpha spread only against a CEX-aggregated CoinGecko price (otherwise circular with DEX data).
    let alphaSpreadBps = null, alphaWhy = 'no CEX-aggregated CoinGecko id for this mint';
    const cexId = CEX_ID[outMint];
    if (cexId && atSize?.ok && outC && inPx) {
      try {
        const sp = await memo(mintCache, `cex:${cexId}`, 60_000, () => cg.simplePrice([cexId]));
        const pCg = sp?.[cexId]?.usd;
        const pDex = (sizeUsd) / (Number(atSize.outRaw) / 10 ** outC.decimals);
        if (pCg) { alphaSpreadBps = Math.round(((pCg - pDex) / pCg) * 10_000); alphaWhy = `CoinGecko ${cexId} $${pCg} vs Jupiter effective $${pDex.toFixed(6)} at $${sizeUsd}`; sources.push({ name: 'CoinGecko /simple/price', fetchedAt: asOf }); }
      } catch (e) { alphaWhy = `CoinGecko simple/price failed: ${e.message}`; }
    }

    // 6. Observed flow for this pair (last 24 h, decoded txs only).
    const day = asOf - 86_400_000;
    const pairFlows = [...store.flows.values()].filter(f => f.network === 'solana' && f.blockTime && Date.parse(f.blockTime) >= day
      && f.pnl.deltas.some(d => d.mint === inMint || d.mint === outMint));
    const bySolver = new Map();
    for (const f of pairFlows.filter(f => f.kind === 'solver-route')) {
      const k = f.solver.name; const a = bySolver.get(k) ?? []; a.push(f); bySolver.set(k, a);
    }
    const solvers = [...bySolver].map(([name, fs]) => ({ name, fills: fs.length, medianCostLamports: median(fs.map(f => Number(f.costs.feeLamports) + Number(f.costs.tipLamports))), venues: [...new Set(fs.flatMap(f => f.venues))] }));
    const flashObs = [...store.flows.values()].filter(f => f.kind === 'flashloan-arb' && f.blockTime && Date.parse(f.blockTime) >= day);
    const providers = {}; for (const f of flashObs) providers[f.flash.provider] = (providers[f.flash.provider] ?? 0) + 1;

    // 7. Live cycle edge: quote back out→in at the size's output; compare with fee + median observed tip.
    let liveCycleEdgeBps = null, feasible = null, why = 'no quote at this size';
    if (atSize?.ok) {
      const back = await jup.quote(outMint, inMint, atSize.outRaw);
      if (back) {
        liveCycleEdgeBps = Number(((BigInt(back.outRaw) - BigInt(atSize.inRaw)) * 10_000n) / BigInt(atSize.inRaw));
        const tipP50 = median(flashObs.map(f => Number(f.costs.tipLamports))) ?? 0;
        const solUsd = store.markAt(WSOL, asOf, 10 * 60_000)?.usd ?? null;
        const costBps = solUsd ? ((5000 + tipP50) / 1e9 * solUsd / sizeUsd) * 10_000 : null;
        if (costBps === null) { why = 'no SOL mark to price fees'; }
        else if (liveCycleEdgeBps <= costBps) { feasible = false; why = `round trip ${liveCycleEdgeBps} bps ≤ fee+tip ${costBps.toFixed(2)} bps: negative EV now`; }
        else { feasible = null; why = `round trip ${liveCycleEdgeBps} bps > fee+tip ${costBps.toFixed(2)} bps, but the flash-loan fee is not modelled: unverified`; }
      }
    }

    if (holders.source) sources.push({ name: 'CoinGecko /onchain/networks/solana/tokens/{mint}/top_holders', fetchedAt: asOf });
    const shield = shieldScore(outC, { top10Pct: holders.pct, turnover, poolAgeH, impact1kBps: rung1k?.ok ? rung1k.impactBps : null, safeClipUsd, sizeUsd, maxTradeUsd: watch.maxTradeUsd });
    if (turnover !== null && turnover > 50) risk('WASH_TRADING', `24 h volume is ${turnover.toFixed(1)}× pool reserve`, 'CoinGecko pools');
    if (poolAgeH !== null && poolAgeH < 24) risk('NEW_POOL', `deepest pool is ${poolAgeH.toFixed(1)} h old`, 'CoinGecko pool_created_at');
    const quoteAges = ladder.filter(r => r.ok).map(r => asOf - r.quotedAt);
    const stale = !ladder.some(r => r.ok) || quoteAges.some(a => a > LIVE_MAX_AGE_MS);

    const verdict = shield.kills.length ? 'BLOCKED' : stale ? 'STALE' : safeClipUsd !== null && sizeUsd > safeClipUsd ? 'SMALL_CLIP_ONLY' : 'ROUTE_OK';
    return {
      schema: 'route-advice/v1', asOf: new Date(asOf).toISOString(), pair: { inMint, outMint }, sizeUsd,
      shield: { ...shield, checks: outC ? { ...outC, top10HoldersPct: holders.pct, top10Why: holders.why } : null },
      market: { pools: pools.length, deepestPool: top ? { pool: top.pool, dex: top.dex, reserveUsd: top.reserveUsd } : null, reserveUsd: reserve, volume24hUsd: vol, turnover, poolAgeH },
      ladder, safeClipUsd, alphaSpreadBps, alphaWhy,
      solvers, flash: { observed: { n: flashObs.length, netUsd: sumPriced(flashObs.map(f => f.pnl.netUsd)), providers, tipP50Lamports: median(flashObs.map(f => Number(f.costs.tipLamports))) }, liveCycleEdgeBps, feasible, why },
      verdict, risks, sources, attribution: 'Data by CoinGecko API',
    };
  }
  return { advise, _holderShare: holderShare }; // _holderShare exported for tests only
}
