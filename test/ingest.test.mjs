import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createIngest } from '../src/ingest.mjs';
import { createStore } from '../src/store.mjs';
import { loadRegistry } from '../src/classify/solanaTx.mjs';

const watch = { networks: { solana: { pools: 3, tradesEverySec: 60, decode: true }, base: { pools: 1, tradesEverySec: 300, decode: false } },
  discoveryEverySec: 900, minReserveUsd: 0, minTradeUsd: 0, candidateMinUsd: 5000, decodeQueueMax: 10, kaminoProbeEverySec: 1e9, keyCheckEverySec: 1e9, lowCreditShare: 0.25 };
const pool = (net, a) => ({ id: `${net}_${a}`, attributes: { address: a, name: a, reserve_in_usd: '100000', volume_usd: { h24: '1' } }, relationships: { dex: { data: { id: 'x' } } } });

test('a budget refusal mid-poll does not re-poll finished pools, and every network gets discovered', async () => {
  let t = 0, budget = 4; const calls = [];
  const take = () => { if (budget-- <= 0) throw Object.assign(new Error('budget'), { code: 'BUDGET' }); };
  const cg = {
    key: async () => ({}),
    topPools: async net => { take(); calls.push(`disc:${net}`); return { data: net === 'solana' ? [pool(net, 'A'), pool(net, 'B'), pool(net, 'C')] : [pool(net, 'E')] }; },
    poolTrades: async (net, p) => { take(); calls.push(`trades:${p}`); return { data: [] }; },
  };
  const store = createStore({ now: () => t });
  const ing = createIngest({ cg, rpc: { getSignaturesForAddress: async () => [], cached: () => null }, store, reg: loadRegistry(), watch, bucket: { setScale() {} }, now: () => t, log() {} });
  await ing.tick();                       // budget 4: disc solana, disc base, trades A, trades B, then refused
  assert.deepEqual(calls, ['disc:solana', 'disc:base', 'trades:A', 'trades:B']);
  budget = 2; t += 15_000; await ing.tick(); // next tick: only C and E remain due
  assert.deepEqual(calls.slice(4), ['trades:C', 'trades:E']);
  budget = 5; t += 15_000; await ing.tick(); // nothing due yet (60 s / 300 s cadence)
  assert.equal(calls.length, 6);
});
