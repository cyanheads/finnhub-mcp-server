---
name: finnhub-guide
description: Build company and earnings briefings with finnhub_* tools, preserving security identity, quote freshness, accounting basis, and endpoint coverage. Use when combining prices, fundamentals, earnings, insider activity, news, or analyst recommendations, or investigating missing data across these tools.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.2"
---

## Scope

Use Finnhub for current equity context, insider activity, and financial news. This surface does not provide historical price candles or FX rates; forex and crypto news categories do not imply pricing tools.

## Identifiers

For an unfamiliar company or ambiguous ticker, select the intended security from `finnhub_search_symbols` (nonblank query, up to 20 characters; whitespace is preserved) using its name and security type, then carry one returned `symbol` per call through the briefing — single-symbol tools reject comma-separated tickers with `multiple_symbols` (`finnhub_get_news` in `market` mode ignores `symbol`). Exact ticker matches can include several securities. For a US listing, try `exchange: "US"`; if a filtered company-name search misses an ADR or an empty result names the applied exchange, retry with a ticker or omit `exchange` for global search. Preserve class-share punctuation such as `BRK.B`. Check endpoint coverage separately from the `isLikelyUS` symbol-format heuristic.

Finnhub can substitute a related primary listing (for example, `BRK.A` when querying `BRK.B`, or `7203.T` in JPY when querying `TM`) on company, earnings, recommendations, and insider-activity responses. Inspect returned `profile.ticker`, `fundamentals.symbol`, row `symbol`, and any substitution notice before combining a quote with per-share figures or currency from another listing.

## Gates

- **Missing vs. failed vs. empty:** Before concluding that data is absent, establish the intended security and name the endpoint and window checked. An empty company-news window, empty earnings calendar, empty insider-activity window (unknown and quiet valid tickers both return empty results), and missing analyst recommendations do not establish that the security is invalid or that no information exists elsewhere. A quote succeeding does not establish company-profile or analyst coverage for a fund or trust.
- **Partial company context:** Before interpreting missing fundamentals or peers, inspect `partial` and any retryability notice (`metrics` and `peers` are classified per leg). `Lookup failed` marks a failed component; `Not available` (or `null` metric) and `None` (empty peers) mean the lookup succeeded with no value. Never zero-fill a null metric.
- **Quote freshness:** `priceIsLive` is `true` only when `marketOpen` is `true` and `quoteTime` shares the exchange calendar date of `market-status` (in its reported timezone). Retain `quoteTime`, `marketOpen`, `session` (including `overnight` or other returned labels), and `holiday`. Never describe `current` as a prior close — a same-day closed-market quote is the last trade with the market closed, an earlier-day trade during open hours reports `priceIsLive: false`, and `marketOpen: null` (including malformed status time/timezone while open) means freshness is unknown.
- **Free-tier history bounds:** Finnhub's free plan covers roughly 1 month of earnings calendar history, 12 months of company news, and 4 quarters of EPS surprises (plan depth varies; do not infer account tier from a warning). When a requested window starts before that boundary and no retained row falls before it, do not treat the gap as empty activity; use `finnhub_get_earnings` `history` for past EPS surprises (noting it omits announcement dates).
- **Accounting basis & period labels:** `finnhub_get_earnings` returns `basis`: `calendar` figures are `adjusted (non-GAAP)`, while `history` figures are `not stated by Finnhub`. `finnhub_get_company` `epsTTM` and `peTTM` also have no stated accounting basis and can differ from earnings history. When comparing against a filing, match fiscal year, quarter, and accounting basis before computing a discrepancy. In `history`, `period` is Finnhub's reported period date, not necessarily the fiscal period end or announcement date — match on `year` and `quarter`.
- **Pagination, limits & echoed filters:** All paged list paths support `offset` and `nextOffset`: symbol search, recommendations, earnings `history` and `calendar`, news `company` and `market`, and both modes of `finnhub_get_insider_activity`. Follow `nextOffset` with the same filters; each call refetches Finnhub, so records can shift between pages. Oversized `limit` values are clamped by default (caps: `250` news/search, `1,500` calendar, `1,000` insider transactions; history, recommendations, and insider sentiment are uncapped) with a notice unless `FINNHUB_CLAMP_LIMITS=false` (which raises `limit_exceeded`). Compare requested dates against `fetchedFrom` and `fetchedTo`; even a company-news response below 250 articles can omit an entire requested day (company news filters strictly to the requested UTC dates). Inspect echoed `enrichment` filters (`symbol`, `from`, `to`, `category`) and any ignored-filter notice when switching modes.

## Workflows

**Company or earnings briefing.** Resolve the security, then call `finnhub_get_quote` and `finnhub_get_company` (noting `fundamentals.pb` comes strictly from `metric.pb`, with no annual/quarterly fallback). To check a recent revenue beat or miss, query `finnhub_get_earnings` in `calendar` mode by symbol around the release date (adjusted, non-GAAP). For quarterly EPS surprises, use `history` mode. Keep release dates, `year`/`quarter`, Finnhub period labels, accounting basis, returned listing tickers, quote timestamps, article publication times, and recommendation periods attached to their claims.

**Insider activity around earnings.** Use `finnhub_get_insider_activity` for one US symbol in `transactions` mode (default last 90 UTC days; `from`/`to` filter `transactionDate`, so `filingDate` can fall after `to`; `filingId` groups rows from one submission; `price: 0` is unreported; blank `currency` is `null`; responses do not guarantee completeness) or `sentiment` mode (default last 365 UTC days; filtered locally to the inclusive requested `YYYY-MM` months). Report `monthsWithoutData` as missing rather than zero-filling or calling those months neutral.

**Missing data.** Recheck identity and returned listing tickers before changing the question. Distinguish access denial (`not_us_or_paid`), an unavailable component (`partial` + retryability), an exhausted `offset`, a free-plan history-boundary warning, and an empty endpoint result. Widen a recent empty window when the task calls for it; use earnings `history` for past EPS surprises. Report the narrow outcome rather than inferring no scheduled earnings or no coverage.

**Peer comparison.** Use the default `subIndustry` grouping for close competitors, or `industry` / `sector` for broader sets, recording the grouping alongside the results. Peers are deduplicated and exclude only the queried symbol (so querying `BRK.B` retains `BRK.A`). Fetch selected peers' company context and preserve missing values and failed components.
