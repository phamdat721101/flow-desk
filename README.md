# Solana Flow Desk

**Who is winning Solana flow, how they trade, and the best route for your size, with the risk shown.**

Solana Flow Desk watches liquid Solana pools through the CoinGecko API and decodes the transactions behind the trades on Solana. It sorts those transactions into flashloan arbitrage, solver/aggregator fills, atomic arbs, direct swaps and failed attempts, and computes each signer's exact profit and loss. Its Route Advisor tells a human or an agent how much it can trade right now, through which venues, and what could go wrong.

> Long Tail hackathon entry, Trading & Financial Markets track. Built from 13 to 15 December 2026. It implements the risk layer of the *LongTail Shield & Alpha Router* design: Shield score, kill switches and SafeClipSize.

![screenshot placeholder](docs/screenshot-dashboard.png)

## How it works

```
CoinGecko Pro ──► ingest (src/ingest.mjs, every 15 s)
  pools → trades     1. discover liquid pools (Solana, Base, Arbitrum, Robinhood)
  token_price        2. poll pool trades → price marks + bot/candidate selection
  /key               3. decode candidate Solana txs on RPC → flow-tape/v1 rows
                     4. re-price fresh unpriced legs; check credits every 30 min
        │
        ▼  in-memory store (24 h window) ── Vercel: Redis snapshot
        │
        ├──► dashboard + /api/v1/*  (humans, curl, any agent)
        │       Route Advisor: Jupiter ladder + Shield + CoinGecko market, holders, CEX spread
        │
        └──► HyperMove flashloan MCP (mcp.overguild.com)
                solana_get_flow_activity_v1  → reads this desk's /api/v1
                solana_decode_flow_tx_v1     ┐ the same decoder and Shield, run inside the MCP
                solana_get_alpha_route_v1    │ worker on its own Solana RPC, Jupiter, Jito and
                solana_quote_order_fill_v1   ┘ (optional) CoinGecko Pro key
```

The desk is the **observer**: it keeps a rolling 24-hour picture of who trades what, and serves it. The MCP is the **agent interface**: it lets any MCP host (Claude Code, Cursor and others) ask the same questions as typed, signed tool calls. A tool either reads the desk's API or runs the desk's logic itself; both paths use the same `flow-tape/v1` schema.

## What it answers

| Question | Where | How |
|---|---|---|
| Who is winning flow right now? | Flow tape, flashloan and solver panels, `GET /api/v1/flows` | Candidate transactions from CoinGecko pool trades are decoded on Solana: Kamino flash borrow and repay, Jupiter and DFlow routing, Jito tips, and the signer's token and SOL deltas. |
| How do they trade? | Trading behaviour, `GET /api/v1/wallets` | Per wallet: trades per hour, buy share, median gap, size, pools, decoded share, and a label with the rule that fired. |
| What is the best route for my size, and is it safe? | Route Advisor, `GET /api/v1/route` | Jupiter quote ladder ($250 to $25k), the mint's authorities and Token-2022 extensions on-chain, holder concentration with pool vaults excluded, CoinGecko pool depth and turnover, a live round-trip edge for the flash cycle, and the Shield score and kill switches. |

## The numbers rules (the track asks whether the numbers are right)

- **Token amounts are raw integers.** P&L comes from `pre/postTokenBalances` and lamports in BigInt.
- **The SOL leg counts fees once.** It is the trader's own lamport change plus the lamports of their token accounts. That folds in wSOL wrap and unwrap and ATA rent, and the fee is not subtracted a second time.
- **The trader is identified, not assumed.** It is the signer whose accounts move. When a relayer pays the fee, the row says so.
- **USD comes from the same transaction where possible.** Each leg is priced with CoinGecko's price for that same transaction, or else the CoinGecko mark nearest the block time. Every priced leg names its source.
- **Missing means `null`, never 0.** Any unpriced leg makes net USD `null`. Totals come as `{value, nPriced, nTotal}`, so the coverage is always visible.
- **Unverified programs are never guessed.** Program IDs are registered only after they are seen in a recorded mainnet transaction (`config/solana-programs.json`). Anything else is listed as an unregistered program, at lower confidence.
- **Failures are counted, not hidden.** A probe counts reverted Kamino transactions, which show how contested flash arbitrage is.

## How the CoinGecko API is used

| Endpoint | Used for |
|---|---|
| `/onchain/networks/{network}/pools` (sort by 24 h volume) | Pool discovery on Solana, Base, Arbitrum and Robinhood. Pools under $50k reserve are dropped, because many top-volume pools hold no liquidity. |
| `/onchain/networks/{network}/pools/{pool}/trades` | The trade feed: side, size, `tx_from_address`, USD prices. These rows select which Solana transactions to decode and price their legs. |
| `/onchain/networks/solana/tokens/{mint}/pools` | Route Advisor market depth, 24 h volume, turnover (wash-trading signal) and pool age. |
| `/onchain/networks/solana/tokens/{mint}/top_holders` | Top-10 holder concentration for the Shield score. Pool addresses are excluded. The public RPC refuses `getTokenLargestAccounts`, which is kept only as a fallback. |
| `/simple/price` | A CEX-aggregated reference price, used for the alpha spread only where one exists. |
| `/key` | Monthly credits. The poller halves its cadence below 25 % remaining. |

Background polling passes through a token bucket (default 15/min, `CG_CALLS_PER_MIN`) and Route Advisor questions through a separate 4/min bucket, because the API bills errors and 429s too. The key stays on the server: the browser never sees it, and logs pass through a redactor. Every screen that shows CoinGecko data says **Data by CoinGecko API**.

## How Solana is used

- `getTransaction` (`jsonParsed`, `maxSupportedTransactionVersion: 1`, which mainnet v1 transactions need) decodes flash loans, routes, tips and signer deltas.
- `getMultipleAccounts` reads mint authorities and Token-2022 extensions: transfer fee, permanent delegate, default frozen state and non-transferable.
- `getSignaturesForAddress` probes Kamino for failed attempts.
- Jupiter's public quote API supplies the route ladder.

The app is read-only: it never signs or sends a transaction.

## Run it

```bash
git clone <repo> && cd solana-flow-desk
cp .env.example .env          # add COINGECKO_API_KEY and set MODE=live; leave MODE=replay to run without a key
npm test                      # fixtures from mainnet; no network needed
npm start                     # http://127.0.0.1:8787
npm run smoke                 # live: one call per provider, prints credits used
```

Node 20 or later. There are no npm dependencies. Replay mode serves recorded mainnet fixtures and labels every screen **REPLAY**.

## API (for agents)

See [`SKILL.md`](SKILL.md). Every response carries `schema`, `mode` and `attribution`.

- `GET /api/v1/overview`
- `GET /api/v1/flows?kind=&role=&minNet=&from=&to=&limit=&offset=`
- `GET /api/v1/trades?network=`
- `GET /api/v1/wallets?network=&label=`
- `GET /api/v1/wallets/{address}`
- `GET /api/v1/route?in=<mint>&out=<mint>&sizeUsd=`
- `GET /api/v1/health`

## Working with the HyperMove flashloan MCP

Code: [`src/lib/mcp/flashloan/`](https://github.com/phamdat721101/hypermove/tree/main/src/lib/mcp/flashloan) in the HyperMove repo (`solana.ts`, `solana-decode.ts`, `solana-flowdesk.ts`, `coingecko.ts`); tests in `tests/flashloan-solana.test.ts` and `tests/flashloan-coingecko.test.ts`. Connect any MCP client to `https://mcp.overguild.com` (or `/api/mcp/flashloan`); no key or account is needed. The tool catalog with every endpoint is in the HyperMove README, section *Tool catalog*.

### Which tool maps to which part of this desk

| MCP tool | Desk equivalent | Data path |
|---|---|---|
| `solana_decode_flow_tx_v1` | decoder in `src/classify/solanaTx.mjs` | Runs in the MCP. Parity-tested on the same mainnet fixtures. Prices recent blocks from Jupiter; with a CoinGecko key, prices blocks up to 24 h old from the matching CoinGecko trade, as the desk does |
| `solana_get_alpha_route_v1` | `GET /api/v1/route` (Route Advisor) | Runs in the MCP. With a CoinGecko key it adds the desk's market context (pools, turnover, pool age, 1%-of-volume size cap), top-10 holders from `top_holders` and the CEX spread from `/simple/price` |
| `solana_quote_order_fill_v1` | (MCP only) | Runs in the MCP. When the Flow Desk flag is on, its competition block counts this desk's solver fills on the pair in the last hour |
| `solana_get_flow_activity_v1` | `GET /api/v1/overview`, `/flows`, `/wallets`, `/wallets/{address}` | Reads this desk. Keeps `mode` (live or replay) and `attribution`; replay adds a `RECORDED_DATA` warning |

### Connect a desk to an MCP worker

On the MCP worker (`services/flashloan/.env` in the HyperMove repo):

```dotenv
FLASHLOAN_SOLANA_V1=true                 # the three Solana tools
FLASHLOAN_SOLANA_RPC_URL=<solana rpc>
FLASHLOAN_SOLANA_FLOWDESK_V1=true        # lists solana_get_flow_activity_v1
FLASHLOAN_SOLANA_FLOWDESK_URL=https://solana-flow-desk.vercel.app/   # origin only: https, no path or query
FLASHLOAN_COINGECKO_API_KEY=<pro key>    # optional; CoinGecko enrichment in the MCP itself
FLASHLOAN_COINGECKO_PER_MIN=20
```

### Sharing one CoinGecko plan

Each process has its own bucket and they do not coordinate, so plan the combined rate:

| Consumer | Default cap | Typical use |
|---|---|---|
| Desk daemon (`CG_CALLS_PER_MIN`) | 15/min | about 6.5/min, about 280k credits a month 24/7 |
| Desk Route Advisor (Vercel function) | 4/min per instance | on demand |
| MCP worker (`FLASHLOAN_COINGECKO_PER_MIN`) | 20/min | on demand; a route call uses at most 5 credits (pools, holders, coin id, price, token prices), cached for 10 s–1 h |

On a 500k-credit plan, give the MCP its own key or a lower cap. Reading the desk through `solana_get_flow_activity_v1` costs no CoinGecko credits.

### Status

The public endpoint serves the three Solana tools (commit `6ce138a`, deployed 2026-12-13). `solana_get_flow_activity_v1` stays unlisted until a deployment sets the Flow Desk flag. The MCP's own CoinGecko enrichment is on `main` and goes live when the worker is redeployed with a key; until then the MCP's native tools use Solana RPC, Jupiter and Jito only.

## Deploy on Vercel (live)

The same code runs on Vercel as two parts:

```
daemon "ingest"  (vercel.json "daemons", Dockerfile → node src/daemon.mjs, 1 instance in iad1)
   the live poller from src/ingest.mjs, unchanged; every 60 s it publishes a redacted, gzipped
   snapshot of the 24 h window to Redis, and restores from it after a restart or rollout
        │
        ▼  Upstash Redis REST (KV_REST_API_URL / KV_REST_API_TOKEN), plain fetch, no npm dependency
        ▲
function api/index.mjs   dashboard + /api/v1/*, using the same handler as the local server (src/app.mjs);
   re-reads the snapshot only when it changed and runs Route Advisor per request on its own 4/min CoinGecko budget
```

When Redis has no snapshot newer than 4 minutes, the function runs the same poller itself (`source: "direct"` in `/api/v1/health`): data stays live, but totals cover only what that instance has fetched, and the dashboard says so. Each function instance then uses its own CoinGecko budget (`CG_CALLS_PER_MIN`). Only when CoinGecko is unreachable too does it serve the recorded replay with `mode: "replay"`. It never shows recorded data as live.

Redis bandwidth is the limit to watch. Snapshots are capped at 512 KiB a minute (about 23 GB a month of writes, plus reads while someone is viewing), so the oldest flows are trimmed first; `/api/v1/health` reports how many in `snapshot.trimmed`. `/api/v1/health` reports the snapshot age and the daemon's provider and credit stats.

Production env vars (set in Vercel, never in files):

| Variable | Used by | Notes |
|---|---|---|
| `COINGECKO_API_KEY` | daemon, function | Add as a Sensitive variable. The daemon refuses to start without it. |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | daemon, function | Created by the Upstash for Redis integration |
| `CG_CALLS_PER_MIN` | daemon, function | Optional cap (default 15). The schedule uses about 6.5/min, about 280k credits a month when the daemon runs 24/7. Lower it for a small plan. |
| `SOLANA_RPC_URL` | daemon, function | Optional; defaults to public mainnet-beta |

Vercel Daemons are in public beta. They run only for production deployments, and Hobby plans have monthly CPU and memory quotas. `.vercelignore` and `.dockerignore` keep `.env` and `state/` out of uploads and the image.

## Limits, stated plainly

- Flows are a **sample**: transactions that touch the watched pools, decoded at no more than 1 RPC call per second on the public endpoint.
- Base, Arbitrum and Robinhood show CoinGecko trade data only, with no transaction decode.
- The Kamino flash-loan fee is not modelled. A positive live cycle edge is therefore reported as *unverified*, never as profitable.
- Not financial advice.

## Attribution

Market and trade data by [CoinGecko API](https://www.coingecko.com/en/api). Quotes by Jupiter. Chain data from Solana RPC.
