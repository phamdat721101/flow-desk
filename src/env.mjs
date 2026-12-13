// Minimal .env loader (no dependency). Real process env wins over the file.
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

export function loadEnv(file = resolve(import.meta.dirname, '..', '.env')) {
  if (!existsSync(file)) return;
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || m[1] in process.env) continue;
    process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

export function config(env = process.env) {
  const mode = env.MODE === 'live' ? 'live' : 'replay';
  return {
    mode,
    port: Number(env.PORT) || 8787,
    coingeckoKey: env.COINGECKO_API_KEY?.trim() || null,
    solanaRpc: env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com',
    cgPerMin: Math.max(1, Math.min(500, Number(env.CG_CALLS_PER_MIN) || 15)),
    engineStateUrl: env.ENGINE_STATE_URL || null,
  };
}
