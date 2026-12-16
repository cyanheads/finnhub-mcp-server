<div align="center">
  <h1>@cyanheads/finnhub-mcp-server</h1>
  <p><b>Real-time US-equity quotes, company fundamentals, earnings, insider activity, analyst trends, and financial news via Finnhub. STDIO or Streamable HTTP.</b>
  <div>7 Tools • 2 Resources</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.2.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/finnhub-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/finnhub-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/finnhub-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.0.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/finnhub-mcp-server/releases/latest/download/finnhub-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22finnhub-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Ffinnhub-mcp-server%22%5D%2C%22env%22%3A%7B%22FINNHUB_API_KEY%22%3A%22your-api-key%22%7D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

---

## Overview

Real-time US stock data from Finnhub: quotes, company fundamentals, earnings, insider activity, analyst recommendations, and financial news. Look up a company by name, then pull live pricing, valuation, filings-derived insider trades, or news for it.

Ticker inputs are trimmed and uppercased; punctuation such as `BRK.B` is preserved, and comma-separated tickers are rejected with `multiple_symbols` whenever the active mode sends `symbol` upstream. Earnings calendar filters may be omitted or blank for market-wide results; earnings history, company news, and insider activity require a nonblank symbol. Search queries must be nonblank and retain their original spelling (including surrounding spaces); market news ignores `symbol` (and other unused mode-specific filters emit a notice without failing the call).

### Tools

| Tool | Description |
|:---|:---|
| `finnhub_search_symbols` | Resolve a company name or ticker, optionally within one exchange. Exact ticker matches rank first. |
| `finnhub_get_quote` | Real-time price quote for one US symbol, paired with exchange-date market-status freshness (`priceIsLive` is true only when open and the quote shares the exchange calendar date), including the returned session and named holiday. |
| `finnhub_get_company` | Get a company profile, headline fundamentals (including `pb`), and distinct peers grouped by sub-industry, industry, or sector (excluding the queried symbol). |
| `finnhub_get_earnings` | Get quarterly EPS surprises (`basis: "not stated by Finnhub"`) or a date-window calendar of releases (`basis: "adjusted (non-GAAP)"`) with estimates and reported actuals where available. |
| `finnhub_get_news` | Financial news in two modes: recent articles for one symbol over a UTC date range (`company`), or broad market headlines by category (`market`). |
| `finnhub_get_recommendations` | Analyst recommendation trends for one US symbol — strong-buy / buy / hold / sell / strong-sell counts per month, newest first, with `offset` pagination. |
| `finnhub_get_insider_activity` | Insider transactions (Form 4/5 filing rows by `transactionDate`) and monthly insider sentiment (`change`, `mspr`, and `monthsWithoutData`) for one US symbol. |

### Resources

| Resource | Description |
|:---|:---|
| `finnhub://news-categories` | The four valid market-news categories (`general`, `forex`, `crypto`, `merger`) with one-line descriptions. |
| `skill://finnhub-guide/SKILL.md` | Agent guide for company and earnings briefings, security identity, quote freshness, accounting basis, insider activity, and coverage gaps. |

The news-category reference mirrors the `category` enum on `finnhub_get_news`. The [finnhub guide](./skills/finnhub-guide/SKILL.md) also ships with plugin installs, npm, Docker, and the desktop bundle.

## Capability reference

### `finnhub_search_symbols` <sub>tool</sub>

- Search by company name or ticker fragment with a nonblank `query` (1–20 characters; whitespace-only queries are rejected with an example, and nonblank queries are forwarded verbatim without trimming).
- `limit` defaults to 10 with a 250-row cap; larger values are clamped with a notice unless `FINNHUB_CLAMP_LIMITS=false` (`limit_exceeded`). Pass `nextOffset` as `offset` with the same query to continue.
- Exact `symbol` or `displaySymbol` matches rank first, ignoring case and retaining Finnhub's order among ties. Likely-US common stocks lead the remaining results. `isLikelyUS` describes symbol format. Endpoint coverage varies by security.
- Supply `exchange: "US"` for US listings. An omitted or blank exchange searches globally. An empty filtered search names the applied exchange and suggests `US` or omitting `exchange`. A name search within one exchange can miss an ADR that a ticker search finds.

---

### `finnhub_get_quote` <sub>tool</sub>

- Requires a single `symbol`; returns current price, change, session open/high/low, previous close, and an ISO 8601 quote time, keeping full numeric precision in text (no 2-decimal rounding).
- `priceIsLive` is `true` only when `marketOpen` is `true` and the quote timestamp falls on the same calendar date as Finnhub's market-status timestamp in its reported timezone. `current` is never labeled a prior close — closed markets show the last trade with the market closed, and earlier-day trades during open hours set `priceIsLive: false`.
- `marketOpen`, `session` (accepting any non-empty label such as `overnight`), and `holiday` are nullable when market status is unavailable or malformed while open. Unknown ticker → `symbol_not_found`; international or paid-only symbol → `not_us_or_paid`; comma-separated input → `multiple_symbols`.

---

### `finnhub_get_company` <sub>tool</sub>

- Requires a single `symbol` and returns the profile (including Finnhub's returned `profile.ticker`), nullable headline fundamentals (including `fundamentals.symbol` and `fundamentals.pb` from `metric.pb`, with no annual/quarterly fallback), and distinct peers with the queried symbol excluded (keeping related listings such as `BRK.A` when querying `BRK.B`). Set `peerGrouping` to `subIndustry` (default), `industry`, or `sector`.
- When Finnhub returns a different ticker than queried (for example, `BRK.A` for `BRK.B` or `7203.T` for `TM`), a deduplicated `notice` flags that per-share figures and currency belong to the returned listing. Finnhub does not state the accounting basis for `epsTTM` or `peTTM`, and values can differ from earnings history.
- Failed metrics or peers appear in `partial`, render as `Lookup failed` (distinct from `Not available` for null metrics and `None` for empty peers), and emit a per-leg retryability notice. The profile determines `symbol_not_found` and `not_us_or_paid` errors. Non-empty `weburl` and `logo` render as Markdown link/image when `http(s)`.

---

### `finnhub_get_earnings` <sub>tool</sub>

- Returns top-level `basis`: `adjusted (non-GAAP)` in `calendar` mode and `not stated by Finnhub` in `history` mode. Echoes effective filters (`symbol`, `from`, `to`) in enrichment and emits a field-only notice when unused mode-specific filters are supplied.
- `history` requires a single `symbol` and returns available quarters of EPS actuals, estimates, and full-precision surprises with nullable `symbol` per row (default `limit` 50, uncapped, with `offset`/`nextOffset`). History depth depends on the Finnhub plan (free tier: 4 quarters). `period` is Finnhub's reported period date, not necessarily the fiscal end or announcement date.
- `calendar` accepts an optional single `symbol` and inclusive UTC dates (`YYYY-MM-DD`, default today through 14 days ahead). Recently reported releases can include EPS and revenue actuals alongside estimates. Report times include `bmo` (before open), `dmh` (during market hours), and `amc` (after close). Pages default to 50 with a 1,500-row cap (clamped unless `FINNHUB_CLAMP_LIMITS=false`). At 1,500 fetched rows, Finnhub may have omitted earlier releases; windows starting more than 1 UTC calendar month back with no older row warn about the free-plan span and point to `history`.

---

### `finnhub_get_news` <sub>tool</sub>

- `company` requires a single `symbol` and accepts inclusive UTC dates (`YYYY-MM-DD`, default last 7 days). Articles are filtered strictly to the requested UTC dates (excluding next-day midnight bleed). `market` uses `category`: `general`, `forex`, `crypto`, or `merger` (see `finnhub://news-categories`) and ignores `symbol`.
- Returns plain-text headlines and summaries (separating HTML table cells with ` | ` and preserving `<pre>` whitespace), source, ISO 8601 timestamp, and URL, newest first. Both modes support `offset`/`nextOffset`, default to `limit` 15, and cap at 250 (clamped unless `FINNHUB_CLAMP_LIMITS=false`).
- Finnhub can omit older company-news articles even below 250 results; windows starting more than 12 UTC calendar months back with no older retained row warn about the free-plan span. Echoes effective filters (`symbol`, `from`, `to`, `category`) and emits a field-only notice for unused mode-specific filters.

---

### `finnhub_get_recommendations` <sub>tool</sub>

- Per-month strong-buy / buy / hold / sell / strong-sell counts with nullable returned row `symbol`, newest first with deterministic tie-breakers; history depth depends on Finnhub coverage.
- `limit` accepts any positive integer (default 12, uncapped), with `offset`/`nextOffset` pagination. Emits a substitution notice if a returned row ticker differs from the queried symbol.
- Empty result → `no_coverage`; it cannot distinguish an invalid symbol from a valid symbol without coverage. International or paid-only symbol → `not_us_or_paid`; comma-separated input → `multiple_symbols`.

---

### `finnhub_get_insider_activity` <sub>tool</sub>

- Requires a single `symbol` and `mode` (`transactions` or `sentiment`), with optional inclusive UTC `from`/`to`, `limit` (default 50), and `offset`/`nextOffset`. Echoes resolved `from`/`to` in enrichment.
- `transactions` (default last 90 UTC days, cap 1,000, clamped unless `FINNHUB_CLAMP_LIMITS=false`): Form 4/5 filing rows filtered upstream by `transactionDate` (`filingDate` may fall after `to`; `filingId` groups rows from one submission). Preserves `price: 0` (unreported) and maps blank `currency` to `null`. Fetched counts and bounds do not guarantee upstream completeness.
- `sentiment` (default last 365 UTC days, uncapped): monthly `change` and `mspr` (−100 to 100), filtered locally to the inclusive requested `YYYY-MM` range because Finnhub can ignore mid-year month bounds. Missing months in that range appear in ascending `monthsWithoutData` before paging (never zero-filled).
- Unknown and quiet valid tickers both succeed with empty rows and a verification/widen notice. International or paid-only symbol → `not_us_or_paid`.

---

### `finnhub://news-categories` <sub>resource</sub>

- Returns the four valid `finnhub_get_news` market-mode categories (`general`, `forex`, `crypto`, `merger`) with one-line descriptions, as `application/json`
- Convenience mirror — fully covered by the `category` enum's `.describe()` on `finnhub_get_news`, so tool-only clients lose nothing
- Live data (quotes, news, earnings) is intentionally not exposed as a resource — it's time-sensitive, so freshness lives only in the tools

## Features

The `finnhub-guide` skill helps agents combine tool results into company and earnings briefings while preserving dates, missing values, and endpoint coverage limits. MCP clients can discover it through `skills/list` or read its `skill://finnhub-guide/SKILL.md` resource.

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Finnhub-specific:

- Single rate-aware Finnhub client — token injected server-side (never a tool input), with timeout and retry calibrated to the 60 req/min free tier
- Live market-status pairing on quotes using the exchange calendar date so neither a closed-market quote nor an earlier-day trade is mislabeled as live or as the prior close
- Status classification at the service boundary: 403 → a clear `not_us_or_paid` domain error, 401 → loud configuration failure at first call (not "no data"), 429/5xx → retried
- `finnhub_get_company` fans out profile + metrics + peers in parallel and degrades to partial results when a leg fails

Agent-friendly output:

- Honest sparsity — every fundamental is nullable and absent values stay null; Finnhub's thinly-covered names are surfaced as-is, never zero-filled or fabricated
- Two distinct "not available" signals — `symbol_not_found` (all-zero quote / empty profile sentinel) vs. `not_us_or_paid` (international or paid-only, HTTP 403). An empty profile can also reflect missing instrument coverage.
- ETFs, funds, or trusts may lack company profiles, earnings history, or analyst recommendations. Empty responses retain ticker verification guidance and suggest `finnhub_get_quote` for price data without promising quote availability.
- Typed error contracts with recovery hints on every failure, plus the `isLikelyUS` search heuristic so an agent can prioritize likely free-tier symbols
- All list tools support `offset`/`nextOffset` pagination and report fetched counts (plus observed bounds on windowed modes). Oversized `limit` values clamp to per-path caps with a notice, log line, and metric unless `FINNHUB_CLAMP_LIMITS=false`. Each page refetches Finnhub, so new or revised records can shift between requests.

## Getting started

This server requires a free [Finnhub API key](https://finnhub.io/register) (Dashboard → API key). The free tier covers US equities in real time at 60 req/min.

Each user must obtain their own API key. Use is subject to [Finnhub's Terms of Service](https://finnhub.io/terms-of-service) — the free tier is for personal use only, and redistributing or sharing access to Finnhub data with third parties requires written approval from Finnhub.

Add it to Claude Code:

```sh
claude mcp add finnhub-mcp-server -e FINNHUB_API_KEY=your-api-key -- npx -y @cyanheads/finnhub-mcp-server
```

For other clients, add this to your MCP configuration file:

```json
{
  "mcpServers": {
    "finnhub-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/finnhub-mcp-server"],
      "env": { "FINNHUB_API_KEY": "your-api-key" }
    }
  }
}
```

For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

All configuration is validated at startup via Zod schemas in `src/config/server-config.ts`. Key environment variables:

| Variable | Description | Default |
|:---|:---|:---|
| `FINNHUB_API_KEY` | **Required.** Free Finnhub API key from [finnhub.io/register](https://finnhub.io/register). Sent as the `token` query param; the server fails to start without it. | — |
| `FINNHUB_BASE_URL` | Finnhub REST API base URL. Override for local testing or a proxy. | `https://finnhub.io/api/v1` |
| `FINNHUB_CLAMP_LIMITS` | Clamp oversized `limit` values to each path cap (`250` news/search, `1,500` earnings calendar, `1,000` insider transactions) with a notice instead of failing with `limit_exceeded`. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for the HTTP server. | `3010` |
| `MCP_HTTP_ENDPOINT_PATH` | HTTP endpoint path where the MCP server is mounted. | `/mcp` |
| `MCP_SESSION_MODE` | Session handling: `auto`, `stateful`, or `stateless`. The server declares `stateless` in `src/index.ts`, so an unset variable resolves there; `.env.example` and the Docker image set it explicitly too. An explicit environment value takes precedence. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424: `debug`, `info`, `notice`, `warning`, `error`). | `info` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log failed tool calls' arguments and results, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). Secrets inside free-form values are not redacted. | `false` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry instrumentation](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry) (spans, metrics, completion logs). | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | OTLP base URL for traces (`/v1/traces`) and metrics (`/v1/metrics`); signal-specific endpoints override it. | — |
| `OTEL_EXPORTER_OTLP_LOGS_ENDPOINT` | Opt-in OTLP log endpoint, used as-is. The base URL does not enable log export. | — |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+), and a free [Finnhub API key](https://finnhub.io/register).

```sh
git clone https://github.com/cyanheads/finnhub-mcp-server.git
cd finnhub-mcp-server
bun install
cp .env.example .env
# Set FINNHUB_API_KEY in .env.
```

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -e FINNHUB_API_KEY=your-key -p 3010:3010 ghcr.io/cyanheads/finnhub-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/finnhub-mcp-server`. For stdio, add `-i -e MCP_TRANSPORT_TYPE=stdio` to `docker run`. To build locally, run `docker build -t finnhub-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers tools/resources and inits the Finnhub service. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). Seven tools across symbols, quotes, company, earnings, news, recommendations, and insider activity. |
| `src/mcp-server/resources` | Resource definitions (`*.resource.ts`). News-categories reference. |
| `src/services/finnhub` | Finnhub REST client — auth, typed endpoint methods, retry, and HTTP-status classification. |
| `skills/` | Published agent guide, also served as an MCP resource. |
| `tests/` | Unit and integration tests mirroring `src/`. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) / [`AGENTS.md`](./AGENTS.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging, `ctx.state` for tenant-scoped storage
- Register new tools and resources via the barrels in `src/mcp-server/*/definitions/index.ts`
- Wrap the Finnhub API: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.
