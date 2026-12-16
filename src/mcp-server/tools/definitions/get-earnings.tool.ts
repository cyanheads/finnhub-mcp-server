/**
 * @fileoverview finnhub_get_earnings — earnings in two modes. `history`: a
 * symbol's past quarters with actual-vs-estimate surprises. `calendar`:
 * releases in a date window, optionally filtered by symbol.
 * Mode-consolidated because both are the same noun (earnings) from two angles.
 * @module mcp-server/tools/definitions/get-earnings.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { dateWindow, subtractUtcMonths } from '@/services/finnhub/date-window.js';
import { getFinnhubService } from '@/services/finnhub/finnhub-service.js';
import {
  compareNullableNumber,
  compareNullableText,
  compareText,
  escapedNoticeTrailer,
  hasMultipleSymbols,
  ignoredFiltersNotice,
  normalizeOptionalTicker,
  symbolSubstitutionNotice,
} from './tool-helpers.js';
import {
  formatClampNotice,
  pageWindow,
  resolveClampedLimit,
  windowPageEnrichment,
} from './window-page.js';

const CALENDAR_PAGE_LIMIT = 1500;
const CALENDAR_UPSTREAM_CAP = 1500;
const CALENDAR_FREE_HISTORY_MONTHS = 1;
const MULTIPLE_SYMBOLS_MESSAGE =
  'The symbol parameter accepts one ticker at a time (for example, "AAPL"), not a comma-separated list.';

export const getEarnings = tool('finnhub_get_earnings', {
  description:
    "Earnings data in two modes. 'history': a symbol's past quarters with reported vs. estimated EPS and surprise (accounting basis not stated by Finnhub; depth depends on the Finnhub plan, free tier: 4 quarters); requires `symbol`. 'calendar': releases in a date window with adjusted, non-GAAP EPS and revenue estimates and actuals where Finnhub provides them for recently reported releases (free tier covers about 1 month of past history). Uses `from`/`to` and optionally filters by `symbol`. Resolve a company name with finnhub_search_symbols first.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    mode: z
      .enum(['history', 'calendar'])
      .describe(
        "'history' = one symbol's past quarters with actual-vs-estimate surprises (requires `symbol`; accounting basis not stated by Finnhub; depth depends on the Finnhub plan, free tier: 4 quarters). 'calendar' = releases in a date window with adjusted, non-GAAP EPS and revenue, optionally filtered by `symbol` (uses `from`/`to`; free tier covers about 1 month of past history).",
      ),
    symbol: z
      .string()
      .trim()
      .toUpperCase()
      .optional()
      .describe(
        'Single US ticker, trimmed and uppercased with punctuation preserved (comma-separated lists are rejected). Required and nonblank for `history`; optionally filters `calendar`, where blank means market-wide. Resolve a name with finnhub_search_symbols first.',
      ),
    from: z
      .string()
      .optional()
      .describe(
        'Calendar mode: window start (YYYY-MM-DD). Omitted or empty defaults to today (UTC). Ignored with a notice in `history` mode.',
      ),
    to: z
      .string()
      .optional()
      .describe(
        'Calendar mode: window end (YYYY-MM-DD). Omitted or empty defaults to today + 14 days (UTC). Ignored with a notice in `history` mode.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(50)
      .describe(
        `Max rows returned per page. Default 50. Calendar mode is capped at ${CALENDAR_PAGE_LIMIT} (larger values clamp unless FINNHUB_CLAMP_LIMITS=false). History mode is uncapped, though available depth depends on the Finnhub plan (free tier: 4 quarters).`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Zero-based offset in fetched rows for both modes. Omitted starts at the first row. Each page refetches Finnhub, so rows may shift.',
      ),
  }),
  output: z.object({
    mode: z.enum(['history', 'calendar']).describe('The mode used (echo of input).'),
    basis: z
      .enum(['adjusted (non-GAAP)', 'not stated by Finnhub'])
      .describe(
        'Accounting basis documented by Finnhub for this mode: adjusted (non-GAAP) for calendar, not stated by Finnhub for history.',
      ),
    history: z
      .array(
        z
          .object({
            symbol: z
              .string()
              .nullable()
              .describe(
                'Ticker returned by Finnhub for this row, trimmed, or null if absent. May differ from the queried symbol (e.g., BRK.A for BRK.B).',
              ),
            period: z
              .string()
              .describe(
                "Finnhub's reported period date (YYYY-MM-DD), not necessarily the fiscal period end or announcement date. Match fiscal quarters using `year` and `quarter`.",
              ),
            year: z.number().describe('Fiscal year.'),
            quarter: z.number().describe('Fiscal quarter (1–4).'),
            actualEPS: z
              .number()
              .nullable()
              .describe(
                'Reported EPS (accounting basis not stated by Finnhub). Null if not yet reported.',
              ),
            estimateEPS: z
              .number()
              .nullable()
              .describe(
                'Consensus estimate EPS (accounting basis not stated by Finnhub). Null when unavailable.',
              ),
            surprise: z
              .number()
              .nullable()
              .describe(
                'actual − estimate EPS, absolute (accounting basis not stated by Finnhub). Null when unavailable.',
              ),
            surprisePercent: z
              .number()
              .nullable()
              .describe(
                'Surprise as % of estimate — the market-moving signal (accounting basis not stated by Finnhub). Positive = beat, negative = miss.',
              ),
          })
          .describe('One past earnings quarter.'),
      )
      .optional()
      .describe(
        'Present in `history` mode. Newest quarter first. Depth depends on the Finnhub plan (free tier: 4 quarters).',
      ),
    calendar: z
      .array(
        z
          .object({
            symbol: z.string().describe('Stock ticker.'),
            date: z.string().describe('Report date (YYYY-MM-DD).'),
            hour: z
              .string()
              .describe(
                '"bmo" (before open) / "amc" (after close) / "dmh" (during market hours) / "" when unknown.',
              ),
            epsActual: z
              .number()
              .nullable()
              .describe('Reported adjusted, non-GAAP EPS. Null when unavailable.'),
            epsEstimate: z
              .number()
              .nullable()
              .describe(
                'Consensus adjusted, non-GAAP EPS estimate. Null for distant future dates or uncovered symbols.',
              ),
            revenueEstimate: z
              .number()
              .nullable()
              .describe(
                'Consensus adjusted, non-GAAP revenue estimate in the reporting currency. Null when unavailable.',
              ),
            revenueActual: z
              .number()
              .nullable()
              .describe(
                'Reported adjusted, non-GAAP revenue in the reporting currency. Null when unavailable.',
              ),
            year: z.number().describe('Fiscal year.'),
            quarter: z.number().describe('Fiscal quarter (1–4).'),
          })
          .describe('One earnings release.'),
      )
      .optional()
      .describe(
        'Present in `calendar` mode, sorted by date then symbol. Actuals can be available for recently reported releases.',
      ),
  }),

  enrichment: {
    symbol: z.string().optional().describe('Normalized ticker sent to Finnhub, when supplied.'),
    from: z
      .string()
      .optional()
      .describe('Resolved UTC window start date (YYYY-MM-DD) sent to Finnhub in calendar mode.'),
    to: z
      .string()
      .optional()
      .describe('Resolved UTC window end date (YYYY-MM-DD) sent to Finnhub in calendar mode.'),
    totalCount: z.number().describe('Number of rows fetched from Finnhub before local paging.'),
    truncated: z.boolean().optional().describe('True when rows remain after this page.'),
    shown: z.number().optional().describe('Number of rows returned.'),
    cap: z.number().optional().describe('The limit that was applied.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance about ignored filters, symbol substitution, empty windows, coverage, or continuation.',
      ),
    ...windowPageEnrichment,
  },
  enrichmentTrailer: escapedNoticeTrailer,

  errors: [
    {
      reason: 'missing_symbol',
      code: JsonRpcErrorCode.ValidationError,
      when: "mode 'history' was requested without a symbol.",
      recovery:
        'Provide a symbol for history mode, or switch to calendar mode for market-wide releases.',
    },
    {
      reason: 'multiple_symbols',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The `symbol` parameter contains a comma-separated list of tickers.',
      recovery:
        'Pass a single ticker in symbol (for example, "AAPL") and call the tool separately for each additional ticker.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A calendar bound is not a real YYYY-MM-DD date.',
      recovery: 'Use YYYY-MM-DD for a real calendar date.',
      thrownBy: 'service',
    },
    {
      reason: 'inverted_date_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The resolved calendar start date is later than the end date.',
      recovery: 'Choose a start date on or before the end date.',
      thrownBy: 'service',
    },
    {
      reason: 'limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: `Calendar mode requested more than ${CALENDAR_PAGE_LIMIT} rows per page with FINNHUB_CLAMP_LIMITS disabled.`,
      recovery: `Use a limit of ${CALENDAR_PAGE_LIMIT} or less and continue with nextOffset, or enable FINNHUB_CLAMP_LIMITS to clamp automatically.`,
    },
    {
      reason: 'not_us_or_paid',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Upstream HTTP 403 on the symbol.',
      recovery: 'Free tier is US equities only; use a US symbol or a paid plan.',
    },
  ],

  async handler(input, ctx) {
    const service = getFinnhubService();

    if (input.mode === 'history') {
      if (!input.symbol) {
        throw ctx.fail('missing_symbol', undefined, {
          ...ctx.recoveryFor('missing_symbol'),
        });
      }
      const symbol = input.symbol;
      if (hasMultipleSymbols(symbol)) {
        throw ctx.fail('multiple_symbols', MULTIPLE_SYMBOLS_MESSAGE, {
          symbol,
          ...ctx.recoveryFor('multiple_symbols'),
        });
      }
      let raw: Awaited<ReturnType<typeof service.earnings>>;
      try {
        raw = await service.earnings(symbol, ctx);
      } catch (err) {
        if (err instanceof McpError && err.code === JsonRpcErrorCode.Forbidden) {
          throw ctx.fail('not_us_or_paid', undefined, {
            symbol,
            ...ctx.recoveryFor('not_us_or_paid'),
          });
        }
        throw err;
      }

      const history = raw
        .map((e) => ({
          symbol: normalizeOptionalTicker(e.symbol),
          period: e.period,
          year: e.year,
          quarter: e.quarter,
          actualEPS: e.actual,
          estimateEPS: e.estimate,
          surprise: e.surprise,
          surprisePercent: e.surprisePercent,
        }))
        .sort(
          (a, b) =>
            b.year - a.year ||
            b.quarter - a.quarter ||
            compareText(b.period, a.period) ||
            compareNullableText(a.symbol, b.symbol) ||
            compareNullableNumber(a.actualEPS, b.actualEPS) ||
            compareNullableNumber(a.estimateEPS, b.estimateEPS) ||
            compareNullableNumber(a.surprise, b.surprise) ||
            compareNullableNumber(a.surprisePercent, b.surprisePercent),
        );

      ctx.enrich({ symbol });
      const ignored: string[] = [];
      if (input.from?.trim()) ignored.push('from');
      if (input.to?.trim()) ignored.push('to');

      const notices: Array<string | undefined | false> = [
        ignoredFiltersNotice(ignored, 'history', 'calendar'),
        symbolSubstitutionNotice(
          symbol,
          history.map((e) => e.symbol),
        ),
        history.length === 0 &&
          `No earnings history for "${symbol}". Verify the ticker with finnhub_search_symbols. ETFs, funds, or trusts may lack earnings history; try finnhub_get_quote for price data.`,
      ];

      const page = pageWindow(history, input, ctx, { notices });
      return { mode: 'history' as const, basis: 'not stated by Finnhub' as const, history: page };
    }

    const symbol = input.symbol || undefined;
    if (symbol && hasMultipleSymbols(symbol)) {
      throw ctx.fail('multiple_symbols', MULTIPLE_SYMBOLS_MESSAGE, {
        symbol,
        ...ctx.recoveryFor('multiple_symbols'),
      });
    }
    const { from, to, now } = dateWindow(input, 0, 14);
    const limitResult = resolveClampedLimit(
      input.limit,
      CALENDAR_PAGE_LIMIT,
      'finnhub_get_earnings',
      'calendar',
      ctx,
    );
    if (limitResult === null) {
      throw ctx.fail(
        'limit_exceeded',
        `Calendar mode allows at most ${CALENDAR_PAGE_LIMIT} rows per page when FINNHUB_CLAMP_LIMITS is disabled.`,
        { requested: input.limit, cap: CALENDAR_PAGE_LIMIT, ...ctx.recoveryFor('limit_exceeded') },
      );
    }

    let raw: Awaited<ReturnType<typeof service.earningsCalendar>>;
    try {
      raw = await service.earningsCalendar(from, to, symbol, ctx);
    } catch (err) {
      if (symbol && err instanceof McpError && err.code === JsonRpcErrorCode.Forbidden) {
        throw ctx.fail('not_us_or_paid', undefined, {
          symbol,
          ...ctx.recoveryFor('not_us_or_paid'),
        });
      }
      throw err;
    }

    const { earningsCalendar } = raw;
    const calendar = earningsCalendar
      .map((e) => ({
        symbol: e.symbol,
        date: e.date,
        hour: e.hour,
        epsActual: e.epsActual ?? null,
        epsEstimate: e.epsEstimate,
        revenueEstimate: e.revenueEstimate,
        revenueActual: e.revenueActual ?? null,
        year: e.year,
        quarter: e.quarter,
      }))
      .sort(
        (a, b) =>
          compareText(a.date, b.date) ||
          compareText(a.symbol, b.symbol) ||
          a.year - b.year ||
          a.quarter - b.quarter ||
          compareText(a.hour, b.hour) ||
          compareNullableNumber(a.epsActual, b.epsActual) ||
          compareNullableNumber(a.epsEstimate, b.epsEstimate) ||
          compareNullableNumber(a.revenueActual, b.revenueActual) ||
          compareNullableNumber(a.revenueEstimate, b.revenueEstimate),
      );

    ctx.enrich({ ...(symbol ? { symbol } : {}), from, to });

    const historyBoundary = subtractUtcMonths(now, CALENDAR_FREE_HISTORY_MONTHS);
    const pastFreeHistory =
      from < historyBoundary && !calendar.some((e) => e.date < historyBoundary);
    const notices: Array<string | undefined | false> = [
      limitResult.clamped &&
        formatClampNotice(
          input.limit,
          limitResult.appliedLimit,
          calendar.length,
          input.offset ?? 0,
        ),
      symbol
        ? symbolSubstitutionNotice(
            symbol,
            calendar.map((e) => e.symbol),
          )
        : undefined,
    ];

    const first = calendar[0];
    const last = calendar.at(-1);
    if (!first || !last) {
      if (pastFreeHistory) {
        notices.push(
          symbol
            ? `No earnings releases for "${symbol}" between ${from} and ${to}. Verify the ticker with finnhub_search_symbols.`
            : `No earnings releases between ${from} and ${to}.`,
        );
      } else {
        notices.push(
          symbol
            ? `No earnings releases for "${symbol}" between ${from} and ${to}. Widen the date window or verify the ticker with finnhub_search_symbols.`
            : `No earnings releases between ${from} and ${to}. Widen the date window.`,
        );
      }
    }
    if (pastFreeHistory) {
      notices.push(
        `Finnhub's free plan covers about 1 month of past earnings-calendar history (dates before ${historyBoundary} UTC may be omitted; earlier dates may require a paid plan). Use mode: "history"${symbol ? '' : ' with a symbol'} for past EPS surprises (it omits announcement dates).`,
      );
    }
    if (calendar.length >= CALENDAR_UPSTREAM_CAP) {
      notices.push(
        'The upstream calendar reached its row ceiling and may omit releases. Narrow the window or move to an earlier end date to look for older rows.',
      );
    }

    const page = pageWindow(
      calendar,
      { limit: limitResult.appliedLimit, offset: input.offset },
      ctx,
      {
        ...(first && last ? { coverage: { fetchedFrom: first.date, fetchedTo: last.date } } : {}),
        notices,
      },
    );

    return { mode: 'calendar' as const, basis: 'adjusted (non-GAAP)' as const, calendar: page };
  },

  format: (result) => {
    const lines: string[] = [`**Earnings (${result.mode})** — basis: ${result.basis}`];

    if (result.history) {
      lines.push('**Earnings history** (newest first):');
      for (const q of result.history) {
        const symbol = q.symbol ? ` · ${escapeMarkdownInline(q.symbol)}` : '';
        const surprise =
          q.surprisePercent == null
            ? 'n/a'
            : `${q.surprisePercent > 0 ? '+' : ''}${String(q.surprisePercent)}%`;
        const actual = q.actualEPS ?? 'n/a';
        const estimate = q.estimateEPS ?? 'n/a';
        const abs = q.surprise ?? 'n/a';
        lines.push(
          `- Finnhub period ${escapeMarkdownInline(q.period)}${symbol} (FY${q.year} Q${q.quarter}): actual ${actual} vs est ${estimate} → surprise ${surprise} (${abs} abs)`,
        );
      }
    }

    if (result.calendar) {
      lines.push('**Earnings calendar** (by date; adjusted, non-GAAP):');
      for (const e of result.calendar) {
        const eps = e.epsEstimate ?? 'n/a';
        const rev = e.revenueEstimate ?? 'n/a';
        const hour = e.hour ? escapeMarkdownInline(e.hour) : 'time TBD';
        lines.push(
          `- ${escapeMarkdownInline(e.date)} **${escapeMarkdownInline(e.symbol)}** (FY${e.year} Q${e.quarter}, ${hour}): EPS est ${eps}, revenue est ${rev}, EPS actual ${e.epsActual ?? 'n/a'}, revenue actual ${e.revenueActual ?? 'n/a'}`,
        );
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
