// Jupiter quote ladder (public lite-api, no key). Read-only: never builds or signs a swap.
export const JUP_QUOTE = 'https://lite-api.jup.ag/swap/v1/quote';
export const CLIPS_USD = [250, 1_000, 5_000, 25_000];

export function parseJupiterQuote(body, quotedAt) {
  if (!body || typeof body.inAmount !== 'string' || typeof body.outAmount !== 'string' || !/^\d+$/.test(body.outAmount)) return null;
  return {
    inMint: body.inputMint, outMint: body.outputMint, inRaw: body.inAmount, outRaw: body.outAmount,
    jupiterImpactPct: body.priceImpactPct ?? null, // unit as reported by Jupiter; cross-check only
    venues: [...new Set((body.routePlan ?? []).map(h => h.swapInfo?.label).filter(Boolean))],
    hops: (body.routePlan ?? []).length, quotedAt,
  };
}

/**
 * Impact of a clip against the smallest clip's effective price, in bps, with BigInt ratios:
 * 10_000 − (out_c · in_0 · 10_000) / (in_c · out_0). Positive = worse price than the $250 clip.
 */
export function impactBps(small, clip) {
  const [in0, out0, inc, outc] = [small.inRaw, small.outRaw, clip.inRaw, clip.outRaw].map(BigInt);
  if (in0 === 0n || out0 === 0n || inc === 0n) return null;
  return Number(10_000n - (outc * in0 * 10_000n) / (inc * out0));
}

/** USD clip → input atoms. Needs the input mint's USD price (with its time) unless the input is a $1 stable we were told about. */
export function clipAtoms(usd, { decimals, priceUsd }) {
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) return null;
  return BigInt(Math.round((usd / priceUsd) * 10 ** decimals)).toString();
}

export function createJupiter({ fetcher = fetch, timeoutMs = 6_000, now = Date.now, log = () => {} }) {
  const stats = { ok: 0, errors: 0, lastError: null };
  async function quote(inMint, outMint, atoms, slippageBps = 50) {
    const qs = new URLSearchParams({ inputMint: inMint, outputMint: outMint, amount: atoms, slippageBps: String(slippageBps), restrictIntermediateTokens: 'true' });
    try {
      const res = await fetcher(`${JUP_QUOTE}?${qs}`, { signal: AbortSignal.timeout(timeoutMs) });
      const body = await res.json().catch(() => null);
      if (!res.ok) throw new Error(`Jupiter quote HTTP ${res.status}: ${body?.error ?? body?.errorCode ?? ''}`.trim());
      const q = parseJupiterQuote(body, now());
      if (!q) throw new Error('Jupiter quote: unexpected response shape');
      stats.ok++; return q;
    } catch (e) { stats.errors++; stats.lastError = { at: now(), message: e.message }; log(`[jupiter] ${e.message}`); return null; }
  }
  /** Sequential ladder (4 calls). Each rung carries its own quotedAt and impact vs the first rung that succeeded. */
  async function ladder(inMint, outMint, { decimals, priceUsd }, clips = CLIPS_USD) {
    const rungs = [];
    for (const usd of clips) {
      const atoms = clipAtoms(usd, { decimals, priceUsd });
      const q = atoms ? await quote(inMint, outMint, atoms) : null;
      rungs.push({ clipUsd: usd, ...(q ?? { inRaw: atoms, outRaw: null, venues: [], hops: 0, quotedAt: null, jupiterImpactPct: null }), ok: !!q });
    }
    const base = rungs.find(r => r.ok);
    for (const r of rungs) r.impactBps = base && r.ok ? impactBps(base, r) : null;
    return rungs;
  }
  return { stats, quote, ladder };
}
