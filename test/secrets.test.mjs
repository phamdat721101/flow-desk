// Fails if anything in the repo (or the page served to browsers) could carry a provider key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { makeRedactor } from '../src/redact.mjs';

const root = new URL('..', import.meta.url).pathname;
const tracked = () => execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean);

test('no CoinGecko-style key or env key value in any committable file', () => {
  const envKey = process.env.COINGECKO_API_KEY?.trim();
  const hits = [];
  for (const f of tracked()) {
    const text = readFileSync(root + f, 'utf8');
    if (/CG-[A-Za-z0-9]{20,}/.test(text)) hits.push(`${f}: CG- pattern`);
    if (envKey && envKey.length >= 8 && text.includes(envKey)) hits.push(`${f}: literal env key`);
    if (/x[-_]cg[-_]pro[-_]api[-_]key\s*[:=]\s*["']?[A-Za-z0-9-]{12,}/i.test(text)) hits.push(`${f}: header with value`);
  }
  assert.deepEqual(hits, []);
});

test('.env is ignored and .env.example has no value', () => {
  assert.match(readFileSync(root + '.gitignore', 'utf8'), /^\.env$/m);
  assert.match(readFileSync(root + '.env.example', 'utf8'), /^COINGECKO_API_KEY=$/m);
});

test('redactor removes literal key, CG- tokens and header values', () => {
  const r = makeRedactor(['abcd1234efgh']);
  const fake = 'CG' + '-' + 'A'.repeat(22); // built at runtime so the repo scan above stays strict
  const out = r(`key abcd1234efgh ${fake} x-cg-pro-api-key: zzz`);
  assert.ok(!out.includes('abcd1234efgh') && !out.includes(fake) && !out.includes('zzz'));
});
