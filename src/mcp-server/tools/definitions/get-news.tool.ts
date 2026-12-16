/**
 * @fileoverview finnhub_get_news — financial news in two modes. `company`:
 * recent articles for one symbol over a date range. `market`: broad market
 * headlines by category. Mode-consolidated; both share the article shape.
 * @module mcp-server/tools/definitions/get-news.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import {
  dateWindow,
  subtractUtcMonths,
  utcDateRangeEpochBounds,
} from '@/services/finnhub/date-window.js';
import { getFinnhubService } from '@/services/finnhub/finnhub-service.js';
import { normalizeArticleText } from '@/services/finnhub/normalize-article-text.js';
import type { FinnhubNewsArticle } from '@/services/finnhub/types.js';
import {
  compareText,
  escapedNoticeTrailer,
  hasMultipleSymbols,
  ignoredFiltersNotice,
} from './tool-helpers.js';
import {
  formatClampNotice,
  pageWindow,
  resolveClampedLimit,
  windowPageEnrichment,
} from './window-page.js';

const NEWS_PAGE_LIMIT = 250;
const COMPANY_FREE_HISTORY_MONTHS = 12;

function isoTimestamp(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function articleTie(a: FinnhubNewsArticle, b: FinnhubNewsArticle): number {
  const idOrder = a.id === b.id ? 0 : (a.id ?? Infinity) - (b.id ?? Infinity);
  return (
    idOrder ||
    compareText(a.headline, b.headline) ||
    compareText(a.url, b.url) ||
    compareText(a.source, b.source) ||
    compareText(a.summary ?? '', b.summary ?? '') ||
    compareText(a.category ?? '', b.category ?? '') ||
    compareText(a.related ?? '', b.related ?? '')
  );
}

/** Normalize a raw Finnhub article to the output shape (epoch → ISO). */
function normalizeArticle(a: FinnhubNewsArticle): {
  headline: string;
  source: string;
  datetime: string;
  summary: string;
  url: string;
  category?: string;
  related?: string;
} {
  return {
    headline: normalizeArticleText(a.headline),
    source: a.source,
    datetime: isoTimestamp(a.datetime),
    summary: normalizeArticleText(a.summary ?? ''),
    url: a.url,
    ...(a.category ? { category: a.category } : {}),
    ...(a.related ? { related: a.related } : {}),
  };
}

export const getNews = tool('finnhub_get_news', {
  description:
    "Financial news in two modes. 'company': recent articles for one symbol over a date range — headline, source, datetime, summary, URL (\"what's driving AAPL today?\"); requires `symbol` (free tier covers about 1 year of history). 'market': broad market headlines by category (general, forex, crypto, merger); uses `category`. Resolve a company name with finnhub_search_symbols first for company mode.",
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    mode: z
      .enum(['company', 'market'])
      .describe(
        "'company' = recent articles for one symbol over a date range (requires `symbol`). 'market' = broad headlines by `category`.",
      ),
    symbol: z
      .string()
      .trim()
      .toUpperCase()
      .optional()
      .describe(
        'Required and nonblank for `company` mode. Single US ticker, trimmed and uppercased with punctuation preserved (comma-separated lists are rejected in company mode). Ignored with a notice in `market` mode.',
      ),
    from: z
      .string()
      .optional()
      .describe(
        'Company mode: window start (YYYY-MM-DD, inclusive UTC day). Omitted or empty defaults to today − 7 days in UTC. Ignored with a notice in `market` mode.',
      ),
    to: z
      .string()
      .optional()
      .describe(
        'Company mode: window end (YYYY-MM-DD, inclusive UTC day). Omitted or empty defaults to today in UTC. Ignored with a notice in `market` mode.',
      ),
    category: z
      .enum(['general', 'forex', 'crypto', 'merger'])
      .default('general')
      .describe(
        'Market mode: news category. See finnhub://news-categories. Non-default values are ignored with a notice in `company` mode.',
      ),
    limit: z
      .number()
      .int()
      .min(1)
      .default(15)
      .describe(
        `Max articles per page. Default 15 — news lists run long; keep context lean. Capped at ${NEWS_PAGE_LIMIT} in both modes (larger values clamp unless FINNHUB_CLAMP_LIMITS=false).`,
      ),
    offset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe(
        'Zero-based article offset for both modes (default 0). Use nextOffset to continue. Each page refetches Finnhub, so results may shift.',
      ),
  }),
  output: z.object({
    mode: z.enum(['company', 'market']).describe('The mode used (echo of input).'),
    articles: z
      .array(
        z
          .object({
            headline: z.string().describe('Article headline as text.'),
            source: z.string().describe('Publisher name.'),
            datetime: z.string().describe('Publish time, ISO 8601.'),
            summary: z.string().describe('Article summary as text (may be empty).'),
            url: z.string().describe('Link to the article.'),
            category: z
              .string()
              .optional()
              .describe(
                'Finnhub category tag (market mode). Note: the response category may differ from the requested category (e.g., "business" for a "general" request).',
              ),
            related: z.string().optional().describe('Related symbol(s) Finnhub tagged.'),
          })
          .describe('A single news article.'),
      )
      .describe('Articles, newest first.'),
  }),

  enrichment: {
    symbol: z.string().optional().describe('Normalized ticker sent to Finnhub in company mode.'),
    from: z
      .string()
      .optional()
      .describe('Resolved UTC window start date (YYYY-MM-DD) sent to Finnhub in company mode.'),
    to: z
      .string()
      .optional()
      .describe('Resolved UTC window end date (YYYY-MM-DD) sent to Finnhub in company mode.'),
    category: z.string().optional().describe('Category sent to Finnhub in market mode.'),
    ...windowPageEnrichment,
    totalCount: z
      .number()
      .describe(
        'Articles fetched from Finnhub (and retained within the requested UTC date window in company mode) before local paging.',
      ),
    truncated: z
      .boolean()
      .optional()
      .describe('True when fetched articles remain after this page.'),
    shown: z.number().optional().describe('Number of articles returned.'),
    cap: z.number().optional().describe('The limit that was applied.'),
    notice: z
      .string()
      .optional()
      .describe('Ignored-filter, empty-result, upstream coverage, or paging guidance.'),
  },
  enrichmentTrailer: escapedNoticeTrailer,

  errors: [
    {
      reason: 'invalid_date',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A company-news date bound is not a real YYYY-MM-DD calendar date.',
      recovery: 'Use YYYY-MM-DD for a real calendar date.',
      thrownBy: 'service',
    },
    {
      reason: 'inverted_date_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The resolved company-news start date is later than the end date.',
      recovery: 'Choose a start date on or before the end date.',
      thrownBy: 'service',
    },
    {
      reason: 'missing_symbol',
      code: JsonRpcErrorCode.ValidationError,
      when: "mode 'company' was requested without a symbol.",
      recovery: 'Provide a symbol for company mode, or switch to mode: market with a category.',
    },
    {
      reason: 'multiple_symbols',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The `symbol` parameter contains a comma-separated list of tickers in company mode.',
      recovery:
        'Pass a single ticker in symbol (for example, "AAPL") and call the tool separately for each additional ticker.',
    },
    {
      reason: 'limit_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: `Requested more than ${NEWS_PAGE_LIMIT} articles per page with FINNHUB_CLAMP_LIMITS disabled.`,
      recovery: `Use a limit of ${NEWS_PAGE_LIMIT} or less and continue with nextOffset, or enable FINNHUB_CLAMP_LIMITS to clamp automatically.`,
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
    let page: FinnhubNewsArticle[];
    let total: number;

    if (input.mode === 'company') {
      if (!input.symbol) {
        throw ctx.fail('missing_symbol', undefined, {
          ...ctx.recoveryFor('missing_symbol'),
        });
      }
      const symbol = input.symbol;
      if (hasMultipleSymbols(symbol)) {
        throw ctx.fail(
          'multiple_symbols',
          'The symbol parameter accepts one ticker at a time (for example, "AAPL"), not a comma-separated list.',
          { symbol, ...ctx.recoveryFor('multiple_symbols') },
        );
      }
      const { from, to, now } = dateWindow(input, -7, 0);
      const limitResult = resolveClampedLimit(
        input.limit,
        NEWS_PAGE_LIMIT,
        'finnhub_get_news',
        'company',
        ctx,
      );
      if (limitResult === null) {
        throw ctx.fail(
          'limit_exceeded',
          `Company news allows at most ${NEWS_PAGE_LIMIT} articles per page when FINNHUB_CLAMP_LIMITS is disabled.`,
          { requested: input.limit, cap: NEWS_PAGE_LIMIT, ...ctx.recoveryFor('limit_exceeded') },
        );
      }
      let raw: FinnhubNewsArticle[];
      try {
        raw = await service.companyNews(symbol, from, to, ctx);
      } catch (err) {
        if (err instanceof McpError && err.code === JsonRpcErrorCode.Forbidden) {
          throw ctx.fail('not_us_or_paid', undefined, {
            symbol,
            ...ctx.recoveryFor('not_us_or_paid'),
          });
        }
        throw err;
      }

      const { startSec, endExclusiveSec } = utcDateRangeEpochBounds(from, to);
      const rows = raw
        .filter((a) => a.datetime >= startSec && a.datetime < endExclusiveSec)
        .toSorted((a, b) => b.datetime - a.datetime || articleTie(a, b));

      ctx.enrich({ symbol, from, to });

      const newest = rows[0];
      const oldest = rows.at(-1);
      const historyBoundary = subtractUtcMonths(now, COMPANY_FREE_HISTORY_MONTHS);
      const hasRowBeforeBoundary =
        oldest !== undefined && isoTimestamp(oldest.datetime).slice(0, 10) < historyBoundary;
      const pastFreeHistory = from < historyBoundary && !hasRowBeforeBoundary;

      const notices: Array<string | undefined | false> = [
        input.category !== 'general' && ignoredFiltersNotice(['category'], 'company', 'market'),
        limitResult.clamped &&
          formatClampNotice(input.limit, limitResult.appliedLimit, rows.length, input.offset ?? 0),
      ];
      if (!newest || !oldest) {
        notices.push(
          pastFreeHistory
            ? `No articles for "${symbol}" between ${from} and ${to}.`
            : `No articles for "${symbol}" between ${from} and ${to}. Widen the date range.`,
        );
      }
      if (pastFreeHistory) {
        notices.push(
          `Finnhub's free plan covers about 1 year of company-news history (dates before ${historyBoundary} UTC may be omitted; earlier dates may require a paid plan).`,
        );
      }
      if (newest && oldest) {
        notices.push(
          'Finnhub may omit articles in the requested window. Try a narrower window or an earlier to date for older articles.',
        );
      }

      page = pageWindow(rows, { limit: limitResult.appliedLimit, offset: input.offset }, ctx, {
        ...(newest && oldest
          ? {
              coverage: {
                fetchedFrom: isoTimestamp(oldest.datetime),
                fetchedTo: isoTimestamp(newest.datetime),
              },
            }
          : {}),
        notices,
      });
      total = rows.length;
    } else {
      const limitResult = resolveClampedLimit(
        input.limit,
        NEWS_PAGE_LIMIT,
        'finnhub_get_news',
        'market',
        ctx,
      );
      if (limitResult === null) {
        throw ctx.fail(
          'limit_exceeded',
          `Market news allows at most ${NEWS_PAGE_LIMIT} articles per page when FINNHUB_CLAMP_LIMITS is disabled.`,
          { requested: input.limit, cap: NEWS_PAGE_LIMIT, ...ctx.recoveryFor('limit_exceeded') },
        );
      }
      const raw = await service.marketNews(input.category, ctx);
      const rows = raw.toSorted((a, b) => b.datetime - a.datetime || articleTie(a, b));
      total = rows.length;

      ctx.enrich({ category: input.category });
      const ignored: string[] = [];
      if (input.symbol) ignored.push('symbol');
      if (input.from?.trim()) ignored.push('from');
      if (input.to?.trim()) ignored.push('to');

      const notices: Array<string | undefined | false> = [
        ignoredFiltersNotice(ignored, 'market', 'company'),
        limitResult.clamped &&
          formatClampNotice(input.limit, limitResult.appliedLimit, total, input.offset ?? 0),
        total === 0 && `No articles in the "${input.category}" category right now.`,
      ];

      page = pageWindow(rows, { limit: limitResult.appliedLimit, offset: input.offset }, ctx, {
        notices,
      });
    }

    ctx.log.info('News fetched', {
      mode: input.mode,
      total,
      returned: page.length,
    });

    return { mode: input.mode, articles: page.map(normalizeArticle) };
  },

  format: (result) => {
    const header = `**${result.mode} news**`;
    if (result.articles.length === 0) {
      return [{ type: 'text', text: `${header}\nNo articles on this page.` }];
    }
    const lines: string[] = [header, ''];
    for (const a of result.articles) {
      const headline = a.headline ? `**${escapeMarkdownInline(a.headline)}** ` : '';
      const tag = a.category ? ` ${escapeMarkdownInline(`[${a.category}]`)}` : '';
      const related = a.related ? ` · related: ${escapeMarkdownInline(a.related)}` : '';
      lines.push(`${headline}— ${escapeMarkdownInline(a.source)}, ${a.datetime}${tag}${related}`);
      if (a.summary) lines.push('', escapeMarkdownInline(a.summary));
      lines.push('', markdownLink(a.url, a.url));
      lines.push('');
    }
    return [{ type: 'text', text: lines.join('\n').trimEnd() }];
  },
});
