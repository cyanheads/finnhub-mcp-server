/**
 * @fileoverview finnhub_get_recommendations — analyst recommendation trends for
 * one US symbol: strong-buy / buy / hold / sell / strong-sell counts per month,
 * newest first. The consensus view to pair with the live quote and fundamentals.
 * @module mcp-server/tools/definitions/get-recommendations.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getFinnhubService } from '@/services/finnhub/finnhub-service.js';
import {
  compareNullableNumber,
  compareNullableText,
  compareText,
  escapedNoticeTrailer,
  hasMultipleSymbols,
  normalizeOptionalTicker,
  symbolSubstitutionNotice,
} from './tool-helpers.js';
import { nextOffsetEnrichment, pageWindow } from './window-page.js';

export const getRecommendations = tool('finnhub_get_recommendations', {
  description:
    'Analyst recommendation trends for one US symbol: strong-buy / buy / hold / sell / strong-sell counts per month, newest first. The consensus view to pair with the live quote and fundamentals from finnhub_get_company. Resolve a company name with finnhub_search_symbols first.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    symbol: z
      .string()
      .trim()
      .toUpperCase()
      .min(1)
      .describe(
        'US stock ticker (e.g., "AAPL"), trimmed and uppercased with punctuation preserved. Resolve a name with finnhub_search_symbols first.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(12)
      .describe(
        'Maximum months to return from available upstream history, newest first (default 12). Increasing the limit can return more rows within Finnhub’s available history.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Zero-based offset in fetched months, newest first. Omitted starts at the newest month; each page refetches upstream data and rows may shift.',
      ),
  }),
  output: z.object({
    symbol: z.string().describe('The symbol queried, trimmed and uppercased.'),
    trends: z
      .array(
        z
          .object({
            symbol: z
              .string()
              .nullable()
              .describe(
                'Symbol returned by Finnhub for this recommendation row, trimmed. Can differ from the queried `symbol` (e.g., "BRK.A" for "BRK.B"). Null when omitted.',
              ),
            period: z.string().describe('Month the consensus is for (YYYY-MM-DD, first of month).'),
            strongBuy: z
              .number()
              .describe('Number of analysts with a Strong Buy rating this month.'),
            buy: z.number().describe('Number of analysts with a Buy rating this month.'),
            hold: z.number().describe('Number of analysts with a Hold rating this month.'),
            sell: z.number().describe('Number of analysts with a Sell rating this month.'),
            strongSell: z
              .number()
              .describe('Number of analysts with a Strong Sell rating this month.'),
          })
          .describe('One month of analyst recommendation counts.'),
      )
      .describe(
        'Recommendation counts per month, newest first. History depth depends on Finnhub coverage.',
      ),
  }),

  enrichment: {
    totalCount: z.number().describe('Total months available before local paging.'),
    truncated: z
      .boolean()
      .optional()
      .describe('True when more fetched months remain past this page.'),
    shown: z.number().optional().describe('Number of months returned on this page.'),
    cap: z.number().optional().describe('The limit applied to this page.'),
    notice: z
      .string()
      .optional()
      .describe('Guidance about returned-ticker substitution, continuation, or exhausted pages.'),
    ...nextOffsetEnrichment,
  },
  enrichmentTrailer: escapedNoticeTrailer,

  errors: [
    {
      reason: 'multiple_symbols',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The `symbol` parameter contained a comma separating multiple tickers.',
      recovery: 'Pass a single ticker in symbol (e.g., "AAPL") and call the tool once per symbol.',
    },
    {
      reason: 'no_coverage',
      code: JsonRpcErrorCode.NotFound,
      when: 'Endpoint returned an empty array — no analyst coverage for the symbol.',
      recovery:
        'Verify the ticker with finnhub_search_symbols. ETFs, funds, or trusts may lack analyst coverage, as may thinly-traded or newly-listed stocks; try finnhub_get_quote for price data.',
    },
    {
      reason: 'not_us_or_paid',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Upstream HTTP 403 — international or paid-only symbol.',
      recovery: 'Free tier is US equities only; use a US symbol or a paid plan.',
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
    let raw: Awaited<ReturnType<typeof service.recommendations>>;
    try {
      raw = await service.recommendations(input.symbol, ctx);
    } catch (err) {
      if (err instanceof McpError && err.code === JsonRpcErrorCode.Forbidden) {
        throw ctx.fail('not_us_or_paid', undefined, {
          symbol: input.symbol,
          ...ctx.recoveryFor('not_us_or_paid'),
        });
      }
      throw err;
    }

    if (raw.length === 0) {
      throw ctx.fail('no_coverage', `No analyst coverage for "${input.symbol}".`, {
        symbol: input.symbol,
        ...ctx.recoveryFor('no_coverage'),
      });
    }

    const trends = raw
      .map((r) => ({
        symbol: normalizeOptionalTicker(r.symbol),
        period: r.period,
        strongBuy: r.strongBuy,
        buy: r.buy,
        hold: r.hold,
        sell: r.sell,
        strongSell: r.strongSell,
      }))
      .sort(
        (a, b) =>
          compareText(b.period, a.period) ||
          compareNullableText(a.symbol, b.symbol) ||
          compareNullableNumber(a.strongBuy, b.strongBuy) ||
          compareNullableNumber(a.buy, b.buy) ||
          compareNullableNumber(a.hold, b.hold) ||
          compareNullableNumber(a.sell, b.sell) ||
          compareNullableNumber(a.strongSell, b.strongSell),
      );

    const substitutionNotice = symbolSubstitutionNotice(
      input.symbol,
      trends.map((t) => t.symbol),
    );
    const sliced = pageWindow(trends, { limit: input.limit, offset: input.offset }, ctx, {
      notices: [substitutionNotice],
    });

    return { symbol: input.symbol, trends: sliced };
  },

  format: (result) => {
    const lines = [
      `**${escapeMarkdownInline(result.symbol)}** analyst recommendations (newest first):`,
    ];
    if (result.trends.length === 0) {
      lines.push('No recommendation trends on this page.');
    }
    for (const t of result.trends) {
      const rowSymbol = t.symbol ? ` (${escapeMarkdownInline(t.symbol)})` : '';
      lines.push(
        `- ${escapeMarkdownInline(t.period)}: ${t.strongBuy} strong-buy / ${t.buy} buy / ${t.hold} hold / ${t.sell} sell / ${t.strongSell} strong-sell${rowSymbol}`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
