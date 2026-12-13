# Solana Flow Desk

**Who is winning Solana flow, how they trade, and the best route for your size, with the risk shown.**

Solana Flow Desk watches liquid Solana pools through the CoinGecko API and decodes the transactions behind the trades on Solana. It sorts those transactions into flashloan arbitrage, solver/aggregator fills, atomic arbs, direct swaps and failed attempts, and computes each signer's exact profit and loss. Its Route Advisor tells a human or an agent how much it can trade right now, through which venues, and what could go wrong.

> Long Tail hackathon entry, Trading & Financial Markets track. Built from 13 to 15 December 2026. It implements the risk layer of the *LongTail Shield & Alpha Router* design: Shield score, kill switches and SafeClipSize.

![screenshot placeholder](docs/screenshot-dashboard.png)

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

## Deploy on Vercel (live)

The same code runs on Vercel as two parts:

```
daemon "ingest"  (vercel.json "daemons", Dockerfile → node src/daemon.mjs, 1 instance in iad1)
   the live poller from src/ingest.mjs, unchanged; every 15 s it publishes a redacted, gzipped
   snapshot of the 24 h window to Redis, and restores from it after a restart or rollout
        │
        ▼  Upstash Redis REST (KV_REST_API_URL / KV_REST_API_TOKEN), plain fetch, no npm dependency
        ▲
function api/index.mjs   dashboard + /api/v1/*, using the same handler as the local server (src/app.mjs);
   reads the snapshot at most every 5 s and runs Route Advisor per request on its own 4/min CoinGecko budget
```

With no snapshot, or no Redis, the function serves the recorded replay with `mode: "replay"`. It never shows recorded data as live. `/api/v1/health` reports the snapshot age and the daemon's provider and credit stats.

Production env vars (set in Vercel, never in files):

| Variable | Used by | Notes |
|---|---|---|
| `COINGECKO_API_KEY` | daemon, function | Add as a Sensitive variable. The daemon refuses to start without it. |
| `KV_REST_API_URL`, `KV_REST_API_TOKEN` | daemon, function | Created by the Upstash for Redis integration |
| `CG_CALLS_PER_MIN` | daemon | Optional cap (default 15). The schedule uses about 6.5/min, about 280k credits a month when the daemon runs 24/7. Lower it for a small plan. |
| `SOLANA_RPC_URL` | daemon, function | Optional; defaults to public mainnet-beta |

Vercel Daemons are in public beta. They run only for production deployments, and Hobby plans have monthly CPU and memory quotas. `.vercelignore` and `.dockerignore` keep `.env` and `state/` out of uploads and the image.

## Agents: HyperMove flashloan MCP

The Solana Flow Desk logic is also served as MCP tools in the HyperMove flashloan MCP: **https://github.com/phamdat721101/hypermove** (code in [`src/lib/mcp/flashloan/`](https://github.com/phamdat721101/hypermove/tree/main/src/lib/mcp/flashloan), tests in `tests/flashloan-solana.test.ts`). Any MCP host (Claude Code, Cursor and others) can call these four read-only tools:

| Tool | What it returns |
|---|---|
| `solana_decode_flow_tx_v1` | One transaction as a `flow-tape/v1` record (the same decoder as this repo, parity-tested on the same fixtures) |
| `solana_get_alpha_route_v1` | Jupiter quote ladder, Shield checks, round-trip edge and verdict, signed for 30 s |
| `solana_quote_order_fill_v1` | Solver fill quote for one order: surplus after Token-2022 fees; base, priority, Jito-tip and flash costs; inventory vs Kamino flash funding; verdict. Signed for 20 s |
| `solana_get_flow_activity_v1` | This desk's flows and wallet labels, read from its `/api/v1` (with `mode` and attribution kept) |

The public endpoint `https://mcp.overguild.com/api/mcp/flashloan` serves the first three tools now (commit `6ce138a`, deployed 2026-12-13); connect any MCP client to it, no key needed. `solana_get_flow_activity_v1` is behind a separate flag (`FLASHLOAN_SOLANA_FLOWDESK_V1`) and is enabled only on deployments that run this desk. The MCP's native tools use Solana RPC, Jupiter and Jito data only; CoinGecko-derived numbers reach agents only through `solana_get_flow_activity_v1` from this desk.

## Limits, stated plainly

- Flows are a **sample**: transactions that touch the watched pools, decoded at no more than 1 RPC call per second on the public endpoint.
- Base, Arbitrum and Robinhood show CoinGecko trade data only, with no transaction decode.
- The Kamino flash-loan fee is not modelled. A positive live cycle edge is therefore reported as *unverified*, never as profitable.
- Not financial advice.

## Attribution

Market and trade data by [CoinGecko API](https://www.coingecko.com/en/api). Quotes by Jupiter. Chain data from Solana RPC.
