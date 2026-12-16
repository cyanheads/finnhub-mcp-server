/**
 * @fileoverview finnhub_get_quote — real-time price quote for one US stock
 * symbol, paired with live market-status so the response states whether the
 * price is a live trade from the current exchange day or a last trade (market
 * closed, earlier day, or status unavailable) — never implies a stale price is
 * live or calls `current` the prior close.
 * @module mcp-server/tools/definitions/get-quote.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getFinnhubService } from '@/services/finnhub/finnhub-service.js';
import { hasMultipleSymbols } from './tool-helpers.js';

/** Preserve a non-empty string verbatim; map omitted, blank, or non-string values to `null`. */
function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

/** True when two Unix-epoch-second timestamps fall on the same ISO calendar date in `timeZone`. */
function sameExchangeDate(quoteSeconds: number, statusSeconds: number, timeZone: string): boolean {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    calendar: 'iso8601',
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return (
    formatter.format(new Date(quoteSeconds * 1000)) ===
    formatter.format(new Date(statusSeconds * 1000))
  );
}

export const getQuote = tool('finnhub_get_quote', {
  description:
    'Real-time price quote for one US stock symbol: current, change, %change, open, high, low, previous close. Pairs the quote with live market-status and marks `priceIsLive` true only when the US market is open and `quoteTime` matches the market-status calendar date in its exchange timezone — otherwise `current` is a last trade (market closed, earlier day, or freshness unknown), distinct from `previousClose`. Resolve a name to a symbol with finnhub_search_symbols first. International symbols (with an exchange suffix like ".TO") are not on the free tier and return a clear error.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    symbol: z
      .string()
      .trim()
      .toUpperCase()
      .min(1)
      .describe(
        'US stock ticker (e.g., "AAPL", "MSFT", "BRK.B"). Trimmed and uppercased; punctuation is preserved. Resolve a company name with finnhub_search_symbols first. International symbols (with an exchange suffix like ".TO") are not on the free tier and return a clear error.',
      ),
  }),
  output: z.object({
    symbol: z.string().describe('The symbol quoted, trimmed and uppercased.'),
    current: z
      .number()
      .describe(
        'Latest reported trade price. Live only when `priceIsLive` is true; otherwise a last trade (market closed, earlier exchange day, or freshness unknown) — distinct from `previousClose`.',
      ),
    change: z
      .number()
      .nullable()
      .describe('Absolute change vs. previous close. Null when the data is unavailable.'),
    percentChange: z
      .number()
      .nullable()
      .describe('Percent change vs. previous close. Null when unavailable.'),
    high: z.number().describe('Session high.'),
    low: z.number().describe('Session low.'),
    open: z.number().describe('Session open.'),
    previousClose: z.number().describe('Previous trading day close.'),
    quoteTime: z.string().describe('Quote timestamp as ISO 8601.'),
    marketOpen: z
      .boolean()
      .nullable()
      .describe(
        'Whether the US market is currently open. Null when the market-status check failed or lacked a valid timestamp/timezone while open.',
      ),
    session: z
      .string()
      .nullable()
      .describe(
        'Finnhub market session label verbatim (e.g., "pre-market", "regular", "post-market", "overnight"). Null when Finnhub reports no active session or status is unavailable.',
      ),
    holiday: z
      .string()
      .nullable()
      .describe('Finnhub holiday event name. Null when none is reported or status is unavailable.'),
    priceIsLive: z
      .boolean()
      .describe(
        "True only when the US market is open and `quoteTime` falls on the same calendar date as Finnhub's market-status timestamp in its reported exchange timezone. When false, `current` is a last trade, not a live price.",
      ),
  }),

  errors: [
    {
      reason: 'multiple_symbols',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The `symbol` parameter contained a comma separating multiple tickers.',
      recovery: 'Pass a single ticker in symbol (e.g., "AAPL") and call the tool once per symbol.',
    },
    {
      reason: 'symbol_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'Quote sentinel detected (c=0, t=0, d=null, dp=null) — unknown US symbol at HTTP 200.',
      recovery:
        'Verify the ticker, or call finnhub_search_symbols to resolve the company name to a valid US symbol.',
    },
    {
      reason: 'not_us_or_paid',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Upstream HTTP 403 — international or paid-only symbol.',
      recovery:
        'This free Finnhub tier covers US stocks only; international symbols require a paid plan. Try the US listing of the company.',
    },
  ],

  async handler(input, ctx) {
    if (hasMultipleSymbols(input.symbol)) {
      throw ctx.fail(
        'multiple_symbols',
        `The symbol parameter accepts one ticker at a time (e.g., "AAPL"), not "${input.symbol}".`,
        {
          symbol: input.symbol,
          ...ctx.recoveryFor('multiple_symbols'),
        },
      );
    }

    const service = getFinnhubService();
    const [quoteResult, statusResult] = await Promise.allSettled([
      service.quote(input.symbol, ctx),
      service.marketStatus('US', ctx),
    ]);

    if (quoteResult.status === 'rejected') {
      const err = quoteResult.reason;
      if (err instanceof McpError && err.code === JsonRpcErrorCode.Forbidden) {
        throw ctx.fail('not_us_or_paid', undefined, {
          symbol: input.symbol,
          ...ctx.recoveryFor('not_us_or_paid'),
        });
      }
      throw err;
    }

    const quote = quoteResult.value;

    // All-zero sentinel: an unknown US symbol returns {c:0,...,t:0} at HTTP 200.
    // The status code cannot carry this — the payload shape must. d/dp are null
    // in the sentinel, so the check keys on the always-numeric c and t.
    if (quote.c === 0 && quote.t === 0) {
      throw ctx.fail('symbol_not_found', `No quote for symbol "${input.symbol}".`, {
        symbol: input.symbol,
        ...ctx.recoveryFor('symbol_not_found'),
      });
    }

    let marketOpen: boolean | null = null;
    let session: string | null = null;
    let holiday: string | null = null;
    let priceIsLive = false;

    if (statusResult.status === 'rejected') {
      ctx.log.warning('Market-status fetch failed; price freshness unknown', {
        symbol: input.symbol,
      });
    } else if (statusResult.value.isOpen !== true) {
      marketOpen = false;
      session = nonEmptyString(statusResult.value.session);
      holiday = nonEmptyString(statusResult.value.holiday);
    } else if (
      typeof statusResult.value.t !== 'number' ||
      !Number.isFinite(statusResult.value.t) ||
      typeof statusResult.value.timezone !== 'string' ||
      statusResult.value.timezone.length === 0
    ) {
      ctx.log.warning(
        'Market-status missing valid timestamp or timezone; price freshness unknown',
        { symbol: input.symbol },
      );
    } else {
      const { t, timezone, session: rawSession, holiday: rawHoliday } = statusResult.value;
      try {
        priceIsLive = sameExchangeDate(quote.t, t, timezone);
        marketOpen = true;
        session = nonEmptyString(rawSession);
        holiday = nonEmptyString(rawHoliday);
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
        ctx.log.warning('Market-status timezone or timestamp invalid; price freshness unknown', {
          symbol: input.symbol,
          timezone,
        });
      }
    }

    return {
      symbol: input.symbol,
      current: quote.c,
      change: quote.d,
      percentChange: quote.dp,
      high: quote.h,
      low: quote.l,
      open: quote.o,
      previousClose: quote.pc,
      quoteTime: new Date(quote.t * 1000).toISOString(),
      marketOpen,
      session,
      holiday,
      priceIsLive,
    };
  },

  format: (result) => {
    const arrow =
      result.percentChange == null
        ? ''
        : result.percentChange > 0
          ? '▲'
          : result.percentChange < 0
            ? '▼'
            : '▬';
    const pct =
      result.percentChange == null
        ? 'n/a'
        : `${result.percentChange > 0 ? '+' : ''}${String(result.percentChange)}%`;
    const chg = result.change == null ? 'n/a' : String(result.change);
    const safeSession =
      result.session !== null && result.session.length > 0
        ? escapeMarkdownInline(result.session)
        : null;
    const safeHoliday =
      result.holiday !== null && result.holiday.length > 0
        ? escapeMarkdownInline(result.holiday)
        : null;
    let freshness: string;
    if (result.marketOpen === null) {
      freshness = 'freshness unknown';
    } else {
      const state =
        result.marketOpen === false
          ? 'last trade, market closed'
          : result.priceIsLive
            ? 'live'
            : 'last trade from an earlier day, market open';
      freshness = safeSession !== null ? `${safeSession} — ${state}` : state;
    }

    const lines = [
      `**${escapeMarkdownInline(result.symbol)}** $${result.current} ${arrow} ${pct} (${freshness})`,
      `Change: ${chg} | Open: ${result.open} | High: ${result.high} | Low: ${result.low} | Prev close: ${result.previousClose}`,
      `Quote time: ${result.quoteTime}${
        result.marketOpen == null ? '' : ` | Market open: ${result.marketOpen ? 'yes' : 'no'}`
      }`,
    ];
    if (safeSession !== null) lines.push(`Market session: ${safeSession}`);
    if (safeHoliday !== null) lines.push(`Holiday: ${safeHoliday}`);
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
