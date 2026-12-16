/**
 * @fileoverview Tests for finnhub_get_company.
 * @module tests/mcp-server/tools/definitions/get-company.tool.test
 */

import {
  configurationError,
  forbidden,
  JsonRpcErrorCode,
  McpError,
  rateLimited,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCompany } from '@/mcp-server/tools/definitions/get-company.tool.js';
import * as svc from '@/services/finnhub/finnhub-service.js';

interface Mocks {
  metrics?: () => unknown;
  peers?: () => unknown;
  profile?: () => unknown;
}

function mockService(mocks: Mocks): void {
  const wrap = (fn?: () => unknown) =>
    vi.fn().mockImplementation(async () => {
      const v = fn?.();
      if (v instanceof Error) throw v;
      return v;
    });
  vi.spyOn(svc, 'getFinnhubService').mockReturnValue({
    profile: wrap(mocks.profile),
    metrics: wrap(mocks.metrics),
    peers: wrap(mocks.peers),
  } as unknown as svc.FinnhubService);
}

const fullProfile = {
  ticker: 'AAPL',
  name: 'Apple Inc',
  country: 'US',
  currency: 'USD',
  exchange: 'NASDAQ NMS - GLOBAL MARKET',
  ipo: '1980-12-12',
  marketCapitalization: 4275930,
  shareOutstanding: 14687.36,
  logo: 'https://logo',
  weburl: 'https://apple.com',
  finnhubIndustry: 'Technology',
};

const fullMetric = {
  symbol: 'AAPL',
  metric: {
    peTTM: 34.8,
    pb: 45.2,
    epsTTM: 8.26,
    '52WeekHigh': 317.4,
    '52WeekLow': 195.07,
    beta: 1.1,
    currentDividendYieldTTM: 0.36,
    netProfitMarginTTM: 27.15,
    grossMarginTTM: 47.86,
    revenueGrowthTTMYoy: 12.76,
    roeTTM: 146.69,
  },
};

function parseMarkdown(markdown: string): {
  images: Array<{ alt: string; destination: string }>;
  links: Array<{ destination: string; label: string }>;
  nodeTypes: string[];
  text: string;
} {
  const walker = new Parser().parse(markdown).walker();
  const nodeTypes: string[] = [];
  const links: Array<{ destination: string; label: string }> = [];
  const images: Array<{ alt: string; destination: string }> = [];
  let activeLink: { destination: string; label: string } | null = null;
  let activeImage: { alt: string; destination: string } | null = null;
  let text = '';
  let step = walker.next();
  while (step) {
    const { node, entering } = step;
    if (entering) {
      nodeTypes.push(node.type);
      if (node.type === 'link') {
        activeLink = { destination: node.destination ?? '', label: '' };
      } else if (node.type === 'image') {
        activeImage = { alt: '', destination: node.destination ?? '' };
      } else if (node.type === 'text' || node.type === 'code') {
        const lit = node.literal ?? '';
        text += lit;
        if (activeLink) activeLink.label += lit;
        if (activeImage) activeImage.alt += lit;
      } else if (node.type === 'softbreak' || node.type === 'linebreak') {
        text += '\n';
      }
    } else {
      if (node.type === 'link' && activeLink) {
        links.push(activeLink);
        activeLink = null;
      } else if (node.type === 'image' && activeImage) {
        images.push(activeImage);
        activeImage = null;
      }
    }
    step = walker.next();
  }
  return { nodeTypes, links, images, text };
}

describe('getCompany', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rejects whitespace-only company input before the three requests', async () => {
    mockService({});
    const result = await runToolContract(getCompany, { symbol: '   ' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    for (const method of [
      svc.getFinnhubService().profile,
      svc.getFinnhubService().metrics,
      svc.getFinnhubService().peers,
    ])
      expect(method).not.toHaveBeenCalled();
  });

  it('normalizes the symbol in forbidden company errors', async () => {
    mockService({
      profile: () => forbidden('HTTP 403'),
      metrics: () => fullMetric,
      peers: () => [],
    });
    const result = await runToolContract(getCompany, { symbol: ' sap.de ' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'not_us_or_paid', symbol: 'SAP.DE' },
      },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('paid Finnhub plan') }),
      ]),
    );
  });

  it('normalizes symbols across all three company requests and both surfaces', async () => {
    mockService({ profile: () => fullProfile, metrics: () => fullMetric, peers: () => [] });
    const service = svc.getFinnhubService();
    const result = await runToolContract(getCompany, { symbol: ' aApL ' });
    for (const method of [service.profile, service.metrics])
      expect(method).toHaveBeenCalledWith('AAPL', expect.anything());
    expect(service.peers).toHaveBeenCalledWith('AAPL', expect.anything(), undefined);
    expect(result.structuredContent).toMatchObject({
      symbol: 'AAPL',
      profile: { name: 'Apple Inc' },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('(AAPL)') }),
      ]),
    );
  });

  it.each([
    { requested: undefined, selected: 'subIndustry', upstream: undefined },
    { requested: 'subIndustry', selected: 'subIndustry', upstream: undefined },
    { requested: 'industry', selected: 'industry', upstream: 'industry' },
    { requested: 'sector', selected: 'sector', upstream: 'sector' },
  ] as const)(
    'echoes peer grouping "$selected" on both surfaces',
    async ({ requested, selected, upstream }) => {
      mockService({
        profile: () => fullProfile,
        metrics: () => fullMetric,
        peers: () => ['AAPL', 'MSFT', 'MSFT'],
      });

      const result = await runToolContract(getCompany, { symbol: 'AAPL', peerGrouping: requested });

      expect(svc.getFinnhubService().peers).toHaveBeenCalledWith(
        'AAPL',
        expect.anything(),
        upstream,
      );
      expect(result.structuredContent).toMatchObject({ peerGrouping: selected, peers: ['MSFT'] });
      expect(result.content[0]).toMatchObject({
        text: expect.stringContaining(`Peers (${selected})`),
      });
    },
  );

  it('rejects unsupported peer grouping before loading the service', async () => {
    const serviceGetter = vi.spyOn(svc, 'getFinnhubService');

    const result = await runToolContract(
      getCompany,
      JSON.parse('{"symbol":"AAPL","peerGrouping":"bogus"}'),
    );

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(serviceGetter).not.toHaveBeenCalled();
  });

  it('retains the requested grouping when only the peers request fails', async () => {
    mockService({
      profile: () => fullProfile,
      metrics: () => fullMetric,
      peers: () => new Error('peers unavailable'),
    });

    const result = await runToolContract(getCompany, { symbol: 'AAPL', peerGrouping: 'sector' });

    expect(result.structuredContent).toMatchObject({
      profile: { name: 'Apple Inc' },
      fundamentals: { peTTM: 34.8 },
      peerGrouping: 'sector',
      peers: [],
      partial: ['peers'],
    });
    expect(result.content[0]).toMatchObject({
      text: expect.stringMatching(
        /Peers \(sector\).*Lookup failed[\s\S]*partial: peers unavailable/,
      ),
    });
  });

  it.each([
    [' spy ', 'SPY'],
    ['qqq', 'QQQ'],
    ['zzzzbogus', 'ZZZZBOGUS'],
  ])(
    'keeps %s empty-profile errors conditional with recovery on both surfaces',
    async (symbol, normalized) => {
      mockService({ profile: () => ({}), metrics: () => fullMetric, peers: () => [] });
      const result = await runToolContract(getCompany, { symbol });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.NotFound,
          data: {
            reason: 'symbol_not_found',
            symbol: normalized,
            recovery: { hint: expect.stringContaining('ETFs, funds, or trusts may') },
          },
        },
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      expect(text).toContain('finnhub_get_quote');
      expect(text).toContain('finnhub_search_symbols');
      expect(text).toContain('ETFs, funds, or trusts may');
      expect(svc.getFinnhubService().profile).toHaveBeenCalledTimes(1);
    },
  );

  it('assembles profile + fundamentals + peers in one call', async () => {
    mockService({
      profile: () => fullProfile,
      metrics: () => fullMetric,
      peers: () => ['AAPL', 'DELL', 'HPQ'],
    });
    const ctx = createMockContext({ errors: getCompany.errors });
    const input = getCompany.input.parse({ symbol: 'AAPL' });
    const result = await getCompany.handler(input, ctx);

    expect(result.profile.name).toBe('Apple Inc');
    expect(result.profile.industry).toBe('Technology');
    expect(result.fundamentals.peTTM).toBe(34.8);
    expect(result.fundamentals.roeTTM).toBe(146.69);
    expect(result.peers).toContain('DELL');
    expect(result.partial).toBeUndefined();
  });

  it('keeps sparse fundamentals null (never zero-filled) and degrades to partial', async () => {
    // Thinly-covered name: profile present, metrics endpoint fails, peers empty.
    mockService({
      profile: () => ({ ticker: 'TINY', name: 'Tiny Co', country: 'US', currency: 'USD' }),
      metrics: () => new Error('metrics unavailable'),
      peers: () => [],
    });
    const ctx = createMockContext({ errors: getCompany.errors });
    const input = getCompany.input.parse({ symbol: 'TINY' });
    const result = await getCompany.handler(input, ctx);

    expect(result.profile.name).toBe('Tiny Co');
    // Absent metrics surface as null, not 0.
    expect(result.fundamentals.peTTM).toBeNull();
    expect(result.fundamentals.epsTTM).toBeNull();
    expect(result.profile.marketCapitalization).toBeNull();
    expect(result.partial).toContain('metrics');
  });

  it('throws symbol_not_found when /stock/profile2 returns an empty object', async () => {
    mockService({ profile: () => ({}), metrics: () => fullMetric, peers: () => [] });
    const ctx = createMockContext({ errors: getCompany.errors });
    const input = getCompany.input.parse({ symbol: 'ZZZZBOGUS' });

    const err = await Promise.resolve(getCompany.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data.reason).toBe('symbol_not_found');
  });

  it('re-keys an upstream 403 on the profile leg to not_us_or_paid', async () => {
    mockService({
      profile: () => forbidden('HTTP 403'),
      metrics: () => fullMetric,
      peers: () => [],
    });
    const ctx = createMockContext({ errors: getCompany.errors });
    const input = getCompany.input.parse({ symbol: 'SAP.DE' });

    const err = await Promise.resolve(getCompany.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(err.data.reason).toBe('not_us_or_paid');
  });

  it('format() renders Lookup failed for failed metrics and omits thinly covered', () => {
    const blocks = getCompany.format!({
      symbol: 'TINY',
      profile: {
        ticker: null,
        name: 'Tiny Co',
        exchange: '',
        industry: '',
        country: 'US',
        currency: 'USD',
        marketCapitalization: null,
        shareOutstanding: null,
        ipo: null,
        weburl: null,
        logo: null,
      },
      fundamentals: {
        symbol: null,
        peTTM: null,
        pb: null,
        epsTTM: null,
        week52High: null,
        week52Low: null,
        beta: null,
        dividendYieldTTM: null,
        netProfitMarginTTM: null,
        grossMarginTTM: null,
        revenueGrowthTTMYoy: null,
        roeTTM: null,
      },
      peerGrouping: 'subIndustry',
      peers: [],
      partial: ['metrics'],
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('Tiny Co');
    expect(text).toContain('Not available');
    expect(text).toContain('- P/E (TTM): Lookup failed');
    expect(text).toContain('- P/B: Lookup failed');
    expect(text).not.toContain('thinly covered');
    expect(text).not.toContain('null');
    expect(text).toContain('partial');
  });

  it('characterizes zero market cap/shares, 3 upstream calls, and non-comma symbol forwarding', async () => {
    mockService({
      profile: () => ({ ...fullProfile, marketCapitalization: 0, shareOutstanding: 0 }),
      metrics: () => fullMetric,
      peers: () => [],
    });
    const service = svc.getFinnhubService();
    const res = await runToolContract(getCompany, { symbol: '603020.SS' });
    expect(res.isError).toBeUndefined();
    expect(service.profile).toHaveBeenCalledTimes(1);
    expect(service.metrics).toHaveBeenCalledTimes(1);
    expect(service.peers).toHaveBeenCalledTimes(1);
    expect(res.structuredContent).toMatchObject({
      symbol: '603020.SS',
      profile: { marketCapitalization: 0, shareOutstanding: 0 },
    });
  });

  it('surfaces returned tickers and emits one deduplicated substitution notice when mismatched', async () => {
    mockService({
      profile: () => ({ ...fullProfile, ticker: ' BRK.A ', name: 'Berkshire Hathaway Inc' }),
      metrics: () => ({ ...fullMetric, symbol: 'BRK.A' }),
      peers: () => ['BRK.A', 'BRK.B', 'CODI'],
    });
    const brk = await runToolContract(getCompany, { symbol: 'BRK.B' });
    expect(brk.structuredContent).toMatchObject({
      symbol: 'BRK.B',
      profile: { ticker: 'BRK.A' },
      fundamentals: { symbol: 'BRK.A' },
      peers: ['BRK.A', 'CODI'],
    });
    const brkNotice = (brk.structuredContent as { notice?: string }).notice ?? '';
    expect(brkNotice).toContain('BRK.B');
    expect(brkNotice).toContain('BRK.A');
    expect(brkNotice.split('BRK.A').length - 1).toBe(1);
    expect(brkNotice).toContain('per-share');
    const brkBody = brk.content[0]?.type === 'text' ? brk.content[0].text : '';
    expect(brkBody).toContain('Ticker:** BRK.A');
    expect(brkBody).toContain('**Fundamentals (BRK.A):**');

    // TM -> 7203.T
    mockService({
      profile: () => ({ ...fullProfile, ticker: '7203.T', name: 'Toyota', currency: 'JPY' }),
      metrics: () => ({ ...fullMetric, symbol: '7203.T' }),
      peers: () => [],
    });
    const tm = await runToolContract(getCompany, { symbol: 'TM' });
    expect(tm.structuredContent).toMatchObject({
      profile: { ticker: '7203.T' },
      fundamentals: { symbol: '7203.T' },
      notice: expect.stringMatching(/TM.*7203\.T/),
    });

    // NVDA matching -> rendered unconditionally, no notice
    mockService({
      profile: () => ({ ...fullProfile, ticker: 'NVDA', name: 'NVIDIA' }),
      metrics: () => ({ ...fullMetric, symbol: 'nvda' }),
      peers: () => [],
    });
    const nvda = await runToolContract(getCompany, { symbol: 'NVDA' });
    expect(nvda.structuredContent).not.toHaveProperty('notice');
    const nvdaBody = nvda.content[0]?.type === 'text' ? nvda.content[0].text : '';
    expect(nvdaBody).toContain('Ticker:** NVDA');
    expect(nvdaBody).toContain('**Fundamentals (nvda):**');
  });

  it('maps missing/empty/non-string tickers to null without notice and keeps profile notice when metrics fail', async () => {
    mockService({
      profile: () => ({ ...fullProfile, ticker: '   ' }),
      metrics: () => ({ ...fullMetric, symbol: 99 }),
      peers: () => [],
    });
    const missing = await runToolContract(getCompany, { symbol: 'AAPL' });
    expect(missing.structuredContent).toMatchObject({
      profile: { ticker: null },
      fundamentals: { symbol: null },
    });
    expect(missing.structuredContent).not.toHaveProperty('notice');
    const missingBody = missing.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(missingBody).not.toContain('null');

    mockService({
      profile: () => ({ ...fullProfile, ticker: 'BRK*A*' }),
      metrics: () => forbidden('HTTP 403'),
      peers: () => [],
    });
    const combined = await runToolContract(getCompany, { symbol: 'BRK.B' });
    expect(combined.structuredContent).toMatchObject({
      profile: { ticker: 'BRK*A*' },
      fundamentals: { symbol: null },
      partial: ['metrics'],
    });
    const rawNotice = (combined.structuredContent as { notice?: string }).notice ?? '';
    expect(rawNotice).toContain('BRK*A*');
    expect(rawNotice).toContain('metrics');
    expect(rawNotice).toContain('not retryable');
    const trailer = combined.content[1]?.type === 'text' ? combined.content[1].text : '';
    const parsedTrailer = parseMarkdown(trailer);
    expect(parsedTrailer.nodeTypes).not.toContain('emph');
    expect(parsedTrailer.text).toBe(rawNotice);
  });

  it('classifies failed metrics/peers legs per leg with defaultIsTransient and renders three states', async () => {
    // Both 403 -> non-retryable
    mockService({
      profile: () => ({ ticker: 'ABC', name: 'Example' }),
      metrics: () => forbidden('HTTP 403'),
      peers: () => forbidden('HTTP 403'),
    });
    const both = await runToolContract(getCompany, { symbol: 'ABC' });
    expect(both.structuredContent).toMatchObject({
      partial: ['metrics', 'peers'],
      peers: [],
      notice: expect.stringMatching(/metrics.*not retryable.*peers.*not retryable/),
    });
    const bothBody = both.content[0]?.type === 'text' ? both.content[0].text : '';
    expect(bothBody.split(': Lookup failed').length - 1).toBe(11);
    expect(bothBody).toContain('**Peers (subIndustry):** Lookup failed');
    expect(bothBody).not.toContain('thinly covered');
    expect(bothBody).toContain('partial: metrics, peers unavailable');

    // Mixed: metrics 403 (not retryable), peers 429 (retryable)
    mockService({
      profile: () => ({ ticker: 'ABC', name: 'Example' }),
      metrics: () => forbidden('HTTP 403'),
      peers: () => rateLimited('HTTP 429'),
    });
    const mixed = await runToolContract(getCompany, { symbol: 'ABC' });
    expect(mixed.structuredContent).toMatchObject({
      notice: expect.stringMatching(/metrics.*not retryable.*peers.*retryable/),
    });
    expect((mixed.structuredContent as { notice?: string }).notice).not.toMatch(
      /peers.*not retryable/,
    );

    // 501 (retryable: false) and 401 (ConfigurationError) -> not retryable; 503 -> retryable
    mockService({
      profile: () => ({ ticker: 'ABC', name: 'Example' }),
      metrics: () =>
        new McpError(JsonRpcErrorCode.ServiceUnavailable, 'HTTP 501', { retryable: false }),
      peers: () => configurationError('HTTP 401'),
    });
    const perm = await runToolContract(getCompany, { symbol: 'ABC' });
    expect(perm.structuredContent).toMatchObject({
      notice: expect.stringMatching(/metrics.*not retryable.*peers.*not retryable/),
    });

    mockService({
      profile: () => ({ ticker: 'ABC', name: 'Example' }),
      metrics: () => serviceUnavailable('HTTP 503'),
      peers: () => [],
    });
    const transient = await runToolContract(getCompany, { symbol: 'ABC' });
    const transientNotice = (transient.structuredContent as { notice?: string }).notice ?? '';
    expect(transientNotice).toContain('retryable');
    expect(transientNotice).not.toContain('not retryable');

    // Sparse successful metrics (nulls + 0 + negative) -> Not available, preserves 0, no notice
    mockService({
      profile: () => ({ ...fullProfile, ticker: 'RKLB', name: 'Rocket Lab' }),
      metrics: () => ({
        symbol: 'RKLB',
        metric: {
          peTTM: null,
          pb: 6.2107,
          epsTTM: -0.3672,
          '52WeekHigh': 150,
          '52WeekLow': 42,
          beta: 0,
          currentDividendYieldTTM: null,
          netProfitMarginTTM: 0,
          grossMarginTTM: 36.21,
          revenueGrowthTTMYoy: 59.03,
          roeTTM: -6.83,
        },
      }),
      peers: () => [],
    });
    const rklb = await runToolContract(getCompany, { symbol: 'RKLB' });
    expect(rklb.structuredContent).not.toHaveProperty('notice');
    const rklbBody = rklb.content[0]?.type === 'text' ? rklb.content[0].text : '';
    expect(rklbBody).toContain('- P/E (TTM): Not available');
    expect(rklbBody).toContain('- P/B: 6.2107');
    expect(rklbBody).toContain('- Beta: 0');
    expect(rklbBody).toContain('- Dividend yield (TTM): Not available');
    expect(rklbBody).toContain('- Net profit margin (TTM): 0%');
    expect(rklbBody).toContain('**Peers (subIndustry):** None');

    // All-null successful metrics -> every row Not available, no (thinly covered), no notice
    mockService({
      profile: () => ({ ...fullProfile, ticker: 'EMPTY' }),
      metrics: () => ({ symbol: 'EMPTY', metric: {} }),
      peers: () => [],
    });
    const allNull = await runToolContract(getCompany, { symbol: 'EMPTY' });
    expect(allNull.structuredContent).not.toHaveProperty('notice');
    const allNullBody = allNull.content[0]?.type === 'text' ? allNull.content[0].text : '';
    expect(allNullBody.split(': Not available').length - 1).toBe(11);
    expect(allNullBody).not.toContain('thinly covered');
  });

  it('exposes fundamentals.pb from metric.pb without falling back to pbAnnual or pbQuarterly', async () => {
    for (const [metric, expected, expectedLine] of [
      [{ pb: 11.1258, pbAnnual: 28.8075, pbQuarterly: 19.521 }, 11.1258, '- P/B: 11.1258'],
      [{ pb: 0, pbAnnual: 5 }, 0, '- P/B: 0'],
      [{ pb: -2.75, pbAnnual: 5 }, -2.75, '- P/B: -2.75'],
      [{ pb: null, pbAnnual: 28.8075, pbQuarterly: 19.521 }, null, '- P/B: Not available'],
      [{ pbAnnual: 28.8075, pbQuarterly: 19.521 }, null, '- P/B: Not available'],
      [{ pb: '11.1' as unknown as number }, null, '- P/B: Not available'],
    ] as const) {
      mockService({
        profile: () => ({ ...fullProfile, ticker: 'NVDA' }),
        metrics: () => ({ symbol: 'NVDA', metric }),
        peers: () => [],
      });
      const res = await runToolContract(getCompany, { symbol: 'NVDA' });
      expect(res.structuredContent).toMatchObject({ fundamentals: { pb: expected } });
      const body = res.content[0]?.type === 'text' ? res.content[0].text : '';
      expect(body).toContain(expectedLine);
      expect(body).not.toContain(`${expectedLine}x`);
      expect(body).not.toContain(`${expectedLine}%`);
    }
    expect(getCompany.description).toContain('P/B');
  });

  it('deduplicates peers preserving order and excludes only the queried symbol', async () => {
    mockService({
      profile: () => ({ ...fullProfile, ticker: 'NVDA' }),
      metrics: () => ({ ...fullMetric, symbol: 'NVDA' }),
      peers: () => [
        'NVDA',
        'AVGO',
        'MU',
        'AMD',
        'INTC',
        'TXN',
        'QCOM',
        'ADI',
        'MRVL',
        'MPWR',
        'MRVL',
        'ALAB',
      ],
    });
    const nvda = await runToolContract(getCompany, { symbol: 'NVDA' });
    const expected = ['AVGO', 'MU', 'AMD', 'INTC', 'TXN', 'QCOM', 'ADI', 'MRVL', 'MPWR', 'ALAB'];
    expect(nvda.structuredContent).toMatchObject({ peers: expected });
    expect(nvda.content[0]).toMatchObject({
      text: expect.stringContaining(`**Peers (subIndustry):** ${expected.join(', ')}`),
    });

    // Self-only -> [] with None and no partial
    mockService({
      profile: () => fullProfile,
      metrics: () => fullMetric,
      peers: () => ['AAPL'],
    });
    const selfOnly = await runToolContract(getCompany, { symbol: 'AAPL' });
    expect(selfOnly.structuredContent).toMatchObject({ peers: [] });
    expect(selfOnly.structuredContent).not.toHaveProperty('partial');
    expect(selfOnly.content[0]).toMatchObject({
      text: expect.stringContaining('**Peers (subIndustry):** None'),
    });

    // Padded, mixed-case, duplicate, blank -> keeps first trimmed occurrence
    mockService({
      profile: () => ({ ...fullProfile, ticker: 'NVDA' }),
      metrics: () => ({ ...fullMetric, symbol: 'NVDA' }),
      peers: () => [' nvda ', 'mrvl', 'MRVL', '', '   '],
    });
    const messy = await runToolContract(getCompany, { symbol: 'NVDA' });
    expect(messy.structuredContent).toMatchObject({ peers: ['mrvl'] });
  });

  it('escapes markdown fields, renders weburl/logo safely, handles empty strings, and omits trailing space when currency is empty', () => {
    const raw = getCompany.format!({
      symbol: 'A<B>*C*',
      profile: {
        ticker: 'T<1>*2*',
        name: 'Company <TEST> *Holdings*',
        exchange: 'EX<1>*2*',
        industry: 'IND<1>*2*',
        country: 'US<1>*2*',
        currency: 'USD*X*',
        marketCapitalization: 100,
        shareOutstanding: 50,
        ipo: '2020<1>*2*',
        weburl: 'https://example.com',
        logo: 'https://example.com/logo.png',
      },
      fundamentals: {
        symbol: 'F<1>*2*',
        peTTM: null,
        pb: null,
        epsTTM: null,
        week52High: null,
        week52Low: null,
        beta: null,
        dividendYieldTTM: null,
        netProfitMarginTTM: null,
        grossMarginTTM: null,
        revenueGrowthTTMYoy: null,
        roeTTM: null,
      },
      peerGrouping: 'subIndustry',
      peers: ['P<1>*2*', 'AT&T'],
    })
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    const parsed = parseMarkdown(raw);
    expect(parsed.nodeTypes).not.toContain('html_inline');
    expect(parsed.nodeTypes).not.toContain('emph');
    expect(parsed.text).toContain('Company <TEST> *Holdings*');
    expect(parsed.text).toContain('A<B>*C*');
    expect(parsed.text).toContain('T<1>*2*');
    expect(parsed.text).toContain('F<1>*2*');
    expect(parsed.text).toContain('EX<1>*2*');
    expect(parsed.text).toContain('IND<1>*2*');
    expect(parsed.text).toContain('US<1>*2*');
    expect(parsed.text.split('USD*X*').length - 1).toBe(2);
    expect(parsed.text).toContain('2020<1>*2*');
    expect(parsed.text).toContain('P<1>*2*');
    expect(parsed.text).toContain('AT&T');
    expect(parsed.links).toEqual([
      { destination: 'https://example.com', label: 'https://example.com' },
    ]);
    expect(parsed.images).toEqual([
      { destination: 'https://example.com/logo.png', alt: 'Company <TEST> *Holdings* logo' },
    ]);

    // http: URLs also parse as link/image
    const httpParsed = parseMarkdown(
      getCompany.format!({
        symbol: 'HTTP',
        profile: {
          ticker: 'HTTP',
          name: 'Http Co',
          exchange: 'NYSE',
          industry: 'Tech',
          country: 'US',
          currency: 'USD',
          marketCapitalization: null,
          shareOutstanding: null,
          ipo: null,
          weburl: 'http://example.com',
          logo: 'http://example.com/logo.png',
        },
        fundamentals: {
          symbol: 'HTTP',
          peTTM: null,
          pb: null,
          epsTTM: null,
          week52High: null,
          week52Low: null,
          beta: null,
          dividendYieldTTM: null,
          netProfitMarginTTM: null,
          grossMarginTTM: null,
          revenueGrowthTTMYoy: null,
          roeTTM: null,
        },
        peerGrouping: 'subIndustry',
        peers: [],
      })
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join(''),
    );
    expect(httpParsed.links).toEqual([
      { destination: 'http://example.com', label: 'http://example.com' },
    ]);
    expect(httpParsed.images).toEqual([
      { destination: 'http://example.com/logo.png', alt: 'Http Co logo' },
    ]);

    // Empty name exercises both symbol sites; javascript: URLs become literal text; empty currency has no trailing space
    const unsafeRaw = getCompany.format!({
      symbol: 'S*Y*',
      profile: {
        ticker: null,
        name: '',
        exchange: 'NYSE',
        industry: 'Tech',
        country: 'US',
        currency: '',
        marketCapitalization: 100,
        shareOutstanding: 10,
        ipo: '',
        weburl: 'javascript:alert(1)',
        logo: 'javascript:alert(1)',
      },
      fundamentals: {
        symbol: null,
        peTTM: null,
        pb: null,
        epsTTM: null,
        week52High: null,
        week52Low: null,
        beta: null,
        dividendYieldTTM: null,
        netProfitMarginTTM: null,
        grossMarginTTM: null,
        revenueGrowthTTMYoy: null,
        roeTTM: null,
      },
      peerGrouping: 'subIndustry',
      peers: [],
    })
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(unsafeRaw).toContain('**Market cap:** 100M |');
    expect(unsafeRaw).toContain('**IPO:** Not available');
    const unsafeParsed = parseMarkdown(unsafeRaw);
    expect(unsafeParsed.links).toEqual([]);
    expect(unsafeParsed.images).toEqual([]);
    expect(unsafeParsed.nodeTypes).not.toContain('emph');
    expect(unsafeParsed.text.split('S*Y*').length - 1).toBeGreaterThanOrEqual(2);

    // Empty string weburl/logo -> Not available
    const blankUrls = getCompany.format!({
      symbol: 'BRK.B',
      profile: {
        ticker: 'BRK.B',
        name: 'BRK.B',
        exchange: 'NYSE',
        industry: 'Fin',
        country: 'US',
        currency: 'USD',
        marketCapitalization: null,
        shareOutstanding: null,
        ipo: null,
        weburl: '',
        logo: '',
      },
      fundamentals: {
        symbol: 'BRK.B',
        peTTM: null,
        pb: null,
        epsTTM: null,
        week52High: null,
        week52Low: null,
        beta: null,
        dividendYieldTTM: null,
        netProfitMarginTTM: null,
        grossMarginTTM: null,
        revenueGrowthTTMYoy: null,
        roeTTM: null,
      },
      peerGrouping: 'subIndustry',
      peers: ['603020.SS'],
    })
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(blankUrls).toContain('**Website:** Not available | **Logo:** Not available');
  });

  it.each(['AAPL,MSFT', 'AAPL, MSFT', 'AAPL,', ',AAPL'])(
    'rejects comma-separated symbol %j with multiple_symbols before any upstream call',
    async (symbol) => {
      mockService({ profile: () => fullProfile, metrics: () => fullMetric, peers: () => [] });
      const service = svc.getFinnhubService();
      const result = await runToolContract(getCompany, { symbol });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'multiple_symbols' },
        },
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      expect(text).toContain('symbol');
      expect(text).not.toContain('\\`');
      expect(text).toContain('AAPL');
      expect(service.profile).not.toHaveBeenCalled();
      expect(service.metrics).not.toHaveBeenCalled();
      expect(service.peers).not.toHaveBeenCalled();
    },
  );

  it('documents that epsTTM and peTTM accounting basis is not stated and can differ from earnings history', () => {
    const fundamentals = getCompany.output.shape.fundamentals.shape;
    expect(fundamentals.epsTTM.description).toMatch(/does not state the accounting basis/i);
    expect(fundamentals.epsTTM.description).toMatch(/differ from earnings history/i);
    expect(fundamentals.peTTM.description).toMatch(/does not state the accounting basis/i);
    expect(fundamentals.peTTM.description).toMatch(/differ from earnings history/i);
  });
});
