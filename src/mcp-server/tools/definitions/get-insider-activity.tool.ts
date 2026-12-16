/**
 * @fileoverview finnhub_get_insider_activity — US-equity insider activity for one
 * symbol in two modes. `transactions`: individual Form 4/5 filing rows over a
 * UTC `transactionDate` window, deterministically sorted and paged locally with
 * a 1,000-row cap. `sentiment`: monthly aggregated insider sentiment (`change`
 * and `mspr`), filtered locally to the inclusive requested `YYYY-MM` bounds
 * because Finnhub ignores mid-year month bounds within a year, with missing
 * months reported in `monthsWithoutData`.
 * @module mcp-server/tools/definitions/get-insider-activity.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { dateWindow } from '@/services/finnhub/date-window.js';
import { getFinnhubService } from '@/services/finnhub/finnhub-service.js';
import type {
  FinnhubInsiderSentiment,
  FinnhubInsiderTransaction,
} from '@/services/finnhub/types.js';
import {
  compareNullableNumber,
  compareNullableText,
  compareText,
  escapedNoticeTrailer,
  hasMultipleSymbols,
  normalizeOptionalTicker,
  symbolSubstitutionNotice,
} from './tool-helpers.js';
import {
  formatClampNotice,
  pageWindow,
  resolveClampedLimit,
  windowPageEnrichment,
} from './window-page.js';

const TOOL_NAME = 'finnhub_get_insider_activity';
const TRANSACTIONS_DEFAULT_DAYS = -90;
const SENTIMENT_DEFAULT_DAYS = -365;
const TRANSACTIONS_LIMIT_CAP = 1_000;

const InsiderTransactionSchema = z
  .object({
    symbol: z
      .string()
      .nullable()
      .describe('Ticker reported on the row, trimmed. Null when omitted or blank upstream.'),
    name: z.string().nullable().describe('Reporting insider name. Null when omitted upstream.'),
    transactionDate: z
      .string()
      .nullable()
      .describe('Transaction date (YYYY-MM-DD). Null when omitted upstream.'),
    filingDate: z
      .string()
      .nullable()
      .describe(
        'Filing date (YYYY-MM-DD); may fall after `to` because `from`/`to` filter `transactionDate`. Null when omitted upstream.',
      ),
    transactionCode: z
      .string()
      .nullable()
      .describe(
        'SEC Form 4/5 transaction code (e.g., "P", "S", "M", "A", "F", "G"). Null when omitted upstream.',
      ),
    change: z
      .number()
      .nullable()
      .describe(
        'Signed share change (positive = acquisition, negative = disposition). Null when omitted upstream.',
      ),
    sharesHeld: z
      .number()
      .nullable()
      .describe('Shares held after the transaction (raw `share`). Null when omitted upstream.'),
    isDerivative: z
      .boolean()
      .nullable()
      .describe('Whether the row reports a derivative security. Null when omitted upstream.'),
    price: z
      .number()
      .nullable()
      .describe(
        'Transaction price per share (raw `transactionPrice`). `0` is preserved and indicates an unreported price; null when omitted upstream.',
      ),
    currency: z
      .string()
      .nullable()
      .describe(
        'Transaction currency code. Empty or whitespace-only upstream strings map to null.',
      ),
    source: z
      .string()
      .nullable()
      .describe('Filing source reported by Finnhub (e.g., "sec"). Null when omitted upstream.'),
    filingId: z
      .string()
      .nullable()
      .describe(
        'Filing accession number (raw `id`), shared across rows from the same submission. Null when omitted upstream.',
      ),
  })
  .describe('One insider transaction filing row.');

const InsiderSentimentSchema = z
  .object({
    symbol: z
      .string()
      .nullable()
      .describe('Ticker reported on the row, trimmed. Null when omitted or blank upstream.'),
    year: z.number().int().describe('Calendar year of the observation.'),
    month: z.number().int().describe('Calendar month of the observation (1–12).'),
    change: z.number().describe('Net insider share change across the month.'),
    mspr: z.number().describe('Monthly share purchase ratio (−100 to 100).'),
  })
  .describe('One monthly insider sentiment observation.');

type InsiderTransaction = z.infer<typeof InsiderTransactionSchema>;
type InsiderSentiment = z.infer<typeof InsiderSentimentSchema>;

function compareNullableBoolean(a: boolean | null, b: boolean | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a ? 1 : -1;
}

function normalizeTransaction(raw: FinnhubInsiderTransaction): InsiderTransaction {
  return {
    symbol: normalizeOptionalTicker(raw.symbol),
    name: raw.name ?? null,
    transactionDate: raw.transactionDate ?? null,
    filingDate: raw.filingDate ?? null,
    transactionCode: raw.transactionCode ?? null,
    change: raw.change ?? null,
    sharesHeld: raw.share ?? null,
    isDerivative: raw.isDerivative ?? null,
    price: raw.transactionPrice ?? null,
    currency: raw.currency?.trim() || null,
    source: raw.source ?? null,
    filingId: raw.id ?? null,
  };
}

function compareTransactions(a: InsiderTransaction, b: InsiderTransaction): number {
  return (
    compareNullableText(a.transactionDate, b.transactionDate, true) ||
    compareNullableText(a.filingDate, b.filingDate, true) ||
    compareNullableText(a.filingId, b.filingId) ||
    compareNullableText(a.name, b.name) ||
    compareNullableText(a.transactionCode, b.transactionCode) ||
    compareNullableNumber(a.change, b.change) ||
    compareNullableNumber(a.sharesHeld, b.sharesHeld) ||
    compareNullableNumber(a.price, b.price) ||
    compareNullableBoolean(a.isDerivative, b.isDerivative) ||
    compareNullableText(a.currency, b.currency) ||
    compareNullableText(a.source, b.source) ||
    compareNullableText(a.symbol, b.symbol)
  );
}

function normalizeSentiment(raw: FinnhubInsiderSentiment): InsiderSentiment {
  return {
    symbol: normalizeOptionalTicker(raw.symbol),
    year: raw.year,
    month: raw.month,
    change: raw.change,
    mspr: raw.mspr,
  };
}

function compareSentiment(a: InsiderSentiment, b: InsiderSentiment): number {
  return (
    b.year - a.year ||
    b.month - a.month ||
    compareNullableText(a.symbol, b.symbol) ||
    a.change - b.change ||
    a.mspr - b.mspr
  );
}

function toMonthIndex(year: number, month: number): number {
  return year * 12 + (month - 1);
}

function formatYearMonth(year: number, month: number): string {
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

function parseIsoMonthIndex(isoDate: string): number {
  return toMonthIndex(Number(isoDate.slice(0, 4)), Number(isoDate.slice(5, 7)));
}

function dateCoverage(
  dates: Iterable<string | null>,
): { fetchedFrom: string; fetchedTo: string } | undefined {
  let earliest: string | undefined;
  let latest: string | undefined;
  for (const value of dates) {
    if (value === null || value.length === 0) continue;
    if (earliest === undefined || compareText(value, earliest) < 0) earliest = value;
    if (latest === undefined || compareText(value, latest) > 0) latest = value;
  }
  return earliest !== undefined && latest !== undefined
    ? { fetchedFrom: earliest, fetchedTo: latest }
    : undefined;
}

function formatOptionalText(value: string | null): string {
  return value === null ? 'n/a' : escapeMarkdownInline(value);
}

function formatOptionalValue(value: number | boolean | null): string {
  return value === null ? 'n/a' : String(value);
}

export const getInsiderActivity = tool(TOOL_NAME, {
  description:
    "US-equity insider activity for one symbol in two modes (one Finnhub request per call). 'transactions': individual Form 4/5 filing rows where `from`/`to` filter `transactionDate` (not `filingDate`), `filingId` is the shared accession number across rows of one filing, `price` 0 is preserved as unreported, and blank upstream `currency` maps to null; `totalCount`, `fetchedFrom`, and `fetchedTo` describe only the fetched rows without guaranteeing upstream completeness (Finnhub documents 100 rows per call while live responses can exceed that). 'sentiment': monthly insider sentiment (`change` and `mspr` in −100 to 100), filtered locally to the inclusive requested `YYYY-MM` bounds because Finnhub can ignore mid-year month bounds; missing months are listed in `monthsWithoutData` rather than zero-filled. Unknown and quiet valid tickers both succeed with empty rows and a notice. International symbols are not on the free tier (`not_us_or_paid`). Resolve a company name with finnhub_search_symbols first.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    symbol: z
      .string()
      .trim()
      .toUpperCase()
      .min(1)
      .describe(
        'Required nonblank US stock ticker (e.g., "AAPL", "DAL", "BRK.B"), trimmed and uppercased with punctuation preserved. Single symbol only (no commas). Resolve a company name with finnhub_search_symbols first.',
      ),
    mode: z
      .enum(['transactions', 'sentiment'])
      .describe(
        "'transactions' = individual insider transactions (default window: last 90 UTC days). 'sentiment' = monthly insider sentiment (default window: last 365 UTC days).",
      ),
    from: z
      .string()
      .optional()
      .describe(
        'Inclusive UTC window start (YYYY-MM-DD). Omitted or empty defaults to today − 90 days in `transactions` mode or today − 365 days in `sentiment` mode. Filters `transactionDate` in `transactions` mode and inclusive `YYYY-MM` bounds in `sentiment` mode.',
      ),
    to: z
      .string()
      .optional()
      .describe(
        'Inclusive UTC window end (YYYY-MM-DD). Omitted or empty defaults to today in UTC. Filters `transactionDate` in `transactions` mode and inclusive `YYYY-MM` bounds in `sentiment` mode.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(50)
      .describe(
        'Maximum rows to return per page (default 50; capped at 1,000 in `transactions` mode and uncapped in `sentiment` mode). Oversized transaction limits are clamped with a notice unless `FINNHUB_CLAMP_LIMITS` is disabled.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Zero-based offset into the sorted rows (default 0). Use `nextOffset` with the same query to continue. Each page refetches upstream data.',
      ),
  }),
  output: z.object({
    mode: z.enum(['transactions', 'sentiment']).describe('The mode used (echo of input).'),
    symbol: z.string().describe('The symbol queried, trimmed and uppercased.'),
    transactions: z
      .array(InsiderTransactionSchema)
      .optional()
      .describe(
        'Present in `transactions` mode. Sorted by `transactionDate` descending, `filingDate` descending, then deterministic tie-breakers (nulls last).',
      ),
    sentiment: z
      .array(InsiderSentimentSchema)
      .optional()
      .describe(
        'Present in `sentiment` mode. Observations within the inclusive requested `YYYY-MM` bounds, sorted by `year` descending, `month` descending, then deterministic tie-breakers.',
      ),
    monthsWithoutData: z
      .array(z.string())
      .optional()
      .describe(
        'Present in `sentiment` mode. Ascending `YYYY-MM` months within the inclusive requested `[from, to]` month range that have no observation before local paging. Never zero-filled or labeled neutral.',
      ),
  }),

  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Number of fetched rows (`transactions`) or retained in-window rows (`sentiment`) before local paging.',
      ),
    truncated: z.boolean().optional().describe('True when rows remain after this page.'),
    shown: z.number().optional().describe('Number of rows returned on this page.'),
    cap: z.number().optional().describe('The page limit that was applied.'),
    notice: z
      .string()
      .optional()
      .describe(
        'Joined guidance about limit clamping, symbol substitution, empty windows, or pagination.',
      ),
    ...windowPageEnrichment,
    from: z.string().optional().describe('Resolved inclusive UTC start date (YYYY-MM-DD).'),
    to: z.string().optional().describe('Resolved inclusive UTC end date (YYYY-MM-DD).'),
  },
  enrichmentTrailer: escapedNoticeTrailer,

  errors: [
    {
      reason: 'multiple_symbols',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The `symbol` parameter contains a comma separating multiple tickers.',
      recovery:
        'Pass a single US ticker in symbol (e.g., "AAPL") and call this tool once per symbol.',
    },
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A `from` or `to` bound is not a real YYYY-MM-DD calendar date.',
      recovery: 'Use a real UTC calendar date in YYYY-MM-DD format, or omit it for the default.',
    },
    {
      reason: 'inverted_date_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The resolved `from` date is later than the resolved `to` date.',
      recovery: 'Choose a from date on or before the to date.',
    },
    {
      reason: 'limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: `Transactions mode requested a limit above ${TRANSACTIONS_LIMIT_CAP} while FINNHUB_CLAMP_LIMITS is disabled.`,
      recovery: `Use a limit of ${TRANSACTIONS_LIMIT_CAP} or less and continue with nextOffset, or enable FINNHUB_CLAMP_LIMITS to clamp automatically.`,
    },
    {
      reason: 'not_us_or_paid',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Upstream HTTP 403 — international or paid-only symbol.',
      recovery: 'Free tier covers US equities only; use a US symbol or a paid plan.',
    },
  ],

  async handler(input, ctx) {
    if (hasMultipleSymbols(input.symbol)) {
      throw ctx.fail('multiple_symbols', `Expected a single symbol, received "${input.symbol}".`, {
        symbol: input.symbol,
        ...ctx.recoveryFor('multiple_symbols'),
      });
    }

    const fromDays =
      input.mode === 'transactions' ? TRANSACTIONS_DEFAULT_DAYS : SENTIMENT_DEFAULT_DAYS;
    let from: string;
    let to: string;
    try {
      ({ from, to } = dateWindow(input, fromDays, 0));
    } catch (err) {
      if (err instanceof McpError && err.data?.reason === 'invalid_date') {
        throw ctx.fail(
          'invalid_date',
          err.message,
          { ...err.data, ...ctx.recoveryFor('invalid_date') },
          { cause: err },
        );
      }
      if (err instanceof McpError && err.data?.reason === 'inverted_date_window') {
        throw ctx.fail(
          'inverted_date_window',
          err.message,
          { ...err.data, ...ctx.recoveryFor('inverted_date_window') },
          { cause: err },
        );
      }
      throw err;
    }

    const service = getFinnhubService();

    if (input.mode === 'transactions') {
      const limitResolution = resolveClampedLimit(
        input.limit,
        TRANSACTIONS_LIMIT_CAP,
        TOOL_NAME,
        'transactions',
        ctx,
      );
      if (limitResolution === null) {
        throw ctx.fail(
          'limit_exceeded',
          `Requested limit ${input.limit} exceeds the ${TRANSACTIONS_LIMIT_CAP}-row cap for transactions mode while FINNHUB_CLAMP_LIMITS is disabled.`,
          {
            requested: input.limit,
            cap: TRANSACTIONS_LIMIT_CAP,
            ...ctx.recoveryFor('limit_exceeded'),
          },
        );
      }
      const { appliedLimit, clamped } = limitResolution;

      let response: Awaited<ReturnType<typeof service.insiderTransactions>>;
      try {
        response = await service.insiderTransactions(input.symbol, from, to, ctx);
      } catch (err) {
        if (err instanceof McpError && err.code === JsonRpcErrorCode.Forbidden) {
          throw ctx.fail(
            'not_us_or_paid',
            undefined,
            { symbol: input.symbol, ...ctx.recoveryFor('not_us_or_paid') },
            { cause: err },
          );
        }
        throw err;
      }

      const rows = response.data.map(normalizeTransaction).toSorted(compareTransactions);
      const coverage = dateCoverage(rows.map((row) => row.transactionDate));
      const notices = [
        clamped && formatClampNotice(input.limit, appliedLimit, rows.length, input.offset ?? 0),
        symbolSubstitutionNotice(input.symbol, [response.symbol, ...rows.map((row) => row.symbol)]),
        rows.length === 0 &&
          `No insider transactions for "${input.symbol}" between ${from} and ${to}. Unknown and quiet valid tickers both return empty results; verify the ticker with finnhub_search_symbols or widen the date window.`,
      ];

      ctx.enrich({ from, to });
      const page = pageWindow(rows, { limit: appliedLimit, offset: input.offset }, ctx, {
        ...(coverage !== undefined && { coverage }),
        notices,
      });

      ctx.log.info('Insider activity fetched', {
        mode: input.mode,
        symbol: input.symbol,
        from,
        to,
        total: rows.length,
        returned: page.length,
      });

      return { mode: 'transactions' as const, symbol: input.symbol, transactions: page };
    }

    let response: Awaited<ReturnType<typeof service.insiderSentiment>>;
    try {
      response = await service.insiderSentiment(input.symbol, from, to, ctx);
    } catch (err) {
      if (err instanceof McpError && err.code === JsonRpcErrorCode.Forbidden) {
        throw ctx.fail(
          'not_us_or_paid',
          undefined,
          { symbol: input.symbol, ...ctx.recoveryFor('not_us_or_paid') },
          { cause: err },
        );
      }
      throw err;
    }

    // Finnhub can ignore mid-year month bounds within a year; enforce inclusive YYYY-MM locally.
    const startMonth = parseIsoMonthIndex(from);
    const endMonth = parseIsoMonthIndex(to);
    const presentMonths = new Set<number>();
    const retained: InsiderSentiment[] = [];
    for (const raw of response.data) {
      if (
        !Number.isInteger(raw.year) ||
        !Number.isInteger(raw.month) ||
        raw.month < 1 ||
        raw.month > 12
      )
        continue;
      const monthIndex = toMonthIndex(raw.year, raw.month);
      if (monthIndex < startMonth || monthIndex > endMonth) continue;
      presentMonths.add(monthIndex);
      retained.push(normalizeSentiment(raw));
    }

    const monthsWithoutData: string[] = [];
    for (let monthIndex = startMonth; monthIndex <= endMonth; monthIndex++) {
      if (!presentMonths.has(monthIndex)) {
        monthsWithoutData.push(formatYearMonth(Math.floor(monthIndex / 12), (monthIndex % 12) + 1));
      }
    }

    const rows = retained.toSorted(compareSentiment);
    const coverage = dateCoverage(rows.map((row) => formatYearMonth(row.year, row.month)));
    const notices = [
      symbolSubstitutionNotice(input.symbol, [response.symbol, ...rows.map((row) => row.symbol)]),
      rows.length === 0 &&
        `No insider sentiment observations for "${input.symbol}" between ${from} and ${to}. Unknown and quiet valid tickers both return empty results; verify the ticker with finnhub_search_symbols or widen the date window.`,
    ];

    ctx.enrich({ from, to });
    const page = pageWindow(rows, { limit: input.limit, offset: input.offset }, ctx, {
      ...(coverage !== undefined && { coverage }),
      notices,
    });

    ctx.log.info('Insider activity fetched', {
      mode: input.mode,
      symbol: input.symbol,
      from,
      to,
      total: rows.length,
      returned: page.length,
    });

    return {
      mode: 'sentiment' as const,
      symbol: input.symbol,
      sentiment: page,
      monthsWithoutData,
    };
  },

  format: (result) => {
    const lines: string[] = [
      `**${escapeMarkdownInline(result.symbol)}** insider activity (${result.mode})`,
    ];

    if (result.transactions !== undefined) {
      if (result.transactions.length === 0) {
        lines.push('No insider transactions on this page.');
      } else {
        for (const t of result.transactions) {
          lines.push(
            `- ${formatOptionalText(t.transactionDate)} (filed ${formatOptionalText(t.filingDate)}) | ${formatOptionalText(t.symbol)} | ${formatOptionalText(t.name)} | code ${formatOptionalText(t.transactionCode)} | change ${formatOptionalValue(t.change)} | shares held ${formatOptionalValue(t.sharesHeld)} | price ${formatOptionalValue(t.price)} | currency ${formatOptionalText(t.currency)} | derivative ${formatOptionalValue(t.isDerivative)} | source ${formatOptionalText(t.source)} | filing ${formatOptionalText(t.filingId)}`,
          );
        }
      }
    }

    if (result.sentiment !== undefined) {
      if (result.sentiment.length === 0) {
        lines.push('No insider sentiment observations on this page.');
      } else {
        for (const s of result.sentiment) {
          lines.push(
            `- ${formatYearMonth(s.year, s.month)} | ${formatOptionalText(s.symbol)} | change ${s.change} | mspr ${s.mspr}`,
          );
        }
      }
    }

    if (result.monthsWithoutData !== undefined) {
      lines.push(
        result.monthsWithoutData.length === 0
          ? 'Months without data: none'
          : `Months without data: ${result.monthsWithoutData.map((month) => escapeMarkdownInline(month)).join(', ')}`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
