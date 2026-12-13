import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePools, parseTrades, createCoinGecko } from '../src/sources/coingecko.mjs';
import { Bucket } from '../src/budget.mjs';
const fx = f => JSON.parse(readFileSync(new URL(`../fixtures/${f}`, import.meta.url)));

test('parsePools strips network prefixes and keeps reserve as a number or null', () => {
  const pools = parsePools(fx('cg-solana-top-pools.json'), 'solana', 1);
  assert.equal(pools[0].pool, 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE');
  assert.equal(pools[0].dex, 'orca');
  assert.equal(pools[0].base.symbol, 'SOL');
  assert.ok(pools.every(p => p.reserveUsd === null || Number.isFinite(p.reserveUsd)));
});

test('parseTrades keeps decimal strings and signer address', () => {
  const t = parseTrades(fx('cg-solusdc-orca-trades.json'), 'solana', 'Czfq', 'orca', 1);
  assert.equal(t.length, 300);
  assert.equal(typeof t[0].fromAmt, 'string');
  assert.match(t[0].trader, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
  assert.ok(['buy', 'sell'].includes(t[0].side));
});

test('client refuses without key and when the bucket is empty, without calling fetch', async () => {
  let calls = 0; const fetcher = async () => { calls++; return { ok: true, json: async () => ({}) }; };
  await assert.rejects(createCoinGecko({ key: null, bucket: new Bucket({ perMin: 10 }), fetcher }).key(), { code: 'NO_KEY' });
  const b = new Bucket({ perMin: 1, burst: 1 }); b.take();
  await assert.rejects(createCoinGecko({ key: 'k', bucket: b, fetcher }).key(), { code: 'BUDGET' });
  assert.equal(calls, 0);
});
