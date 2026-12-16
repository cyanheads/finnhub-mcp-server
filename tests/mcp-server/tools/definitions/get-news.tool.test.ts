/**
 * @fileoverview Tests for finnhub_get_news.
 * @module tests/mcp-server/tools/definitions/get-news.tool.test
 */

import { forbidden, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { HtmlRenderer, Parser } from 'commonmark';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as serverConfig from '@/config/server-config.js';
import { getNews } from '@/mcp-server/tools/definitions/get-news.tool.js';
import * as svc from '@/services/finnhub/finnhub-service.js';
import { normalizeArticleText } from '@/services/finnhub/normalize-article-text.js';
import type { FinnhubNewsArticle } from '@/services/finnhub/types.js';

interface Mocks {
  companyNews?: () => unknown;
  marketNews?: () => unknown;
}

function mockService(mocks: Mocks): void {
  const wrap = (fn?: () => unknown) =>
    vi.fn().mockImplementation(async () => {
      const v = fn?.();
      if (v instanceof Error) throw v;
      return v;
    });
  vi.spyOn(svc, 'getFinnhubService').mockReturnValue({
    companyNews: wrap(mocks.companyNews),
    marketNews: wrap(mocks.marketNews),
  } as unknown as svc.FinnhubService);
}

function wireText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

function collectMarkdown(markdown: string): { nodeTypes: string[]; text: string } {
  const walker = new Parser().parse(markdown).walker();
  const nodeTypes: string[] = [];
  let text = '';
  for (let step = walker.next(); step; step = walker.next()) {
    const { node, entering } = step;
    if (node.type === 'paragraph' && !entering) text += '\n\n';
    if (!entering) continue;
    nodeTypes.push(node.type);
    if (node.type === 'text' || node.type === 'code') text += node.literal ?? '';
    else if (node.type === 'softbreak' || node.type === 'linebreak') text += '\n';
  }
  return { nodeTypes, text };
}

function mockClampConfig(clampLimits: boolean): void {
  vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
    apiKey: 'test-key',
    baseUrl: 'https://finnhub.io/api/v1',
    clampLimits,
  });
}

function article(overrides: Partial<FinnhubNewsArticle> = {}): FinnhubNewsArticle {
  return {
    headline: 'Headline',
    datetime: 1_781_365_360,
    source: 'News * Desk',
    url: 'https://example.com/article?a=1&b=2',
    ...overrides,
  };
}

describe('getNews', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('normalizes the symbol in forbidden company-news errors', async () => {
    mockService({ companyNews: () => forbidden('HTTP 403') });
    const result = await runToolContract(getNews, { mode: 'company', symbol: ' shop.to ' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'not_us_or_paid', symbol: 'SHOP.TO' },
      },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('paid plan') }),
      ]),
    );
  });

  it('normalizes company-news requests and empty guidance on both surfaces', async () => {
    mockService({ companyNews: () => [] });
    const result = await runToolContract(getNews, {
      mode: 'company',
      symbol: ' aapl ',
      from: '2030-01-01',
      to: '2030-01-02',
    });
    expect(svc.getFinnhubService().companyNews).toHaveBeenCalledWith(
      'AAPL',
      '2030-01-01',
      '2030-01-02',
      expect.anything(),
    );
    const notice =
      'No articles for "AAPL" between 2030-01-01 and 2030-01-02. Widen the date range.';
    expect(result.structuredContent).toMatchObject({ articles: [], totalCount: 0, notice });
    expect(result.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining(notice) })]),
    );
  });

  it('rejects whitespace-only company symbols before any request', async () => {
    mockService({ companyNews: () => [] });
    const result = await runToolContract(getNews, { mode: 'company', symbol: ' \t ' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'missing_symbol' } },
    });
    expect(svc.getFinnhubService().companyNews).not.toHaveBeenCalled();
  });

  it('ignores symbol in market mode', async () => {
    mockService({ marketNews: () => [] });
    const result = await runToolContract(getNews, { mode: 'market', symbol: ' aapl ' });
    expect(result.structuredContent).toMatchObject({
      mode: 'market',
      category: 'general',
      articles: [],
      totalCount: 0,
      notice: expect.stringMatching(/Ignored symbol.*company/i),
    });
    expect(String((result.structuredContent as { notice?: string }).notice)).not.toMatch(/aapl/i);
    expect(svc.getFinnhubService().marketNews).toHaveBeenCalledWith('general', expect.anything());
    expect(svc.getFinnhubService().companyNews).not.toHaveBeenCalled();
  });

  it('keeps unused market dates and single-line plaintext compatible', async () => {
    mockService({
      marketNews: () => [
        {
          headline: 'Plain financial news',
          datetime: 1_780_000_000,
          source: 'Reuters',
          summary: '0 < x > 1 in the example.',
          url: 'https://example.com/comparison',
        },
      ],
    });
    const result = await runToolContract(getNews, {
      mode: 'market',
      from: 'last week',
      to: 'invalid',
    });
    expect(result.structuredContent).toMatchObject({
      articles: [{ headline: 'Plain financial news', summary: '0 < x > 1 in the example.' }],
      totalCount: 1,
      notice: expect.stringMatching(/Ignored from, to.*company/i),
    });
    const notice = String((result.structuredContent as { notice?: string }).notice ?? '');
    expect(notice).not.toContain('last week');
    expect(notice).not.toContain('invalid');
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('0 < x > 1 in the example.'),
    });
  });

  it.each(['company', 'market'] as const)(
    'normalizes rich %s headline and summary with CommonMark round-trip parity',
    async (mode) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-13T18:00:00Z'));
      const headline = 'Nvidia’s *results* & <watch>';
      const summary = '0 < x > 1 & 4\n\nFirst one\nSecond <b>\n\n> Last #';
      const row = article({
        headline: '<strong>Nvidia&#8217;s *results*</strong> &amp; &lt;watch&gt;',
        summary:
          '<p>0 < x > 1 &amp; &#x34;</p><ul><li>First <em><strong>one</strong></em></li><li>Second &lt;b&gt;</li></ul><p>&gt; Last #</p>',
        category: 'research',
        related: 'BRK.B',
      });
      mockService({
        companyNews: () => [
          row,
          article({ headline: 'Empty summary', datetime: row.datetime - 1 }),
        ],
        marketNews: () => [row, article({ headline: 'Empty summary', datetime: row.datetime - 1 })],
      });
      const result = await runToolContract(getNews, { mode, symbol: 'NVDA' });
      expect(result.structuredContent).toMatchObject({
        mode,
        articles: [
          {
            headline,
            summary,
            url: row.url,
            source: row.source,
            category: 'research',
            related: 'BRK.B',
          },
          { headline: 'Empty summary', summary: '' },
        ],
      });
      const ast = new Parser().parse(wireText(result));
      const walker = ast.walker();
      const parts: string[] = [];
      const destinations: string[] = [];
      for (let event = walker.next(); event; event = walker.next()) {
        if (event.node.type === 'paragraph' && !event.entering) parts.push('\n\n');
        if (!event.entering) continue;
        if (event.node.type === 'text' && event.node.literal) parts.push(event.node.literal);
        if (event.node.type === 'linebreak' || event.node.type === 'softbreak') parts.push('\n');
        if (event.node.type === 'link' && event.node.destination)
          destinations.push(event.node.destination);
      }
      expect(parts.join('')).toContain(headline);
      expect(parts.join('')).toContain(summary);
      expect(parts.join('')).toContain(row.source);
      expect(destinations).toContain(row.url);
    },
  );

  it('preserves a compact comparison at the end of a mixed-markup summary', async () => {
    mockService({ marketNews: () => [article({ summary: '<b>Compare</b> x<y' })] });
    const result = await runToolContract(getNews, { mode: 'market' });
    expect(result.structuredContent).toMatchObject({ articles: [{ summary: 'Compare x<y' }] });
    const html = new HtmlRenderer().render(new Parser().parse(wireText(result)));
    expect(html).toContain('<p>Compare x&lt;y</p>');
  });

  it('normalizes CRLF and CR to the line breaks CommonMark reads', async () => {
    mockService({
      marketNews: () => [article({ headline: 'First\r\nSecond', summary: 'A\r\nB\rC' })],
    });
    const result = await runToolContract(getNews, { mode: 'market' });
    expect(result.structuredContent).toMatchObject({
      articles: [{ headline: 'First\nSecond', summary: 'A\nB\nC' }],
    });
    const html = new HtmlRenderer().render(new Parser().parse(wireText(result)));
    expect(html).toContain('<strong>First<br />\nSecond</strong>');
    expect(html).toContain('<p>A<br />\nB<br />\nC</p>');
  });

  it('preserves compact comparisons beside entities and nested HTML', async () => {
    mockService({
      marketNews: () => [
        article({
          headline: 'ABC &amp; x<y>z',
          summary: '<p>x<b>bold</b>z &amp; x<y>z and x<q>quote</q>z</p>',
        }),
      ],
    });
    const result = await runToolContract(getNews, { mode: 'market' });
    expect(result.structuredContent).toMatchObject({
      articles: [{ headline: 'ABC & x<y>z', summary: 'xboldz & x<y>z and xquotez' }],
    });
    const html = new HtmlRenderer().render(new Parser().parse(wireText(result)));
    expect(html).toContain('<strong>ABC &amp; x&lt;y&gt;z</strong>');
    expect(html).toContain('<p>xboldz &amp; x&lt;y&gt;z and xquotez</p>');
  });

  it('reports observed company coverage below the upstream ceiling and beyond the local page', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T03:00:00Z'));
    mockService({
      companyNews: () => [
        article({ datetime: Date.parse('2026-11-18T13:00:00Z') / 1000 }),
        article({ datetime: Date.parse('2026-11-19T19:00:00Z') / 1000 }),
      ],
    });
    const page = await runToolContract(getNews, { mode: 'company', symbol: 'NVDA', limit: 1 });
    expect(page.structuredContent).toMatchObject({
      totalCount: 2,
      fetchedFrom: '2026-11-18T13:00:00.000Z',
      fetchedTo: '2026-11-19T19:00:00.000Z',
      nextOffset: 1,
      notice: expect.stringMatching(/narrower|earlier/i),
    });
    expect(wireText(page)).toContain('2026-11-18T13:00:00.000Z');
    expect(wireText(page)).toContain('2026-11-19T19:00:00.000Z');
    expect(wireText(page)).toMatch(/offset.*1/i);
    expect(wireText(page)).toMatch(/narrower|earlier/i);
  });

  it('pages through timestamp ties above the cap over reshuffled refetches', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-13T18:00:00Z'));
    const rows = Array.from({ length: 102 }, (_, index) =>
      article({ id: index, headline: String(index) }),
    );
    rows.push(article({ headline: 'Fallback B' }), article({ headline: 'Fallback A' }));
    let calls = 0;
    mockService({ companyNews: () => (calls++ % 2 ? Array.from(rows).reverse() : rows) });
    async function getPage(offset: number, limit: number) {
      return runToolContract(getNews, { mode: 'company', symbol: 'NVDA', limit, offset });
    }
    const first = await getPage(0, 100);
    const second = await getPage(100, 2);
    const last = await getPage(102, 2);
    const atEnd = await getPage(104, 100);
    const pastEnd = await getPage(105, 100);
    expect(first.structuredContent).toMatchObject({
      totalCount: 104,
      nextOffset: 100,
      shown: 100,
      cap: 100,
      truncated: true,
    });
    expect(second.structuredContent).toMatchObject({
      totalCount: 104,
      nextOffset: 102,
      articles: [{ headline: '100' }, { headline: '101' }],
    });
    expect(last.structuredContent).toMatchObject({
      totalCount: 104,
      articles: [{ headline: 'Fallback A' }, { headline: 'Fallback B' }],
    });
    expect(last.structuredContent).not.toHaveProperty('nextOffset');
    for (const page of [atEnd, pastEnd]) {
      expect(page.structuredContent).toMatchObject({ articles: [], totalCount: 104 });
      expect(page.structuredContent).not.toHaveProperty('nextOffset');
      expect(wireText(page)).not.toMatch(/widen the date range|next offset/i);
    }
    expect(wireText(first)).toMatch(/offset.*100/i);
    expect(wireText(second)).toMatch(/offset.*102/i);
    expect(wireText(last)).toContain('Fallback B');
    const articles = [first, second, last].flatMap((page) => {
      const data = getNews.output.parse(page.structuredContent);
      return data.articles.map(({ headline }) => headline);
    });
    expect(articles).toEqual([
      ...Array.from({ length: 102 }, (_, i) => String(i)),
      'Fallback A',
      'Fallback B',
    ]);
    expect(svc.getFinnhubService().companyNews).toHaveBeenCalledTimes(5);
  });

  it.each([-1, 1.5])('rejects offset %s without fetching', async (offset) => {
    mockService({ companyNews: () => [] });
    const result = await runToolContract(getNews, { mode: 'company', symbol: 'NVDA', offset });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { data: { issues: [expect.objectContaining({ path: ['offset'] })] } },
    });
    expect(wireText(result)).toContain('offset');
    expect(svc.getFinnhubService().companyNews).not.toHaveBeenCalled();
  });

  it.each([
    [
      { from: 'last week', to: '2026-11-17' },
      { reason: 'invalid_date', field: 'from', value: 'last week' },
    ],
    [
      { from: '2025-02-29', to: '2026-11-17' },
      { reason: 'invalid_date', field: 'from', value: '2025-02-29' },
    ],
    [
      { from: '2026-11-22', to: '2026-11-17' },
      { reason: 'inverted_date_window', from: '2026-11-22', to: '2026-11-17' },
    ],
    [
      { from: '2030-11-22', to: '' },
      { reason: 'inverted_date_window', from: '2030-11-22', to: '2026-11-20' },
    ],
  ] as const)('rejects invalid company date window %j before fetching', async (window, details) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-20T03:00:00Z'));
    mockService({ companyNews: () => [] });
    const result = await runToolContract(getNews, { mode: 'company', symbol: 'NVDA', ...window });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { ...details, recovery: { hint: expect.any(String) } },
      },
    });
    expect(wireText(result)).toContain(details.reason);
    expect(wireText(result)).toMatch(/YYYY-MM-DD|on or before/i);
    expect(svc.getFinnhubService().companyNews).not.toHaveBeenCalled();
  });

  it('allows leap-day same-day windows and leaves empty bounds absent', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2024-03-01T00:00:00Z'));
    mockService({ companyNews: () => [] });
    const result = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'NVDA',
      from: '2024-02-29',
      to: '2024-02-29',
    });
    expect(svc.getFinnhubService().companyNews).toHaveBeenCalledWith(
      'NVDA',
      '2024-02-29',
      '2024-02-29',
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({ articles: [], totalCount: 0 });
    expect(result.structuredContent).not.toHaveProperty('fetchedFrom');
    expect(result.structuredContent).not.toHaveProperty('fetchedTo');
    expect(wireText(result)).toContain('Widen the date range');
  });

  it('company mode: returns articles newest-first with epoch→ISO datetime', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-13T18:00:00Z'));
    mockService({
      companyNews: () => [
        {
          category: 'company',
          datetime: 1781000000,
          headline: 'Older',
          source: 'Yahoo',
          summary: '',
          url: 'https://a',
          related: 'AAPL',
        },
        {
          category: 'company',
          datetime: 1781365360,
          headline: 'Newer',
          source: 'Reuters',
          summary: 'sum',
          url: 'https://b',
          related: 'AAPL',
        },
      ],
    });
    const ctx = createMockContext({ errors: getNews.errors });
    const input = getNews.input.parse({ mode: 'company', symbol: 'AAPL' });
    const result = await getNews.handler(input, ctx);

    expect(result.mode).toBe('company');
    expect(result.articles[0]?.headline).toBe('Newer');
    expect(result.articles[0]?.datetime).toBe(new Date(1781365360 * 1000).toISOString());
  });

  it('company mode without a symbol throws missing_symbol', async () => {
    mockService({});
    const ctx = createMockContext({ errors: getNews.errors });
    const input = getNews.input.parse({ mode: 'company' });

    const err = await Promise.resolve(getNews.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data.reason).toBe('missing_symbol');
  });

  it('company mode re-keys an upstream 403 to not_us_or_paid', async () => {
    mockService({ companyNews: () => forbidden('HTTP 403') });
    const ctx = createMockContext({ errors: getNews.errors });
    const input = getNews.input.parse({ mode: 'company', symbol: 'SHOP.TO' });

    const err = await Promise.resolve(getNews.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(err.data.reason).toBe('not_us_or_paid');
  });

  it('market mode: surfaces the response category tag even when it differs from the request', async () => {
    // Observed quirk: a "general" request returns articles tagged "business".
    mockService({
      marketNews: () => [
        {
          category: 'business',
          datetime: 1781365360,
          headline: 'Markets rally',
          source: 'CNBC',
          summary: '',
          url: 'https://m',
        },
      ],
    });
    const ctx = createMockContext({ errors: getNews.errors });
    const input = getNews.input.parse({ mode: 'market', category: 'general' });
    const result = await getNews.handler(input, ctx);

    expect(result.mode).toBe('market');
    expect(result.articles[0]?.category).toBe('business');
  });

  it('emits a notice when no articles are found', async () => {
    mockService({ marketNews: () => [] });
    const ctx = createMockContext({ errors: getNews.errors });
    const input = getNews.input.parse({ mode: 'market', category: 'crypto' });
    const result = await getNews.handler(input, ctx);

    expect(result.articles).toHaveLength(0);
    expect(getEnrichment(ctx).notice).toContain('crypto');
  });

  it('defaults to 15 articles and preserves total/truncation enrichment', async () => {
    mockService({
      marketNews: () =>
        Array.from({ length: 16 }, (_, index) => ({
          datetime: 1_780_000_000 + index,
          headline: `Headline ${index + 1}`,
          source: 'Reuters',
          summary: '',
          url: `https://example.com/${index + 1}`,
        })),
    });
    const ctx = createMockContext({ errors: getNews.errors });

    const result = await getNews.handler(getNews.input.parse({ mode: 'market' }), ctx);

    expect(result.articles).toHaveLength(15);
    expect(getEnrichment(ctx)).toMatchObject({
      totalCount: 16,
      truncated: true,
      shown: 15,
      cap: 15,
    });
  });

  it('returns and formats all 100 articles at the shared cap', async () => {
    mockService({
      marketNews: () =>
        Array.from({ length: 100 }, (_, index) => ({
          datetime: 1_780_000_000 + index,
          headline: `Headline ${index + 1}`,
          source: 'Reuters',
          summary: `Summary ${index + 1}`,
          url: `https://example.com/${index + 1}`,
        })),
    });
    const ctx = createMockContext({ errors: getNews.errors });

    const result = await getNews.handler(
      getNews.input.parse({ mode: 'market', category: 'general', limit: 100 }),
      ctx,
    );

    expect(result.articles).toHaveLength(100);
    expect(getEnrichment(ctx)).toEqual({ category: 'general', totalCount: 100 });
    const last = result.articles.at(-1);
    expect(last).toBeDefined();
    const text = getNews.format!(result)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(text).toContain(last?.headline);
    expect(text).toContain(last?.url);
  });

  it('preserves truncation metadata for a smaller explicit limit', async () => {
    mockService({
      marketNews: () =>
        Array.from({ length: 3 }, (_, index) => ({
          datetime: 1_780_000_000 + index,
          headline: `Headline ${index + 1}`,
          source: 'Reuters',
          summary: '',
          url: `https://example.com/${index + 1}`,
        })),
    });
    const ctx = createMockContext({ errors: getNews.errors });

    const result = await getNews.handler(getNews.input.parse({ mode: 'market', limit: 2 }), ctx);

    expect(result.articles).toHaveLength(2);
    expect(getEnrichment(ctx)).toMatchObject({
      totalCount: 3,
      truncated: true,
      shown: 2,
      cap: 2,
    });
  });

  it('accepts limits above 100 in schema and still rejects zero, negative, and fractional limits', () => {
    expect(getNews.input.parse({ mode: 'market', limit: 250 }).limit).toBe(250);
    expect(getNews.input.parse({ mode: 'company', symbol: 'AAPL', limit: 300 }).limit).toBe(300);
    for (const bad of [0, -1, 1.5]) {
      expect(() => getNews.input.parse({ mode: 'market', limit: bad })).toThrow();
    }
  });

  it('format() renders the headline, source, and URL', () => {
    const blocks = getNews.format!({
      mode: 'company',
      articles: [
        {
          headline: 'Big news',
          source: 'Reuters',
          datetime: '2026-06-12T00:00:00.000Z',
          summary: 'detail',
          url: 'https://x',
        },
      ],
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('Big news');
    expect(text).toContain('Reuters');
    expect(text).toContain('https://x');
  });

  it.each(['BRK.B', '603020.SS', 'AAPL;MSFT'])(
    'preserves non-comma ticker punctuation %s in company mode',
    async (symbol) => {
      mockService({ companyNews: () => [] });
      await runToolContract(getNews, {
        mode: 'company',
        symbol,
        from: '2030-01-01',
        to: '2030-01-02',
      });
      expect(svc.getFinnhubService().companyNews).toHaveBeenCalledWith(
        symbol,
        '2030-01-01',
        '2030-01-02',
        expect.anything(),
      );
    },
  );

  it('rejects whitespace-only company date bounds with invalid_date before fetching', async () => {
    mockService({ companyNews: () => [] });
    const res = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'AAPL',
      from: '   ',
      to: '2030-01-02',
    });
    expect(res.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_date' } },
    });
    expect(svc.getFinnhubService().companyNews).not.toHaveBeenCalled();
  });

  it('filters company news to the half-open UTC interval [from, to + 1 day) before counting and paging', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-15T00:00:00Z'));
    const raw = [
      article({
        id: 1,
        headline: 'Before from',
        datetime: Date.parse('2026-11-11T23:59:59Z') / 1000,
      }),
      article({
        id: 2,
        headline: 'At from start',
        datetime: Date.parse('2026-11-12T00:00:00Z') / 1000,
      }),
      article({
        id: 3,
        headline: 'Latest in day',
        datetime: Date.parse('2026-11-12T23:53:18Z') / 1000,
      }),
      article({ id: 143776891, headline: 'Next-day midnight', datetime: 1_794_528_000 }),
    ];
    mockService({ companyNews: () => raw });
    const page1 = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'NVDA',
      from: '2026-11-12',
      to: '2026-11-12',
      limit: 1,
    });
    expect(page1.structuredContent).toMatchObject({
      totalCount: 2,
      fetchedFrom: '2026-11-12T00:00:00.000Z',
      fetchedTo: '2026-11-12T23:53:18.000Z',
      nextOffset: 1,
      articles: [{ headline: 'Latest in day', datetime: '2026-11-12T23:53:18.000Z' }],
    });
    const page2 = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'NVDA',
      from: '2026-11-12',
      to: '2026-11-12',
      limit: 1,
      offset: 1,
    });
    expect(page2.structuredContent).toMatchObject({
      totalCount: 2,
      articles: [{ headline: 'At from start', datetime: '2026-11-12T00:00:00.000Z' }],
    });
    expect(page2.structuredContent).not.toHaveProperty('nextOffset');

    mockService({
      companyNews: () => [
        article({ id: 143776891, headline: 'Only midnight', datetime: 1_794_528_000 }),
      ],
    });
    const allFilteredOut = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'NVDA',
      from: '2026-11-12',
      to: '2026-11-12',
    });
    expect(allFilteredOut.structuredContent).toMatchObject({
      articles: [],
      totalCount: 0,
      notice: expect.stringContaining('Widen the date range'),
    });
    expect(allFilteredOut.structuredContent).not.toHaveProperty('fetchedFrom');
    expect(allFilteredOut.structuredContent).not.toHaveProperty('fetchedTo');
    expect(getNews.enrichment?.totalCount.description).toMatch(/UTC date window/i);
  });

  it('warns on company news before the 12-month free-tier boundary after UTC date filtering', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));

    mockService({ companyNews: () => [] });
    const oldEmpty = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'AAPL',
      from: '2025-11-01',
      to: '2025-11-10',
    });
    const oldNotice = String((oldEmpty.structuredContent as { notice?: string }).notice ?? '');
    expect(oldNotice).toContain('1 year');
    expect(oldNotice).not.toMatch(/widen/i);

    mockService({
      companyNews: () => [
        article({ id: 1, datetime: Date.parse('2025-11-30T23:59:59Z') / 1000 }),
        article({ id: 2, datetime: Date.parse('2025-12-16T00:00:00Z') / 1000 }),
        article({ id: 3, datetime: Date.parse('2025-12-17T00:00:00Z') / 1000 }),
      ],
    });
    const clipped = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'AAPL',
      from: '2025-12-01',
      to: '2025-12-20',
      limit: 1,
    });
    const clippedNotice = String((clipped.structuredContent as { notice?: string }).notice ?? '');
    expect(clipped.structuredContent).toMatchObject({ totalCount: 2, nextOffset: 1 });
    expect(clippedNotice).toContain('1 year');
    expect(clippedNotice).toMatch(/narrower|earlier/i);
    expect(clippedNotice).toContain('offset 1');

    mockService({
      companyNews: () => [article({ id: 1, datetime: Date.parse('2025-11-30T23:59:59Z') / 1000 })],
    });
    const droppedOld = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'AAPL',
      from: '2025-12-01',
      to: '2025-12-20',
    });
    const droppedNotice = String(
      (droppedOld.structuredContent as { notice?: string }).notice ?? '',
    );
    expect(droppedOld.structuredContent).toMatchObject({ articles: [], totalCount: 0 });
    expect(droppedNotice).toContain('1 year');
    expect(droppedNotice).not.toMatch(/widen/i);

    mockService({
      companyNews: () => [article({ id: 1, datetime: Date.parse('2025-12-15T23:59:59Z') / 1000 })],
    });
    const paidRow = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'AAPL',
      from: '2025-12-01',
      to: '2025-12-20',
    });
    expect(String((paidRow.structuredContent as { notice?: string }).notice ?? '')).not.toContain(
      '1 year',
    );

    mockService({ companyNews: () => [] });
    const atBoundary = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'AAPL',
      from: '2025-12-16',
      to: '2025-12-20',
    });
    expect(String((atBoundary.structuredContent as { notice?: string }).notice ?? '')).toContain(
      'Widen the date range',
    );

    vi.setSystemTime(new Date('2024-02-29T00:00:00Z'));
    const leapBefore = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'AAPL',
      from: '2023-02-27',
      to: '2023-03-01',
    });
    expect(String((leapBefore.structuredContent as { notice?: string }).notice ?? '')).toContain(
      '1 year',
    );
    const leapAt = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'AAPL',
      from: '2023-02-28',
      to: '2023-03-01',
    });
    expect(String((leapAt.structuredContent as { notice?: string }).notice ?? '')).toContain(
      'Widen the date range',
    );
  });

  it('separates table cells and rows and preserves <pre> whitespace across both modes and CommonMark', async () => {
    expect(
      normalizeArticleText(
        '<table><tr><th>Q1</th><th>Q2</th></tr><tr><td>12</td><td>34</td></tr></table>',
      ),
    ).toBe('Q1 | Q2\n12 | 34');
    expect(
      normalizeArticleText(
        '<table><tr><td>12</td><td></td><td>34</td></tr><tr><td>12</td><td>  \n\t </td><td>34</td></tr><tr><td></td><td>12</td><td>34</td></tr><tr><td>12</td><td>34</td><td></td></tr><tr></tr><tr><td></td></tr><tr><td></td><td></td></tr></table>',
      ),
    ).toBe('12 | | 34\n12 | | 34\n| 12 | 34\n12 | 34 |\n|');
    expect(
      normalizeArticleText(
        '<p>Before</p><table>\n  <caption>  Quarterly\n  Summary  </caption>\n  <thead>\n    <tr>\n      <th>Col A</th>\n      <th>Col B</th>\n    </tr>\n  </thead>\n  <tbody>\n    <tr>\n      <td><p>Line 1</p><p>Line 2</p></td>\n      <td>A<br>B &amp; x<y>z</td>\n    </tr>\n  </tbody>\n  <tfoot>\n    <tr>\n      <th>Total</th>\n      <td><script>x()</script>46</td>\n    </tr>\n  </tfoot>\n</table><p>After</p>',
      ),
    ).toBe(
      'Before\n\nQuarterly Summary\nCol A | Col B\nLine 1 Line 2 | A B & x<y>z\nTotal | 46\n\nAfter',
    );
    expect(
      normalizeArticleText(
        '<table><tr><td>outer <table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td></td><td>d</td></tr></table> tail</td><td>end</td></tr></table>',
      ),
    ).toBe('outer a | b c | | d tail | end');
    expect(
      normalizeArticleText(
        '<p>  outside   text  </p><pre>  a    b\n\tc&#13;&#10;  d</pre><p>  after  </p>',
      ),
    ).toBe('outside text\n\n  a    b\n\tc\n  d\n\nafter');
    expect(normalizeArticleText('<pre><code>  x  =  1;<br>  y  =  2;</code></pre>')).toBe(
      '  x  =  1;\n  y  =  2;',
    );
    expect(
      normalizeArticleText('<table><tr><td><pre>a\n  b</pre></td><td>c</td></tr></table>'),
    ).toBe('a b | c');
    expect(normalizeArticleText('<td>A</td><td>B</td>')).toBe('A\nB');
    expect(normalizeArticleText('<th>X</th><th>Y</th>')).toBe('X\nY');
    expect(normalizeArticleText('Hello <td>A</td>')).toBe('Hello\nA');
    expect(normalizeArticleText('<td></td>')).toBe('');
    expect(normalizeArticleText('<pre>a\n</pre>')).toBe('a\n');
    expect(normalizeArticleText('<pre>a\n</pre><p>b</p>')).toBe('a\n\nb');
    expect(normalizeArticleText('<pre>a\n\n</pre><p>b</p>')).toBe('a\n\nb');
    expect(normalizeArticleText('<pre><b>a\n</b>\n</pre><p>b</p>')).toBe('a\n\nb');

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T00:00:00Z'));
    const row = article({
      datetime: Date.parse('2026-12-15T12:00:00Z') / 1000,
      headline: '<table><tr><th>Q1</th><th>Q2</th></tr><tr><td>12</td><td>34</td></tr></table>',
      summary:
        '<p>Intro</p><table><tr><td>12</td><td></td><td>34</td></tr></table><pre>  a  b\n    c</pre>',
    });
    mockService({ companyNews: () => [row], marketNews: () => [row] });
    for (const mode of ['company', 'market'] as const) {
      const res = await runToolContract(getNews, {
        mode,
        ...(mode === 'company' ? { symbol: 'NVDA' } : {}),
      });
      expect(res.structuredContent).toMatchObject({
        articles: [
          {
            headline: 'Q1 | Q2\n12 | 34',
            summary: 'Intro\n\n12 | | 34\n\n  a  b\n    c',
          },
        ],
      });
      const parsed = collectMarkdown(wireText(res));
      expect(parsed.text).toContain('Q1 | Q2\n12 | 34');
      expect(parsed.text).toContain('Intro\n\n12 | | 34\n\n  a  b\n    c');
    }
  });

  it('handles deeply nested markup iteratively without stack overflow', () => {
    const deep = `${'<div>'.repeat(20_000)}ok`;
    expect(normalizeArticleText(deep)).toBe('ok');
  });

  it('normalizeArticleText timing: scales sub-quadratically on worst-case shapes', {
    timeout: 0,
  }, () => {
    const cpuUs = (input: string): number => {
      const start = process.threadCpuUsage();
      normalizeArticleText(input);
      const delta = process.threadCpuUsage(start);
      return delta.user + delta.system;
    };
    const shapes: Array<{ build: (n: number) => string; name: string }> = [
      { name: 'unclosed-opener', build: (n) => `${'<'.repeat(n)}x` },
      { name: 'nested-openers', build: (n) => `${'<div>'.repeat(n)}ok` },
      { name: 'nested-tables', build: (n) => '<table><tr><td>x'.repeat(n) },
      { name: 'td-repeat', build: (n) => `<table><tr>${'<td>x</td>'.repeat(n)}</tr></table>` },
      { name: 'pre-repeat', build: (n) => '<pre>  x  y\n  z</pre>'.repeat(n) },
      { name: 'section-mark', build: (n) => `${'§1 x'.repeat(n)}\ny` },
      { name: 'spaces-crlf', build: (n) => `<div>${'  \r\n'.repeat(n)}a</div>` },
    ];
    for (const shape of shapes) normalizeArticleText(shape.build(1_000));

    const baseN = 5_000;
    for (const shape of shapes) {
      const baseInput = shape.build(baseN);
      for (const [size, maxRatio] of [
        [20_000, 12],
        [80_000, 100],
        [320_000, 600],
      ] as const) {
        if (shape.name === 'nested-tables' && size === 320_000) continue;
        const bigInput = shape.build(size);
        const baseUs = Math.max(cpuUs(baseInput), 500);
        const bigUs = cpuUs(bigInput);
        expect(bigUs / baseUs, `${shape.name} ${size}`).toBeLessThan(maxRatio);
      }
    }
  });

  it('escapes company-news empty notices at render time only', async () => {
    mockService({ companyNews: () => [] });
    const res = await runToolContract(getNews, {
      mode: 'company',
      symbol: '*evil* [a](b) <tag>',
      from: '2030-01-01',
      to: '2030-01-02',
    });
    const rawNotice = String((res.structuredContent as { notice?: string }).notice ?? '');
    expect(rawNotice).toContain('"*EVIL* [A](B) <TAG>"');
    expect(rawNotice).not.toContain('\\*');
    const trailer = res.content[1]?.type === 'text' ? res.content[1].text : '';
    const parsed = collectMarkdown(trailer);
    expect(parsed.nodeTypes).not.toContain('emph');
    expect(parsed.nodeTypes).not.toContain('link');
    expect(parsed.nodeTypes).not.toContain('html_inline');
    expect(parsed.text).toContain(rawNotice);
  });

  it.each(['AAPL,MSFT', 'AAPL, MSFT', 'AAPL,', ',AAPL'])(
    'rejects comma-separated symbol %j in company mode before fetching',
    async (symbol) => {
      mockService({ companyNews: () => [] });
      const res = await runToolContract(getNews, { mode: 'company', symbol });
      expect(res.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: {
            reason: 'multiple_symbols',
            recovery: { hint: expect.stringContaining('symbol') },
          },
        },
      });
      expect(wireText(res)).toContain('symbol');
      expect(wireText(res)).toContain('AAPL');
      expect(svc.getFinnhubService().companyNews).not.toHaveBeenCalled();
    },
  );

  it('keeps ignoring comma-separated symbols in market mode and scopes filter echoes', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));
    mockService({ companyNews: () => [], marketNews: () => [] });

    const mktComma = await runToolContract(getNews, {
      mode: 'market',
      symbol: 'AAPL,MSFT',
      category: 'crypto',
    });
    expect(mktComma.isError).not.toBe(true);
    expect(mktComma.structuredContent).toMatchObject({ category: 'crypto', articles: [] });
    expect(mktComma.structuredContent).not.toHaveProperty('symbol');
    expect(mktComma.structuredContent).not.toHaveProperty('from');
    expect(mktComma.structuredContent).not.toHaveProperty('to');
    const mktNotice = String((mktComma.structuredContent as { notice?: string }).notice ?? '');
    expect(mktNotice).toContain('Ignored symbol');
    expect(mktNotice).toContain('company');
    expect(mktNotice).not.toContain('AAPL,MSFT');
    expect(wireText(mktComma)).not.toContain('undefined');

    const mktBlank = await runToolContract(getNews, {
      mode: 'market',
      symbol: '   ',
      from: '   ',
      to: '',
    });
    expect(String((mktBlank.structuredContent as { notice?: string }).notice ?? '')).not.toMatch(
      /Ignored/,
    );

    const compGeneral = await runToolContract(getNews, {
      mode: 'company',
      symbol: ' aapl ',
      category: 'general',
    });
    expect(compGeneral.structuredContent).toMatchObject({
      symbol: 'AAPL',
      from: '2026-12-09',
      to: '2026-12-16',
    });
    expect(compGeneral.structuredContent).not.toHaveProperty('category');
    expect(String((compGeneral.structuredContent as { notice?: string }).notice ?? '')).not.toMatch(
      /Ignored/,
    );
    expect(wireText(compGeneral)).not.toContain('undefined');

    const compForex = await runToolContract(getNews, {
      mode: 'company',
      symbol: 'AAPL',
      category: 'forex',
      from: '2030-01-01',
      to: '2030-01-02',
    });
    const forexNotice = String((compForex.structuredContent as { notice?: string }).notice ?? '');
    expect(forexNotice).toContain('Ignored category');
    expect(forexNotice).toContain('market');
    expect(forexNotice).not.toContain('forex');
    expect(forexNotice).toContain('Widen the date range');
  });

  it('pages market news deterministically across reshuffled ties and uses No articles on this page.', async () => {
    const rows = [
      article({ id: 2, headline: 'a', datetime: 1_780_000_000 }),
      article({ id: 2, headline: 'B', datetime: 1_780_000_000 }),
      article({ id: 1, headline: 'Z', datetime: 1_780_000_000 }),
      article({ headline: 'No id', datetime: 1_780_000_000 }),
      article({ id: 9, headline: 'Older', datetime: 1_779_999_999 }),
    ];
    let call = 0;
    mockService({
      marketNews: () => {
        const copy = [...rows];
        return call++ % 2 === 0 ? copy : copy.reverse();
      },
    });
    const seen: string[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = await runToolContract(getNews, { mode: 'market', limit: 1, offset });
      const sc = page.structuredContent as {
        articles: Array<{ headline: string }>;
        nextOffset?: number;
      };
      seen.push(...sc.articles.map((a) => a.headline));
      offset = sc.nextOffset;
    }
    expect(seen).toEqual(['Z', 'B', 'a', 'No id', 'Older']);

    const exhausted = await runToolContract(getNews, {
      mode: 'market',
      symbol: 'AAPL',
      limit: 2,
      offset: 5,
    });
    expect(exhausted.structuredContent).toMatchObject({ articles: [], totalCount: 5 });
    expect(exhausted.structuredContent).not.toHaveProperty('nextOffset');
    expect(exhausted.structuredContent).not.toHaveProperty('truncated');
    expect(String((exhausted.structuredContent as { notice?: string }).notice)).toContain(
      'Ignored symbol',
    );
    expect(String((exhausted.structuredContent as { notice?: string }).notice)).toContain(
      'traversed',
    );
    expect(wireText(exhausted)).toContain('**market news**\nNo articles on this page.');
  });

  it.each(['company', 'market'] as const)(
    'clamps %s news limit above 250 for short and full windows, and rejects when disabled',
    async (mode) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-13T18:00:00Z'));
      const makeRows = (n: number) =>
        Array.from({ length: n }, (_, i) => article({ id: i, headline: `H${i}` }));
      const base = mode === 'company' ? { mode, symbol: 'NVDA' } : { mode };

      mockClampConfig(true);
      mockService({ companyNews: () => makeRows(2), marketNews: () => makeRows(2) });
      const shortRes = await runToolContract(getNews, { ...base, limit: 300 });
      expect(shortRes.structuredContent).toMatchObject({ totalCount: 2 });
      const shortNotice = String((shortRes.structuredContent as { notice?: string }).notice ?? '');
      expect(shortNotice).toContain('Requested limit 300 exceeded the 250-row cap');
      expect(shortNotice).toContain('2 available and no further rows remain');
      expect(shortRes.structuredContent).not.toHaveProperty('truncated');
      expect(shortRes.structuredContent).not.toHaveProperty('cap');
      expect(shortRes.structuredContent).not.toHaveProperty('nextOffset');

      mockService({ companyNews: () => makeRows(255), marketNews: () => makeRows(255) });
      const overRes = await runToolContract(getNews, { ...base, limit: 300 });
      expect(overRes.structuredContent).toMatchObject({
        totalCount: 255,
        shown: 250,
        cap: 250,
        truncated: true,
        nextOffset: 250,
      });
      const overNotice = String((overRes.structuredContent as { notice?: string }).notice ?? '');
      expect(overNotice).toContain('Requested limit 300 exceeded the 250-row cap');
      expect(overNotice).toContain('5 remaining past offset 250');

      vi.restoreAllMocks();
      mockClampConfig(false);
      mockService({ companyNews: () => [], marketNews: () => [] });
      const atCap = await runToolContract(getNews, { ...base, limit: 250 });
      expect(atCap.isError).not.toBe(true);
      const spy =
        mode === 'company'
          ? svc.getFinnhubService().companyNews
          : svc.getFinnhubService().marketNews;
      expect(spy).toHaveBeenCalledTimes(1);

      const rejected = await runToolContract(getNews, { ...base, limit: 251 });
      expect(rejected.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'limit_exceeded' } },
      });
      expect(spy).toHaveBeenCalledTimes(1);

      const limitDesc = getNews.input.shape.limit.description ?? '';
      expect(limitDesc.match(/\b15\b/g)).toHaveLength(1);
      expect(limitDesc.match(/\b250\b/g)).toHaveLength(1);
    },
  );
});
