/**
 * @fileoverview finnhub_get_company — full company context for one US symbol in
 * a single call: profile, headline fundamentals, and a selectable peer group. Combines
 * three endpoints so "tell me about Apple" needs one tool call, not three. The
 * profile is the spine (drives errors); metrics and peers degrade to partial.
 * @module mcp-server/tools/definitions/get-company.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  defaultIsTransient,
  escapeMarkdownInline,
  markdownImage,
  markdownLink,
} from '@cyanheads/mcp-ts-core/utils';
import { getFinnhubService } from '@/services/finnhub/finnhub-service.js';
import type { FinnhubMetricResponse } from '@/services/finnhub/types.js';
import {
  escapedNoticeTrailer,
  hasMultipleSymbols,
  joinNotices,
  normalizeOptionalTicker,
  symbolSubstitutionNotice,
} from './tool-helpers.js';

const peerGroupingSchema = z.enum(['subIndustry', 'industry', 'sector']);

/** Pick a finite numeric metric, preserving `0` and negatives and mapping absence to `null`. */
function metricNum(metric: FinnhubMetricResponse['metric'], key: string): number | null {
  const value = metric?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Deduplicate peers preserving first trimmed occurrence and excluding only the queried symbol. */
function normalizePeers(raw: readonly unknown[], queriedSymbol: string): string[] {
  const seen = new Set<string>([queriedSymbol.toUpperCase()]);
  const out: string[] = [];
  for (const entry of raw) {
    const trimmed = normalizeOptionalTicker(entry);
    if (!trimmed) continue;
    const upper = trimmed.toUpperCase();
    if (seen.has(upper)) continue;
    seen.add(upper);
    out.push(trimmed);
  }
  return out;
}

/** Summarize one failed optional sub-lookup with per-leg retryability from `defaultIsTransient`. */
function describeLegFailure(leg: 'metrics' | 'peers', reason: unknown): string {
  return defaultIsTransient(reason)
    ? `${leg} lookup failed (retryable; a retry may succeed)`
    : `${leg} lookup failed (not retryable; a retry is unlikely to help)`;
}

export const getCompany = tool('finnhub_get_company', {
  description:
    'Full company context for one US symbol in a single call: profile (ticker, name, exchange, industry, country, market cap, shares outstanding, IPO date, website, logo), headline fundamentals (P/E, P/B, EPS, 52-week range, beta, dividend yield, margins, growth), and distinct peers by sub-industry (default), industry, or sector. Resolve a company name with finnhub_search_symbols first. International symbols are not on the free tier.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  input: z.object({
    symbol: z
      .string()
      .trim()
      .toUpperCase()
      .min(1)
      .describe(
        'US stock ticker (e.g., "AAPL"), trimmed and uppercased with punctuation preserved. Resolve a company name with finnhub_search_symbols first. International symbols are not on the free tier.',
      ),
    peerGrouping: peerGroupingSchema
      .default('subIndustry')
      .describe('Peer group to request. Defaults to Finnhub’s sub-industry grouping.'),
  }),
  output: z.object({
    symbol: z.string().describe('The symbol queried, trimmed and uppercased.'),
    profile: z
      .object({
        ticker: z
          .string()
          .nullable()
          .describe(
            'Ticker returned by Finnhub on /stock/profile2, trimmed. Can differ from the queried `symbol` (e.g., "BRK.A" for "BRK.B"). Null when omitted.',
          ),
        name: z.string().describe('Company name.'),
        exchange: z.string().describe('Listing exchange (e.g., "NASDAQ NMS - GLOBAL MARKET").'),
        industry: z.string().describe('Finnhub industry classification.'),
        country: z.string().describe('Country code (e.g., "US").'),
        currency: z.string().describe('Reporting currency.'),
        marketCapitalization: z
          .number()
          .nullable()
          .describe('Market cap in millions of `currency`. Null when omitted.'),
        shareOutstanding: z
          .number()
          .nullable()
          .describe('Shares outstanding in millions. Null when omitted.'),
        ipo: z.string().nullable().describe('IPO date (YYYY-MM-DD). Null when omitted.'),
        weburl: z.string().nullable().describe('Company website. Null when omitted.'),
        logo: z.string().nullable().describe('Logo image URL. Null when omitted.'),
      })
      .describe(
        'Company profile: ticker, name, exchange, industry, country, currency, market cap, shares, IPO date, website, and logo.',
      ),
    fundamentals: z
      .object({
        symbol: z
          .string()
          .nullable()
          .describe(
            'Symbol returned by Finnhub on /stock/metric, trimmed. Can differ from the queried `symbol`. Null when omitted or metrics failed.',
          ),
        peTTM: z
          .number()
          .nullable()
          .describe(
            'Price/earnings, trailing twelve months. Finnhub does not state the accounting basis; figures can differ from earnings history.',
          ),
        pb: z
          .number()
          .nullable()
          .describe(
            "Finnhub's `metric.pb` price-to-book ratio (multiple). Null when omitted or non-numeric; does not fall back to annual or quarterly values.",
          ),
        epsTTM: z
          .number()
          .nullable()
          .describe(
            'Earnings per share, TTM. Finnhub does not state the accounting basis; figures can differ from earnings history.',
          ),
        week52High: z.number().nullable().describe('52-week high price.'),
        week52Low: z.number().nullable().describe('52-week low price.'),
        beta: z.number().nullable().describe('Beta vs. the market.'),
        dividendYieldTTM: z.number().nullable().describe('Current dividend yield %, TTM.'),
        netProfitMarginTTM: z.number().nullable().describe('Net profit margin %, TTM.'),
        grossMarginTTM: z.number().nullable().describe('Gross margin %, TTM.'),
        revenueGrowthTTMYoy: z.number().nullable().describe('Revenue growth % YoY, TTM.'),
        roeTTM: z.number().nullable().describe('Return on equity %, TTM.'),
      })
      .describe(
        'Curated headline fundamentals: source symbol, P/E, P/B, EPS, 52-week range, beta, dividend yield, margins, and growth. Every field nullable — Finnhub omits metrics for thinly-covered names.',
      ),
    peerGrouping: peerGroupingSchema.describe('The peer grouping requested from Finnhub.'),
    peers: z
      .array(z.string())
      .describe(
        'Distinct Finnhub peer symbols for the selected grouping in provider order, with the queried `symbol` excluded (case-insensitive) and duplicates removed.',
      ),
    partial: z
      .array(z.string())
      .optional()
      .describe(
        'Names of the sub-fetches that failed (e.g., ["metrics"]) when the call partially degraded. Absent on a full success.',
      ),
  }),

  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Combined notice for returned-ticker substitution or failed secondary lookups (metrics/peers) with per-leg retryability.',
      ),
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
      reason: 'symbol_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: '/stock/profile2 returned an empty object for the symbol.',
      recovery:
        'Verify the ticker with finnhub_search_symbols. ETFs, funds, or trusts may lack company profiles; try finnhub_get_quote for price data.',
    },
    {
      reason: 'not_us_or_paid',
      code: JsonRpcErrorCode.Forbidden,
      when: 'Upstream HTTP 403 — international or paid-only symbol.',
      recovery:
        "Free tier is US equities only; international symbols need a paid Finnhub plan. Try the company's US listing.",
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
    const [profileResult, metricsResult, peersResult] = await Promise.allSettled([
      service.profile(input.symbol, ctx),
      service.metrics(input.symbol, ctx),
      service.peers(
        input.symbol,
        ctx,
        input.peerGrouping === 'subIndustry' ? undefined : input.peerGrouping,
      ),
    ]);

    // Profile leg drives errors.
    if (profileResult.status === 'rejected') {
      const err = profileResult.reason;
      if (err instanceof McpError && err.code === JsonRpcErrorCode.Forbidden) {
        throw ctx.fail('not_us_or_paid', undefined, {
          symbol: input.symbol,
          ...ctx.recoveryFor('not_us_or_paid'),
        });
      }
      throw err;
    }

    const rawProfile = profileResult.value;
    // Unknown symbol → empty object. Presence of name/ticker marks a real profile.
    if (!rawProfile.name && !rawProfile.ticker) {
      throw ctx.fail('symbol_not_found', `No profile for symbol "${input.symbol}".`, {
        symbol: input.symbol,
        ...ctx.recoveryFor('symbol_not_found'),
      });
    }

    const partial: string[] = [];
    const legNotices: string[] = [];
    const metric = metricsResult.status === 'fulfilled' ? metricsResult.value.metric : undefined;
    if (metricsResult.status === 'rejected') {
      partial.push('metrics');
      legNotices.push(describeLegFailure('metrics', metricsResult.reason));
    }
    const peers =
      peersResult.status === 'fulfilled' ? normalizePeers(peersResult.value, input.symbol) : [];
    if (peersResult.status === 'rejected') {
      partial.push('peers');
      legNotices.push(describeLegFailure('peers', peersResult.reason));
    }

    const profile = {
      ticker: normalizeOptionalTicker(rawProfile.ticker),
      name: rawProfile.name ?? '',
      exchange: rawProfile.exchange ?? '',
      industry: rawProfile.finnhubIndustry ?? '',
      country: rawProfile.country ?? '',
      currency: rawProfile.currency ?? '',
      marketCapitalization: rawProfile.marketCapitalization ?? null,
      shareOutstanding: rawProfile.shareOutstanding ?? null,
      ipo: rawProfile.ipo ?? null,
      weburl: rawProfile.weburl ?? null,
      logo: rawProfile.logo ?? null,
    };

    const fundamentals = {
      symbol:
        metricsResult.status === 'fulfilled'
          ? normalizeOptionalTicker(metricsResult.value.symbol)
          : null,
      peTTM: metricNum(metric, 'peTTM'),
      pb: metricNum(metric, 'pb'),
      epsTTM: metricNum(metric, 'epsTTM'),
      week52High: metricNum(metric, '52WeekHigh'),
      week52Low: metricNum(metric, '52WeekLow'),
      beta: metricNum(metric, 'beta'),
      dividendYieldTTM: metricNum(metric, 'currentDividendYieldTTM'),
      netProfitMarginTTM: metricNum(metric, 'netProfitMarginTTM'),
      grossMarginTTM: metricNum(metric, 'grossMarginTTM'),
      revenueGrowthTTMYoy: metricNum(metric, 'revenueGrowthTTMYoy'),
      roeTTM: metricNum(metric, 'roeTTM'),
    };

    const substitutionNotice = symbolSubstitutionNotice(input.symbol, [
      profile.ticker,
      fundamentals.symbol,
    ]);
    const partialNotice =
      legNotices.length > 0 ? `Partial result: ${legNotices.join('; ')}.` : undefined;
    const notice = joinNotices([substitutionNotice, partialNotice]);
    if (notice !== undefined) {
      ctx.enrich.notice(notice);
    }

    ctx.log.info('Company context assembled', {
      symbol: input.symbol,
      partial,
    });

    return {
      symbol: input.symbol,
      profile,
      fundamentals,
      peerGrouping: input.peerGrouping,
      peers,
      ...(partial.length > 0 && { partial }),
    };
  },

  format: (result) => {
    const p = result.profile;
    const safeSymbol = escapeMarkdownInline(result.symbol);
    const safeName = p.name ? escapeMarkdownInline(p.name) : safeSymbol;
    const safeCurrency = p.currency ? escapeMarkdownInline(p.currency) : '';
    const tickerSegment = p.ticker ? ` | **Ticker:** ${escapeMarkdownInline(p.ticker)}` : '';
    const lines: string[] = [
      `## ${safeName} (${safeSymbol})`,
      `**Exchange:** ${p.exchange ? escapeMarkdownInline(p.exchange) : 'Not available'} | **Industry:** ${p.industry ? escapeMarkdownInline(p.industry) : 'Not available'} | **Country:** ${p.country ? escapeMarkdownInline(p.country) : 'Not available'}${tickerSegment}`,
    ];
    const mcap =
      p.marketCapitalization == null
        ? 'Not available'
        : safeCurrency
          ? `${p.marketCapitalization}M ${safeCurrency}`
          : `${p.marketCapitalization}M`;
    lines.push(
      `**Market cap:** ${mcap} | **Shares out:** ${
        p.shareOutstanding == null ? 'Not available' : `${p.shareOutstanding}M`
      } | **Currency:** ${safeCurrency || 'Not available'}`,
    );
    const ipoText = p.ipo ? escapeMarkdownInline(p.ipo) : 'Not available';
    const websiteText = p.weburl ? markdownLink(p.weburl, p.weburl) : 'Not available';
    const logoText = p.logo
      ? markdownImage(`${p.name || result.symbol} logo`, p.logo)
      : 'Not available';
    lines.push(`**IPO:** ${ipoText} | **Website:** ${websiteText} | **Logo:** ${logoText}`);

    const partialSet = new Set(result.partial ?? []);
    const metricsFailed = partialSet.has('metrics');
    const peersFailed = partialSet.has('peers');

    const f = result.fundamentals;
    const rows: [string, number | null, string][] = [
      ['P/E (TTM)', f.peTTM, ''],
      ['P/B', f.pb, ''],
      ['EPS (TTM)', f.epsTTM, ''],
      ['52-week high', f.week52High, ''],
      ['52-week low', f.week52Low, ''],
      ['Beta', f.beta, ''],
      ['Dividend yield (TTM)', f.dividendYieldTTM, '%'],
      ['Net profit margin (TTM)', f.netProfitMarginTTM, '%'],
      ['Gross margin (TTM)', f.grossMarginTTM, '%'],
      ['Revenue growth YoY (TTM)', f.revenueGrowthTTMYoy, '%'],
      ['Return on equity (TTM)', f.roeTTM, '%'],
    ];
    lines.push(
      f.symbol ? `\n**Fundamentals (${escapeMarkdownInline(f.symbol)}):**` : '\n**Fundamentals:**',
    );
    for (const [label, value, unit] of rows) {
      const rendered = metricsFailed
        ? 'Lookup failed'
        : value !== null
          ? `${value}${unit}`
          : 'Not available';
      lines.push(`- ${label}: ${rendered}`);
    }

    const peersText = peersFailed
      ? 'Lookup failed'
      : result.peers.length > 0
        ? result.peers.map((peer) => escapeMarkdownInline(peer)).join(', ')
        : 'None';
    lines.push(`\n**Peers (${result.peerGrouping}):** ${peersText}`);

    if (result.partial && result.partial.length > 0) {
      lines.push(
        `\n⚠ partial: ${result.partial.map((leg) => escapeMarkdownInline(leg)).join(', ')} unavailable`,
      );
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});
