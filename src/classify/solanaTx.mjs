// Decode one Solana transaction (getTransaction jsonParsed, legacy/v0/v1) into a flow-tape/v1 record.
// Numbers rule: raw integer strings for token amounts (BigInt math); USD only when every priced leg has a price.
import { readFileSync } from 'node:fs';

export const WSOL = 'So11111111111111111111111111111111111111112';
export const DECODER = 'solanaTx/6';
export const loadRegistry = (file = new URL('../../config/solana-programs.json', import.meta.url)) => JSON.parse(readFileSync(file, 'utf8'));

const SWAP_IX = /^(\w*Swap\w*|\w*Route\w*|PlaceTakeOrder|ExactIn\w*)$/;

function programsOf(tx) {
  const ids = new Set();
  for (const i of tx.transaction?.message?.instructions ?? []) ids.add(i.programId);
  for (const g of tx.meta?.innerInstructions ?? []) for (const i of g.instructions ?? []) ids.add(i.programId);
  return ids;
}

function allInstructions(tx) {
  const out = [...(tx.transaction?.message?.instructions ?? [])];
  for (const g of tx.meta?.innerInstructions ?? []) out.push(...(g.instructions ?? []));
  return out;
}

/** Per-owner, per-mint raw deltas. A token account missing from post balances counts as 0 only if it was closed. */
function tokenDeltas(tx) {
  const meta = tx.meta, key = (b) => b.accountIndex;
  const pre = new Map((meta.preTokenBalances ?? []).map(b => [key(b), b]));
  const post = new Map((meta.postTokenBalances ?? []).map(b => [key(b), b]));
  const acc = new Map(); // owner -> mint -> {delta, decimals, accounts:Set}
  const add = (owner, mint, d, decimals, idx) => {
    const m = acc.get(owner) ?? new Map(); acc.set(owner, m);
    const e = m.get(mint) ?? { delta: 0n, decimals, accounts: new Set() }; e.delta += d; e.accounts.add(idx); m.set(mint, e);
  };
  const gaps = [];
  for (const idx of new Set([...pre.keys(), ...post.keys()])) {
    const a = pre.get(idx), b = post.get(idx);
    const owner = (b ?? a).owner, mint = (b ?? a).mint, decimals = (b ?? a).uiTokenAmount.decimals;
    let before = a ? BigInt(a.uiTokenAmount.amount) : 0n, after = b ? BigInt(b.uiTokenAmount.amount) : 0n;
    if (a && !b && (meta.postBalances?.[idx] ?? 0) !== 0) gaps.push(`token account #${idx} has no post balance but was not closed`);
    add(owner, mint, after - before, decimals, idx);
  }
  return { acc, gaps };
}

/** The trader: the signer whose own token accounts move in the most mints (ties: fee payer). */
function pickTrader(tx, acc) {
  const keys = tx.transaction.message.accountKeys;
  const signers = keys.filter(k => k.signer).map(k => k.pubkey);
  const feePayer = keys[0].pubkey;
  const moved = s => [...(acc.get(s)?.values() ?? [])].filter(e => e.delta !== 0n).length;
  const best = signers.reduce((b, s) => (moved(s) > moved(b) ? s : b), feePayer);
  return { trader: best, feePayer, signers };
}

/**
 * SOL leg of the trader = their own lamport change (already net of fee, tip and any rent they paid)
 * + lamport change of every token account they own (wSOL balances and rent deposits live there).
 * The wSOL token delta is therefore NOT added again.
 */
function solLeg(tx, trader, acc) {
  const keys = tx.transaction.message.accountKeys, meta = tx.meta;
  const ti = keys.findIndex(k => k.pubkey === trader);
  let lamports = BigInt(meta.postBalances[ti]) - BigInt(meta.preBalances[ti]);
  let rentLamports = 0n;
  for (const [mint, e] of acc.get(trader) ?? []) {
    for (const idx of e.accounts) {
      const d = BigInt(meta.postBalances[idx] ?? 0) - BigInt(meta.preBalances[idx] ?? 0);
      lamports += d;
      if (mint !== WSOL) rentLamports += d; // non-wSOL token accounts only hold rent
    }
  }
  return { lamports, rentLamports };
}

function tipLamports(tx, reg) {
  const tips = new Set(reg.jitoTipAccounts.ids);
  let sum = 0n;
  for (const i of allInstructions(tx)) {
    if (i.program === 'system' && i.parsed?.type === 'transfer' && tips.has(i.parsed.info?.destination)) sum += BigInt(i.parsed.info.lamports);
  }
  return sum;
}

/**
 * Kamino flash leg from the flash program's own top-level instructions: the k-th top-level invocation maps to the
 * k-th depth-1 invoke in the logs, which names it. Borrow/repay amounts are the spl-token transfers inside each.
 */
function flashLeg(tx, def) {
  const logs = tx.meta.logMessages ?? [], names = [];
  for (let i = 0; i < logs.length; i++) if (logs[i] === `Program ${def.id} invoke [1]`) { const next = logs.slice(i + 1).find(l => l.startsWith('Program log: Instruction: ') || l.startsWith('Program ')); names.push(next?.startsWith('Program log: Instruction: ') ? next.slice(26).trim() : ''); }
  let k = 0, borrow = null, repay = null;
  (tx.transaction?.message?.instructions ?? []).forEach((ix, index) => {
    if (ix.programId !== def.id) return;
    const name = names[k++];
    const transfers = ((tx.meta.innerInstructions ?? []).find(g => g.index === index)?.instructions ?? []).filter(t => t.program?.startsWith('spl-token') && (t.parsed?.type === 'transfer' || t.parsed?.type === 'transferChecked'));
    const mint = transfers.map(t => t.parsed?.info?.mint).find(m => typeof m === 'string') ?? null;
    const raw = transfers.reduce((s, t) => s + BigInt(t.parsed?.info?.tokenAmount?.amount ?? t.parsed?.info?.amount ?? '0'), 0n);
    if (!mint || !transfers.length) return;
    if (name === def.borrowLog && !borrow) borrow = { mint, raw };
    else if (name === def.repayLog && !repay) repay = { mint, raw };
  });
  if (!borrow) return { mint: null, borrowRaw: null, repayRaw: null, feeRaw: null, why: 'flash borrow transfer not found in inner instructions' };
  if (!repay || repay.mint !== borrow.mint) return { mint: borrow.mint, borrowRaw: borrow.raw.toString(), repayRaw: null, feeRaw: null, why: 'flash repay transfer not found or mint differs' };
  return { mint: borrow.mint, borrowRaw: borrow.raw.toString(), repayRaw: repay.raw.toString(), feeRaw: (repay.raw - borrow.raw).toString(), why: null };
}

/**
 * @param tx   getTransaction result (jsonParsed)
 * @param opts { reg, sig, price(mint) -> {usd, source, at} | null, fetchedAt, coingeckoTrades }
 */
export function classifySolanaTx(tx, { reg, sig, price = () => null, fetchedAt = Date.now(), coingeckoTrades = 0 }) {
  const meta = tx.meta, logs = meta.logMessages ?? [];
  const reasons = [];
  const ok = meta.err === null || meta.err === undefined;
  const programs = programsOf(tx);
  const ixNames = logs.filter(l => l.includes('Instruction: ')).map(l => l.split('Instruction: ')[1].trim());
  const truncated = logs.some(l => /Log truncated/i.test(l));
  if (truncated) reasons.push('program logs truncated: instruction names incomplete');

  const flashDef = reg.flash.find(f => programs.has(f.id) && ixNames.includes(f.borrowLog));
  const solverDef = reg.aggregators.find(a => programs.has(a.id));
  const known = new Set([...reg.flash, ...reg.aggregators, ...reg.dexes].map(x => x.id).concat(reg.infra));
  const unknownPrograms = [...programs].filter(p => !known.has(p));
  const dexes = reg.dexes.filter(d => programs.has(d.id)).map(d => d.name);
  const dexSwapLogs = new Set(reg.dexes.filter(d => programs.has(d.id)).flatMap(d => d.swapLogs ?? []));
  const swaps = ixNames.filter(n => SWAP_IX.test(n) || dexSwapLogs.has(n)).length;

  const { acc, gaps } = tokenDeltas(tx);
  reasons.push(...gaps);
  const { trader, feePayer, signers } = pickTrader(tx, acc);
  if (trader !== feePayer) reasons.push('fee payer is not the trader (relayer or co-signer paid fees)');
  const { lamports: solLamports, rentLamports } = solLeg(tx, trader, acc);
  const feeLamports = BigInt(meta.fee ?? 0);
  const tip = tipLamports(tx, reg);
  const costLamports = (trader === feePayer ? feeLamports : 0n) + tip;

  // Trader legs: SOL (lamports, 9 dp) + every non-wSOL mint they own.
  const legs = [];
  if (solLamports !== 0n) legs.push({ mint: WSOL, raw: solLamports, decimals: 9 });
  for (const [mint, e] of acc.get(trader) ?? []) if (mint !== WSOL && e.delta !== 0n) legs.push({ mint, raw: e.delta, decimals: e.decimals });

  // A leg is "material" unless it is only the SOL paid as fee+tip+rent.
  const material = legs.filter(l => !(l.mint === WSOL && l.raw < 0n && -l.raw <= costLamports + (rentLamports > 0n ? rentLamports : 0n) + 10_000n));
  // Cycle: the trader ends with at most one material leg (same mint in and out). Aggregator routes log a single
  // instruction name, so one recognised swap also counts, but only with a non-negative leg: a lone negative leg
  // after one swap is more likely swap-and-send to another wallet than a losing cycle.
  const cyclic = ok && material.length <= 1 && (swaps >= 2 || (swaps === 1 && (material.length === 0 || material[0].raw >= 0n)));

  // Pricing: same-tx CoinGecko prices first (caller supplies), else null. Never 0 for unknown.
  let priced = 0, netUsd = 0;
  const deltas = legs.map(l => {
    const p = price(l.mint);
    const usd = p ? (Number(l.raw) / 10 ** l.decimals) * p.usd : null;
    if (usd !== null) { priced++; netUsd += usd; }
    return { mint: l.mint, raw: l.raw.toString(), decimals: l.decimals, usd, priceSource: p?.source ?? null };
  });
  const solP = price(WSOL);
  const costUsd = solP ? Number(feeLamports + tip) / 1e9 * solP.usd : null;
  const pricedState = deltas.length === 0 ? 'full' : priced === deltas.length ? 'full' : priced === 0 ? 'none' : 'partial';
  if (pricedState !== 'full') reasons.push(`${deltas.length - priced} of ${deltas.length} legs unpriced: net USD withheld`);

  let kind, role, capitalModel;
  if (!ok) { kind = 'failed'; role = flashDef ? 'flashloan-hunter' : solverDef ? 'solver' : 'trader'; capitalModel = flashDef ? 'pure-flash' : 'inventory'; }
  else if (flashDef && cyclic) { kind = 'flashloan-arb'; role = 'flashloan-hunter'; capitalModel = 'pure-flash'; }
  else if (flashDef) { kind = 'flash-other'; role = 'flashloan-hunter'; capitalModel = 'hybrid'; reasons.push('flash loan without a closed cycle (leverage, liquidation or collateral swap)'); }
  else if (cyclic) { kind = 'atomic-arb'; role = 'trader'; capitalModel = 'inventory'; }
  else if (solverDef) { kind = 'solver-route'; role = 'solver'; capitalModel = 'inventory'; }
  else if (swaps >= 1) { kind = 'direct-swap'; role = 'trader'; capitalModel = 'inventory'; }
  else { kind = 'unknown'; role = 'trader'; capitalModel = 'inventory'; reasons.push('no swap instruction recognised'); }

  const confidence = truncated || unknownPrograms.length > 2 ? 'low' : (flashDef || solverDef || dexes.length) ? 'high' : 'medium';
  if (unknownPrograms.length) reasons.push(`unregistered programs: ${unknownPrograms.map(p => p.slice(0, 6)).join(', ')}`);
  const leg = flashDef ? flashLeg(tx, flashDef) : null;
  if (leg?.why) reasons.push(leg.why);

  return {
    schema: 'flow-tape/v1', id: `solana:${sig}`, network: 'solana', txHash: sig, slot: tx.slot,
    blockTime: tx.blockTime ? new Date(tx.blockTime * 1000).toISOString() : null, version: tx.version ?? 'legacy',
    signer: trader, feePayer, signers, ok, role, kind, capitalModel,
    flash: flashDef && leg ? { provider: flashDef.name, program: flashDef.id, mint: leg.mint, amountRaw: leg.borrowRaw, borrowRaw: leg.borrowRaw, repayRaw: leg.repayRaw, feeRaw: leg.feeRaw } : null,
    solver: solverDef ? { program: solverDef.id, name: solverDef.name } : null,
    venues: dexes, swaps, cyclic, unknownPrograms,
    costs: { feeLamports: feeLamports.toString(), tipLamports: tip.toString(), rentLamports: rentLamports.toString(), cuConsumed: meta.computeUnitsConsumed ?? null },
    pnl: { deltas, netUsd: pricedState === 'full' && deltas.length ? netUsd : null, costUsd, priced: pricedState },
    evidence: { rpc: 'getTransaction', commitment: 'confirmed', coingeckoTrades, fetchedAt, decoder: DECODER },
    confidence, reasons,
  };
}
