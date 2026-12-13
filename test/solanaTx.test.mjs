import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { classifySolanaTx, loadRegistry, WSOL } from '../src/classify/solanaTx.mjs';
const reg = loadRegistry();
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const fx = f => JSON.parse(readFileSync(new URL(`../fixtures/${f}`, import.meta.url)));
const px = { [WSOL]: 57.56, [USDC]: 1 };
const price = m => (px[m] ? { usd: px[m], source: 'test' } : null);
const run = (f, p = price) => { const { sig, tx } = fx(f); return classifySolanaTx(tx, { reg, sig, price: p }); };

test('Kamino flash + Jupiter cycle is a flashloan-arb with exact raw deltas', () => {
  const r = run('sol-tx-kamino-flash.json');
  assert.equal(r.kind, 'flashloan-arb'); assert.equal(r.role, 'flashloan-hunter'); assert.equal(r.capitalModel, 'pure-flash');
  assert.equal(r.flash.provider, 'Kamino Lend');
  assert.equal(r.version, 1, 'v1 transactions decode');
  assert.deepEqual(r.pnl.deltas.map(d => [d.mint, d.raw]), [[WSOL, '-15033'], [USDC, '1328']]);
  assert.equal(r.costs.feeLamports, '5000'); assert.equal(r.costs.tipLamports, '10031');
  // SOL leg is the fee + tip only: the fee is not subtracted a second time.
  assert.equal(BigInt(r.pnl.deltas[0].raw), -(BigInt(r.costs.feeLamports) + BigInt(r.costs.tipLamports)) - 2n);
});

test('Jupiter fill with an unpriced mint withholds net USD instead of reporting 0', () => {
  const r = run('sol-tx-jupiter-route.json');
  assert.equal(r.kind, 'solver-route'); assert.equal(r.solver.name, 'Jupiter v6');
  assert.equal(r.pnl.priced, 'partial'); assert.equal(r.pnl.netUsd, null);
});

test('failed flash attempt is kept as competition evidence', () => {
  const r = run('sol-tx-failed.json');
  assert.equal(r.ok, false); assert.equal(r.kind, 'failed'); assert.equal(r.role, 'flashloan-hunter');
});

test('CoinGecko-sourced trade decodes to a two-leg swap, not a cycle', () => {
  const r = run('sol-tx-cg-orca-trade.json');
  assert.equal(r.cyclic, false); assert.equal(r.kind, 'direct-swap');
  assert.ok(r.venues.includes('Orca Whirlpool'));
  assert.equal(r.signer, r.feePayer);
});

test('no prices at all → priced none, net null, cost null', () => {
  const r = run('sol-tx-kamino-flash.json', () => null);
  assert.equal(r.pnl.priced, 'none'); assert.equal(r.pnl.netUsd, null); assert.equal(r.pnl.costUsd, null);
});

test('PumpSwap Buy/Sell logs count as swaps (registered from a live fixture)', () => {
  const r = run('sol-tx-pumpswap.json');
  assert.notEqual(r.kind, 'unknown'); assert.ok(r.venues.includes('PumpSwap')); assert.equal(r.swaps, 2);
});

test('Pump.fun bonding-curve trade is a direct swap, not unknown (fee sweeps are not swaps)', () => {
  const r = run('sol-tx-pumpfun.json');
  assert.equal(r.kind, 'direct-swap'); assert.ok(r.venues.includes('Pump.fun')); assert.equal(r.swaps, 1);
});

test('PumpSwap -> Pump.fun multi-hop (MultiHopSwap/MultiHopCurveSwap) is a swap, not a cycle', () => {
  const r = run('sol-tx-pump-multihop.json');
  assert.equal(r.kind, 'direct-swap'); assert.equal(r.cyclic, false); assert.ok(r.swaps >= 2);
});

test('SOL -> SOL through Jupiter (one route instruction, positive SOL leg) is an atomic arb', () => {
  const r = run('sol-tx-jupiter-cycle.json');
  assert.equal(r.kind, 'atomic-arb'); assert.equal(r.cyclic, true); assert.equal(r.pnl.deltas.length, 1);
});

test('Kamino flash leg: borrow and repay amounts from inner transfers, fee = repay − borrow', () => {
  const { sig, tx } = fx('sol-tx-kamino-flash.json');
  const r = classifySolanaTx(tx, { reg, sig });
  assert.equal(r.flash.mint, 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
  assert.equal(r.flash.borrowRaw, '21070512');
  assert.equal(r.flash.feeRaw, '0');
});
