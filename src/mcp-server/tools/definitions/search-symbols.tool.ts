/**
 * @fileoverview finnhub_search_symbols — resolve a company name or partial
 * ticker to Finnhub stock symbols. The entry point the rest of the surface
 * depends on: users say "Microsoft", the other tools need "MSFT".
 * @module mcp-server/tools/definitions/search-symbols.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getFinnhubService } from '@/services/finnhub/finnhub-service.js';
import { escapedNoticeTrailer } from './tool-helpers.js';
import {
  formatClampNotice,
  nextOffsetEnrichment,
  pageWindow,
  resolveClampedLimit,
} from './window-page.js';

/** Finnhub uses `.A` and `.B` for US class-share symbols as well as dots for exchanges. */
const US_CLASS_SHARE_SYMBOL = /^[A-Z]+\.[AB]$/;
const SEARCH_PAGE_LIMIT = 250;
const BLANK_QUERY_MESSAGE =
  'Search query must not be blank. Provide a company name or ticker fragment, such as "Apple" or "AAPL".';

export const searchSymbols = tool('finnhub_search_symbols', {
  description:
    'Resolve a company name or partial ticker to Finnhub stock symbols. Returns matched symbols with display symbol, description, and security type. Exact ticker matches rank first, then likely-US Common Stock. Each result carries isLikelyUS, a symbol-format heuristic for likely free-tier availability; quote and profile responses remain authoritative.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    query: z
      .string()
      .min(1, { message: BLANK_QUERY_MESSAGE })
      .max(20, {
        message:
          'Finnhub search queries are limited to 20 characters. Use a shorter company name or ticker fragment.',
      })
      .refine((value) => value.length === 0 || value.trim().length > 0, {
        message: BLANK_QUERY_MESSAGE,
      })
      .describe(
        'Company name (e.g., "Apple"), partial name ("micro"), or ticker fragment, up to 20 characters. Must contain at least one non-whitespace character; forwarded verbatim without trimming. Finnhub full-text matches across symbols and descriptions. Use this first when you have a company name, not a ticker — the rest of the tools need a symbol.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(10)
      .describe(
        `Max symbols to return after ranking. Default 10; capped at ${SEARCH_PAGE_LIMIT} per page (larger values clamp unless FINNHUB_CLAMP_LIMITS=false).`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        'Zero-based offset in fetched matches after ranking. Omitted starts at the first match; each page refetches upstream data and rows may shift.',
      ),
    exchange: z
      .string()
      .optional()
      .describe(
        'Finnhub exchange code, e.g. "US" for US listings. Omit or leave blank for global search. A filtered company-name search can miss listings found by a ticker search.',
      ),
  }),
  output: z.object({
    exchange: z.string().optional().describe('Exchange filter sent to Finnhub, when applied.'),
    results: z
      .array(
        z
          .object({
            symbol: z
              .string()
              .describe(
                'Finnhub symbol — pass this to finnhub_get_quote / _company / _earnings / _news / _recommendations / _insider_activity.',
              ),
            displaySymbol: z
              .string()
              .describe(
                'Human-facing ticker as shown on its exchange (e.g., "AAPL", "603020.SS").',
              ),
            description: z.string().describe('Company / security name.'),
            type: z
              .string()
              .describe(
                'Security type (e.g., "Common Stock", "ETP", "ETF"). Empty string when Finnhub omits it.',
              ),
            isLikelyUS: z
              .boolean()
              .describe(
                'Symbol-format heuristic for likely US free-tier availability. Plain tickers and `.A`/`.B` class-share symbols are likely US; recognized exchange suffixes such as `.SS`, `.T`, and `.L` are not. Quote and profile responses remain authoritative.',
              ),
          })
          .describe('A single matched symbol.'),
      )
      .describe(
        'Exact ticker matches first, then likely-US Common Stock, then other matches. Finnhub order is preserved within each group.',
      ),
  }),
  enrichment: {
    totalCount: z
      .number()
      .describe('Total matches Finnhub reported (its `count`), before local paging.'),
    truncated: z
      .boolean()
      .optional()
      .describe('True when more fetched matches remain past this page.'),
    shown: z.number().optional().describe('Number of symbols returned on this page.'),
    cap: z.number().optional().describe('The limit applied to this page.'),
    notice: z
      .string()
      .optional()
      .describe('Guidance about empty matches, limit clamping, continuation, or exhausted pages.'),
    ...nextOffsetEnrichment,
  },
  enrichmentTrailer: escapedNoticeTrailer,

  errors: [
    {
      reason: 'limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: `Requested more than ${SEARCH_PAGE_LIMIT} symbols while FINNHUB_CLAMP_LIMITS is false.`,
      recovery: `Use a limit of ${SEARCH_PAGE_LIMIT} or less and continue with nextOffset, or enable FINNHUB_CLAMP_LIMITS to clamp automatically.`,
    },
  ],

  async handler(input, ctx) {
    const limitCheck = resolveClampedLimit(
      input.limit,
      SEARCH_PAGE_LIMIT,
      'finnhub_search_symbols',
      undefined,
      ctx,
    );
    if (limitCheck === null) {
      throw ctx.fail(
        'limit_exceeded',
        `Requested limit ${input.limit} exceeds the ${SEARCH_PAGE_LIMIT}-symbol cap while FINNHUB_CLAMP_LIMITS is false.`,
        {
          requested: input.limit,
          cap: SEARCH_PAGE_LIMIT,
          ...ctx.recoveryFor('limit_exceeded'),
        },
      );
    }

    const exchange = input.exchange?.trim().toUpperCase() || undefined;
    const { count, result } = await getFinnhubService().search(input.query, ctx, exchange);

    const mapped = result.map((match) => ({
      symbol: match.symbol,
      displaySymbol: match.displaySymbol,
      description: match.description,
      type: match.type,
      isLikelyUS: !match.symbol.includes('.') || US_CLASS_SHARE_SYMBOL.test(match.symbol),
    }));

    const query = input.query.toUpperCase();
    const rank = (r: (typeof mapped)[number]): number => {
      if (r.symbol.toUpperCase() === query || r.displaySymbol.toUpperCase() === query) return 0;
      return r.isLikelyUS && r.type === 'Common Stock' ? 1 : 2;
    };
    mapped.sort((a, b) => rank(a) - rank(b));

    const clampNotice = limitCheck.clamped
      ? formatClampNotice(input.limit, limitCheck.appliedLimit, mapped.length, input.offset ?? 0)
      : undefined;
    let emptyNotice: string | undefined;
    if (mapped.length === 0) {
      if (count > 0) {
        emptyNotice = `Finnhub reported ${count} matching ${count === 1 ? 'symbol' : 'symbols'} for "${input.query}", but returned no rows to display${exchange ? ` on exchange "${exchange}"` : ''}.`;
      } else if (exchange) {
        emptyNotice = `No symbols matched "${input.query}" on exchange "${exchange}". Use US for US listings, or omit exchange to search globally.`;
      } else {
        emptyNotice = `No symbols matched "${input.query}". Try the company's common name or a ticker fragment.`;
      }
    }

    const results = pageWindow(
      mapped,
      { limit: limitCheck.appliedLimit, offset: input.offset },
      ctx,
      {
        totalCount: count,
        notices: [clampNotice, emptyNotice],
      },
    );

    ctx.log.info('Symbol search complete', {
      query: input.query,
      count,
      returned: results.length,
    });

    return { ...(exchange && { exchange }), results };
  },

  format: (result) => {
    const lines: string[] = [];
    if (result.exchange) lines.push(`Exchange: ${escapeMarkdownInline(result.exchange)}`, '');
    if (result.results.length === 0) lines.push('No matching symbols on this page.');
    for (const r of result.results) {
      const region = r.isLikelyUS
        ? 'likely US (symbol heuristic)'
        : 'not likely US (exchange-suffix heuristic)';
      const type = r.type ? escapeMarkdownInline(r.type) : 'Unknown type';
      lines.push(
        `**${escapeMarkdownInline(r.symbol)}** — ${escapeMarkdownInline(r.description)} (${type}, ${region}) · display: ${escapeMarkdownInline(r.displaySymbol)}`,
      );
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
