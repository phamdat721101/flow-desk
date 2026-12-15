import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createStore } from '../src/store.mjs';
import { loadRegistry } from '../src/classify/solanaTx.mjs';
import { seedReplay } from '../src/replay.mjs';
import { makeRedactor } from '../src/redact.mjs';
import { serialize, decode, hydrate, redisFromEnv, SNAPSHOT_KEY } from '../src/snapshot.mjs';

const watch = JSON.parse(readFileSync(new URL('../config/watch.json', import.meta.url)));
function replayStore() { const s = createStore(); seedReplay({ store: s, reg: loadRegistry(), watch }); return s; }

test('snapshot round trip keeps flows, trades, pools, marks and status; hydrate replaces old contents', () => {
  const a = replayStore();
  const b = createStore(); b.flows.set('stale', { id: 'stale' });
  hydrate(b, decode(serialize(a)));
  assert.equal(b.flows.has('stale'), false);
  for (const k of ['flows', 'trades', 'pools', 'marks', 'netStatus']) assert.equal(b[k].size, a[k].size, k);
  assert.deepEqual([...b.flows.values()], [...a.flows.values()]);
  const t = [...a.trades.values()][0];
  assert.deepEqual(b.tradesOfTx(t.txHash).map(x => x.id).sort(), a.tradesOfTx(t.txHash).map(x => x.id).sort());
});

test('snapshot is redacted and versioned', () => {
  const fakeKey = ['CG', 'abcdefghijklmnopqrst'].join('-'); // built at runtime: no key-shaped literal in the repo
  const s = createStore(); s.log(`upstream said ${fakeKey} and token sekret-token-123`);
  const snap = decode(serialize(s, { redact: makeRedactor(['sekret-token-123']) }));
  assert.equal(JSON.stringify(snap).includes(fakeKey), false);
  assert.equal(JSON.stringify(snap).includes('sekret-token-123'), false);
  assert.throws(() => decode(Buffer.from(JSON.stringify({ v: 2 })).toString('base64')));
});

test('redisFromEnv: off without env, https only, Upstash REST command bodies', async () => {
  assert.equal(redisFromEnv({}), null);
  assert.throws(() => redisFromEnv({ KV_REST_API_URL: 'http://x.example', KV_REST_API_TOKEN: 't' }));
  const calls = [];
  const r = redisFromEnv({ KV_REST_API_URL: 'https://kv.example', KV_REST_API_TOKEN: 'tok' }, async (url, init) => { calls.push({ url: String(url), init }); return Response.json({ result: 'OK' }); });
  await r.set('k', 'v');
  assert.equal(calls[0].init.headers.authorization, 'Bearer tok');
  assert.deepEqual(JSON.parse(calls[0].init.body), ['SET', 'k', 'v']);
  const bad = redisFromEnv({ KV_REST_API_URL: 'https://kv.example', KV_REST_API_TOKEN: 'tok' }, async () => Response.json({ error: 'WRONGPASS' }, { status: 401 }));
  await assert.rejects(bad.get('k'), /HTTP 401 WRONGPASS/);
});

test('Vercel function serves the live snapshot from Redis (mode live) through the shared handler', async () => {
  const enc = serialize(replayStore(), { health: { uptimeSec: 42 } });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://kv.example')) { const [cmd, key] = JSON.parse(init.body); return Response.json({ result: cmd === 'GET' && key === SNAPSHOT_KEY ? enc : null }); }
    return realFetch(url, init);
  };
  process.env.KV_REST_API_URL = 'https://kv.example'; process.env.KV_REST_API_TOKEN = 'tok';
  const { default: handler } = await import('../api/index.mjs');
  const server = createServer(handler); await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const ov = await (await realFetch(`${base}/api/v1/overview`)).json();
    assert.equal(ov.mode, 'live'); assert.equal(ov.flows.total, 8);
    const h = await (await realFetch(`${base}/api/v1/health`)).json();
    assert.equal(h.snapshot.mode, 'live'); assert.equal(h.daemon.uptimeSec, 42);
    assert.equal((await realFetch(`${base}/`)).status, 200);
  } finally { server.close(); globalThis.fetch = realFetch; }
});

test('trimmed snapshot: only recent raw trades, full 24 h stats per network, and hydrate carries the stats', () => {
  const a = replayStore();
  const newest = Math.max(...[...a.trades.values()].map(t => Date.parse(t.blockTime)));
  const snap = decode(serialize(a, { publishedAt: newest, tradeWindowMs: 60_000 }));
  assert.ok(snap.trades.length < a.trades.size, 'older trades dropped');
  assert.ok(snap.trades.every(t => Date.parse(t.blockTime) >= newest - 60_000));
  const solDay = [...a.trades.values()].filter(t => t.network === 'solana' && Date.parse(t.blockTime) >= newest - 86_400_000);
  assert.equal(snap.tradeStats.solana.trades, solDay.length);
  assert.equal(snap.tradeStats.solana.traders, new Set(solDay.map(t => t.trader)).size);
  const b = createStore(); hydrate(b, snap);
  assert.deepEqual(b.tradeStats, snap.tradeStats);
  hydrate(b, decode(serialize(a)));
  assert.equal(b.tradeStats, null, 'an untrimmed snapshot clears stale stats');
});

test('maxBytes drops the oldest flows until the snapshot fits, and records how many', () => {
  const a = replayStore();
  const publishedAt = Date.now(); // pinned: the timestamp alone changes the gzip size by a few bytes
  const full = serialize(a, { publishedAt });
  const enc = serialize(a, { publishedAt, maxBytes: full.length - 1 });
  assert.ok(enc.length <= full.length - 1);
  const snap = decode(enc);
  assert.ok(snap.flows.length < a.flows.size);
  assert.equal(snap.trimmed.flows, a.flows.size - snap.flows.length);
  const newest = [...a.flows.values()].map(f => f.blockTime ?? '').sort().at(-1);
  assert.ok(snap.flows.some(f => (f.blockTime ?? '') === newest), 'newest flow kept');
  assert.throws(() => serialize(a, { maxBytes: 10 }), /even without flows/);
});

test('Vercel function polls CoinGecko itself when Redis is blocked, and falls back to labelled replay when both fail', async () => {
  const fx = f => JSON.parse(readFileSync(new URL(`../fixtures/${f}`, import.meta.url)));
  const realFetch = globalThis.fetch, saved = { ...process.env };
  let cgUp = true, redisCalls = 0;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    if (u.startsWith('https://kv.example')) { redisCalls++; return Response.json({ error: 'ERR plan limits' }, { status: 403 }); }
    if (u.startsWith('https://pro-api.coingecko.com')) {
      if (!cgUp) return Response.json({ error: 'down' }, { status: 500 });
      if (u.includes('/trades')) return Response.json(u.includes('/solana/') ? fx('cg-solusdc-orca-trades.json') : { data: [] });
      if (u.includes('/pools')) return Response.json(fx('cg-solana-top-pools.json'));
      return Response.json({});
    }
    if (u.startsWith('http://127.0.0.1')) return realFetch(url, init);
    return Response.json({ error: { code: -1, message: 'offline test' } });
  };
  Object.assign(process.env, { KV_REST_API_URL: 'https://kv.example', KV_REST_API_TOKEN: 'tok', COINGECKO_API_KEY: 'test-key' });
  const read = async (tag, path) => {
    const { default: handler } = await import(`../api/index.mjs?${tag}`);
    const server = createServer(handler); await new Promise(r => server.listen(0, '127.0.0.1', r));
    try { return [await (await realFetch(`http://127.0.0.1:${server.address().port}${path}`)).json(), await (await realFetch(`http://127.0.0.1:${server.address().port}/api/v1/health`)).json()]; }
    finally { server.close(); }
  };
  try {
    const [live, h] = await read('direct', '/api/v1/overview');
    assert.equal(live.mode, 'live'); assert.match(live.notice, /history store is unavailable/);
    assert.ok(live.networks.find(n => n.id === 'solana').watchedPools.length > 0);
    assert.equal(h.source, 'direct'); assert.match(h.snapshot.lastError, /403/); assert.ok(h.daemon.coingecko.ok > 0);
    assert.equal(redisCalls, 1, 'a failed Redis is not asked again within the retry window');
    cgUp = false;
    const [replay, hr] = await read('replay', '/api/v1/overview');
    assert.equal(replay.mode, 'replay'); assert.equal(hr.source, 'replay'); assert.match(replay.notice, /unreachable/);
  } finally { globalThis.fetch = realFetch; for (const k of ['KV_REST_API_URL', 'KV_REST_API_TOKEN', 'COINGECKO_API_KEY']) { if (k in saved) process.env[k] = saved[k]; else delete process.env[k]; } }
});
