import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shieldScore, mintChecks } from '../src/route.mjs';
import { impactBps, parseJupiterQuote } from '../src/sources/jupiter.mjs';
import { sumPriced } from '../src/store.mjs';
import { readFileSync } from 'node:fs';
const fx = f => JSON.parse(readFileSync(new URL(`../fixtures/${f}`, import.meta.url)));
const clean = { mintAuthorityRevoked: true, freezeAuthorityRevoked: true, permanentDelegateNone: true, transferFeeBps: 0, nonTransferable: false, defaultFrozen: false };
const base = { top10Pct: 10, turnover: 1, poolAgeH: 1000, impact1kBps: 5, safeClipUsd: 5000, sizeUsd: 1000, maxTradeUsd: 25000 };

test('clean mint scores 100 SAFE', () => { const s = shieldScore(clean, base); assert.equal(s.score, 100); assert.equal(s.grade, 'SAFE'); });
test('freeze authority triggers the honeypot kill switch', () => {
  const s = shieldScore({ ...clean, freezeAuthorityRevoked: false }, base); assert.equal(s.grade, 'BLOCKED'); assert.deepEqual(s.kills, ['KILL_HONEYPOT_AUTHORITY']);
});
test('transfer fee > 5% kills; illiquid and policy kills fire', () => {
  assert.ok(shieldScore({ ...clean, transferFeeBps: 600 }, base).kills.includes('KILL_HONEYPOT_AUTHORITY'));
  assert.ok(shieldScore(clean, { ...base, safeClipUsd: 50 }).kills.includes('KILL_ILLIQUID_TRAP'));
  assert.ok(shieldScore(clean, { ...base, sizeUsd: 30000 }).kills.includes('KILL_POLICY_BREACH'));
});
test('wash turnover and missing holders: penalty and coverage note, no fake number', () => {
  const s = shieldScore(clean, { ...base, turnover: 80, top10Pct: null });
  assert.equal(s.score, 80); assert.equal(s.washTradingFlag, true); assert.ok(s.notes.some(n => n.includes('top-10')));
});
test('unreadable mint is blocked, not scored', () => { assert.equal(shieldScore(null, base).grade, 'BLOCKED'); });
test('Token-2022 mint with transfer fee and permanent delegate parses', () => {
  const c = mintChecks({ owner: 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb', data: { parsed: { type: 'mint', info: { decimals: 8, supply: '100', mintAuthority: 'x', freezeAuthority: null,
    extensions: [{ extension: 'transferFeeConfig', state: { newerTransferFee: { transferFeeBasisPoints: 150 } } }, { extension: 'permanentDelegate', state: { delegate: 'D' } }] } } } });
  assert.equal(c.tokenProgram, 'Token-2022'); assert.equal(c.transferFeeBps, 150); assert.equal(c.permanentDelegateNone, false); assert.equal(c.mintAuthorityRevoked, false);
});
test('ladder impact uses BigInt ratio against the $250 clip (real Jupiter quotes)', () => {
  const a = parseJupiterQuote(fx('jup-quote-usdc-sol-250.json'), 1), b = parseJupiterQuote(fx('jup-quote-usdc-sol-25000.json'), 1);
  assert.equal(impactBps(a, a), 0); assert.ok(impactBps(a, b) >= 0 && impactBps(a, b) < 50);
});
test('sumPriced never turns null into 0', () => { assert.deepEqual(sumPriced([null, 5]), { value: 5, nPriced: 1, nTotal: 2 }); assert.deepEqual(sumPriced([null]), { value: null, nPriced: 0, nTotal: 1 }); });

test('holder share comes from CoinGecko top_holders with pool addresses excluded', async () => {
  const { createRouteAdvisor } = await import('../src/route.mjs');
  const holders = [{ address: 'POOL1', percentage: '40' }, ...Array.from({ length: 12 }, (_, i) => ({ address: `W${i}`, percentage: '2' }))];
  const cg = { topHolders: async () => ({ data: { attributes: { holders } } }) };
  const adv = createRouteAdvisor({ cg, rpc: {}, jup: {}, store: {}, watch: { routeCacheSec: 45, maxTradeUsd: 25000 } });
  const r = await adv._holderShare('MINT', 0n, new Set(['POOL1']));
  assert.equal(r.pct, 20); assert.match(r.why, /1 pool address excluded/);
});
