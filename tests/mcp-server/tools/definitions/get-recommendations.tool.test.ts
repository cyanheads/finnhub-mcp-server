/**
 * @fileoverview Tests for finnhub_get_recommendations.
 * @module tests/mcp-server/tools/definitions/get-recommendations.tool.test
 */

import { forbidden, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getRecommendations } from '@/mcp-server/tools/definitions/get-recommendations.tool.js';
import * as svc from '@/services/finnhub/finnhub-service.js';

function parseMarkdown(markdown: string): { nodeTypes: string[]; text: string } {
  const walker = new Parser().parse(markdown).walker();
  const nodeTypes: string[] = [];
  let text = '';
  let step = walker.next();
  while (step) {
    const { node, entering } = step;
    if (entering) {
      nodeTypes.push(node.type);
      if (node.type === 'text' || node.type === 'code') text += node.literal ?? '';
      else if (node.type === 'softbreak' || node.type === 'linebreak') text += '\n';
    }
    step = walker.next();
  }
  return { nodeTypes, text };
}

function mockRecs(impl: () => unknown): void {
  vi.spyOn(svc, 'getFinnhubService').mockReturnValue({
    recommendations: vi.fn().mockImplementation(async () => {
      const v = impl();
      if (v instanceof Error) throw v;
      return v;
    }),
  } as unknown as svc.FinnhubService);
}

describe('getRecommendations', () => {
  afterEach(() => vi.restoreAllMocks());

  it('rejects whitespace-only recommendation input before fetching', async () => {
    mockRecs(() => []);
    const result = await runToolContract(getRecommendations, { symbol: '   ' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(svc.getFinnhubService().recommendations).not.toHaveBeenCalled();
  });

  it('normalizes the symbol in forbidden recommendation errors', async () => {
    mockRecs(() => forbidden('HTTP 403'));
    const result = await runToolContract(getRecommendations, { symbol: ' sap.de ' });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.Forbidden,
        data: { reason: 'not_us_or_paid', symbol: 'SAP.DE' },
      },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('paid plan') }),
      ]),
    );
  });

  it('normalizes recommendation requests and the symbol on both surfaces', async () => {
    mockRecs(() => [
      {
        symbol: 'AAPL',
        period: '2026-10-01',
        strongBuy: 1,
        buy: 2,
        hold: 3,
        sell: 0,
        strongSell: 0,
      },
    ]);
    const result = await runToolContract(getRecommendations, { symbol: ' aapl ' });
    expect(svc.getFinnhubService().recommendations).toHaveBeenCalledWith('AAPL', expect.anything());
    expect(result.structuredContent).toMatchObject({ symbol: 'AAPL', totalCount: 1 });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining('**AAPL**') }),
      ]),
    );
  });

  it.each([
    ['spy', 'SPY'],
    [' qqq ', 'QQQ'],
    ['zzzzbogus', 'ZZZZBOGUS'],
  ])('keeps %s no-coverage recovery conditional on both surfaces', async (symbol, normalized) => {
    mockRecs(() => []);
    const result = await runToolContract(getRecommendations, { symbol });
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'no_coverage',
          symbol: normalized,
          recovery: { hint: expect.stringContaining('ETFs, funds, or trusts may') },
        },
      },
    });
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('finnhub_get_quote');
    expect(text).toContain('finnhub_search_symbols');
    expect(text).toContain('ETFs, funds, or trusts may');
    expect(svc.getFinnhubService().recommendations).toHaveBeenCalledTimes(1);
  });

  it('accepts a high limit without inventing older months', async () => {
    mockRecs(() => [
      {
        symbol: 'AAPL',
        period: '2026-10-01',
        strongBuy: 1,
        buy: 2,
        hold: 3,
        sell: 0,
        strongSell: 0,
      },
    ]);
    const ctx = createMockContext({ errors: getRecommendations.errors });
    const result = await getRecommendations.handler(
      getRecommendations.input.parse({ symbol: 'AAPL', limit: 25 }),
      ctx,
    );
    expect(result.trends).toHaveLength(1);
    expect(getEnrichment(ctx)).toEqual({ totalCount: 1 });
    expect(getRecommendations.input.parse({ symbol: 'AAPL' }).limit).toBe(12);
    expect(() => getRecommendations.input.parse({ symbol: 'AAPL', limit: 0 })).toThrow();
    expect(() => getRecommendations.input.parse({ symbol: 'AAPL', limit: 1.5 })).toThrow();
    expect(getRecommendations.format!(result)).toEqual([
      expect.objectContaining({
        text: expect.stringContaining('2026-10-01: 1 strong-buy / 2 buy / 3 hold'),
      }),
    ]);
  });

  it('returns analyst trend counts, newest month first', async () => {
    mockRecs(() => [
      {
        symbol: 'AAPL',
        period: '2026-04-01',
        strongBuy: 12,
        buy: 20,
        hold: 16,
        sell: 3,
        strongSell: 1,
      },
      {
        symbol: 'AAPL',
        period: '2026-06-01',
        strongBuy: 14,
        buy: 24,
        hold: 15,
        sell: 2,
        strongSell: 0,
      },
    ]);
    const ctx = createMockContext({ errors: getRecommendations.errors });
    const input = getRecommendations.input.parse({ symbol: 'AAPL' });
    const result = await getRecommendations.handler(input, ctx);

    expect(result.symbol).toBe('AAPL');
    // Newest month (2026-06) sorts first.
    expect(result.trends[0]?.period).toBe('2026-06-01');
    expect(result.trends[0]?.strongBuy).toBe(14);
    // Below the cap: totalCount is set, but the truncation fields stay absent.
    // Declaring them present-and-false (or required) throws -32007 on every
    // non-truncated result — the standing capped-list rule. Verified live: a
    // large-cap with few months returns no truncated/shown/cap.
    const enrich = getEnrichment(ctx);
    expect(enrich.totalCount).toBe(2);
    expect(enrich.truncated).toBeUndefined();
    expect(enrich.shown).toBeUndefined();
    expect(enrich.cap).toBeUndefined();
  });

  it('throws no_coverage when the endpoint returns an empty array', async () => {
    mockRecs(() => []);
    const ctx = createMockContext({ errors: getRecommendations.errors });
    const input = getRecommendations.input.parse({ symbol: 'ZZZZBOGUS' });

    const err = await Promise.resolve(getRecommendations.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data.reason).toBe('no_coverage');
  });

  it('re-keys an upstream 403 to not_us_or_paid', async () => {
    mockRecs(() => forbidden('HTTP 403'));
    const ctx = createMockContext({ errors: getRecommendations.errors });
    const input = getRecommendations.input.parse({ symbol: 'SAP.DE' });

    const err = await Promise.resolve(getRecommendations.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(err.data.reason).toBe('not_us_or_paid');
  });

  it('discloses truncation when more months exist than the limit', async () => {
    mockRecs(() =>
      Array.from({ length: 20 }, (_, i) => ({
        symbol: 'AAPL',
        period: `2024-${String((i % 12) + 1).padStart(2, '0')}-01`,
        strongBuy: i,
        buy: i,
        hold: i,
        sell: 0,
        strongSell: 0,
      })),
    );
    const ctx = createMockContext({ errors: getRecommendations.errors });
    const input = getRecommendations.input.parse({ symbol: 'AAPL', limit: 6 });
    const result = await getRecommendations.handler(input, ctx);

    expect(result.trends).toHaveLength(6);
    const enrich = getEnrichment(ctx);
    expect(enrich.totalCount).toBe(20);
    expect(enrich.truncated).toBe(true);
    expect(enrich.cap).toBe(6);
  });

  it('format() renders the per-month rating counts', () => {
    const blocks = getRecommendations.format!({
      symbol: 'AAPL',
      trends: [
        {
          symbol: 'AAPL',
          period: '2026-06-01',
          strongBuy: 14,
          buy: 24,
          hold: 15,
          sell: 2,
          strongSell: 0,
        },
      ],
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('2026-06-01');
    expect(text).toContain('14 strong-buy');
    expect(text).toContain('(AAPL)');
  });

  it('characterizes uncapped positive limit and 1 upstream request for non-comma symbols', async () => {
    mockRecs(() => [
      {
        symbol: 'BRK.B',
        period: '2026-10-01',
        strongBuy: 1,
        buy: 1,
        hold: 1,
        sell: 0,
        strongSell: 0,
      },
    ]);
    const res = await runToolContract(getRecommendations, { symbol: 'BRK.B', limit: 500 });
    expect(res.isError).toBeUndefined();
    expect(svc.getFinnhubService().recommendations).toHaveBeenCalledTimes(1);
  });

  it('surfaces trends[].symbol, emits deduplicated substitution notice, and composes with truncation', async () => {
    mockRecs(() => [
      {
        symbol: ' BRK.A ',
        period: '2026-12-01',
        strongBuy: 0,
        buy: 1,
        hold: 3,
        sell: 3,
        strongSell: 3,
      },
      {
        symbol: 'BRK.A',
        period: '2026-11-01',
        strongBuy: 0,
        buy: 1,
        hold: 3,
        sell: 3,
        strongSell: 3,
      },
    ]);
    const brk = await runToolContract(getRecommendations, { symbol: 'BRK.B', limit: 1 });
    expect(brk.structuredContent).toMatchObject({
      symbol: 'BRK.B',
      trends: [{ symbol: 'BRK.A', period: '2026-12-01' }],
      totalCount: 2,
      truncated: true,
      nextOffset: 1,
    });
    const notice = (brk.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain('BRK.B');
    expect(notice.split('BRK.A').length - 1).toBe(1);
    expect(notice).toContain('offset 1');
    expect(brk.content[0]).toMatchObject({ text: expect.stringContaining('(BRK.A)') });

    // Missing/empty/non-string symbol -> null, no notice, no literal "null"
    mockRecs(() => [
      { period: '2026-12-01', strongBuy: 1, buy: 2, hold: 0, sell: 0, strongSell: 0 },
      { symbol: '  ', period: '2026-11-01', strongBuy: 1, buy: 1, hold: 0, sell: 0, strongSell: 0 },
    ]);
    const missing = await runToolContract(getRecommendations, { symbol: 'AAPL' });
    expect(missing.structuredContent).toMatchObject({
      trends: [{ symbol: null }, { symbol: null }],
    });
    expect(missing.structuredContent).not.toHaveProperty('notice');
    expect(missing.content.map((b) => (b.type === 'text' ? b.text : '')).join('')).not.toContain(
      'null',
    );

    // Markdown punctuation in returned symbol stays raw in structuredContent.notice and escapes in trailer
    mockRecs(() => [
      {
        symbol: 'C<D>*E*',
        period: '2026-12-01',
        strongBuy: 1,
        buy: 0,
        hold: 0,
        sell: 0,
        strongSell: 0,
      },
    ]);
    const esc = await runToolContract(getRecommendations, { symbol: 'A*B' });
    const rawNotice = (esc.structuredContent as { notice?: string }).notice ?? '';
    expect(rawNotice).toContain('C<D>*E*');
    const trailer = esc.content[1]?.type === 'text' ? esc.content[1].text : '';
    const quoteBlock = trailer
      .split('\n')
      .filter((line) => line.startsWith('>'))
      .join('\n');
    const parsedTrailer = parseMarkdown(quoteBlock);
    expect(parsedTrailer.nodeTypes).not.toContain('html_inline');
    expect(parsedTrailer.nodeTypes).not.toContain('emph');
    expect(parsedTrailer.text).toBe(rawNotice);
  });

  it('pages deterministically across reshuffled ties using code-unit comparison and handles exhausted pages', async () => {
    const rows = [
      { symbol: 'a', period: '2026-12-01', strongBuy: 2, buy: 1, hold: 0, sell: 0, strongSell: 0 },
      { symbol: 'B', period: '2026-12-01', strongBuy: 2, buy: 2, hold: 0, sell: 0, strongSell: 0 },
      { symbol: 'B', period: '2026-12-01', strongBuy: 2, buy: 1, hold: 1, sell: 0, strongSell: 0 },
      { symbol: 'B', period: '2026-12-01', strongBuy: 2, buy: 1, hold: 0, sell: 1, strongSell: 0 },
      { symbol: 'B', period: '2026-12-01', strongBuy: 2, buy: 1, hold: 0, sell: 0, strongSell: 1 },
      { symbol: 'B', period: '2026-12-01', strongBuy: 2, buy: 1, hold: 0, sell: 0, strongSell: 0 },
      { symbol: 'B', period: '2026-12-01', strongBuy: 1, buy: 5, hold: 0, sell: 0, strongSell: 0 },
      { symbol: null, period: '2026-12-01', strongBuy: 9, buy: 0, hold: 0, sell: 0, strongSell: 0 },
    ];
    let order = [...rows];
    mockRecs(() => order);

    const collected: string[] = [];
    let offset: number | undefined;
    for (let i = 0; i < 12; i++) {
      // Reverse upstream on every other refetch to prove deterministic tie ordering
      order = i % 2 === 0 ? [...rows] : [...rows].reverse();
      const res = await runToolContract(getRecommendations, {
        symbol: 'TEST',
        limit: 1,
        ...(offset !== undefined && { offset }),
      });
      const sc = res.structuredContent as {
        nextOffset?: number;
        trends: Array<{
          buy: number;
          hold: number;
          sell: number;
          strongBuy: number;
          strongSell: number;
          symbol: string | null;
        }>;
      };
      const row = sc.trends[0];
      collected.push(
        `${row?.symbol}:${row?.strongBuy}/${row?.buy}/${row?.hold}/${row?.sell}/${row?.strongSell}`,
      );
      offset = sc.nextOffset;
      if (offset === undefined) break;
    }
    expect(collected).toEqual([
      'B:1/5/0/0/0',
      'B:2/1/0/0/0',
      'B:2/1/0/0/1',
      'B:2/1/0/1/0',
      'B:2/1/1/0/0',
      'B:2/2/0/0/0',
      'a:2/1/0/0/0',
      'null:9/0/0/0/0',
    ]);
    expect(getRecommendations.enrichment).toHaveProperty('nextOffset');
    expect(getRecommendations.enrichment).toHaveProperty('notice');
    expect(getRecommendations.enrichment).not.toHaveProperty('fetchedFrom');
    expect(getRecommendations.enrichment).not.toHaveProperty('fetchedTo');

    // Invalid offsets fail before fetching
    mockRecs(() => rows);
    for (const bad of [-1, 1.5]) {
      const res = await runToolContract(getRecommendations, { symbol: 'TEST', offset: bad });
      expect(res.isError).toBe(true);
      expect(svc.getFinnhubService().recommendations).not.toHaveBeenCalled();
    }

    // Empty upstream still throws no_coverage even with offset > 0
    mockRecs(() => []);
    const empty = await runToolContract(getRecommendations, { symbol: 'TEST', offset: 2 });
    expect(empty.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.NotFound, data: { reason: 'no_coverage' } },
    });

    // Exhausted offset succeeds with empty page, exhausted notice + substitution notice
    mockRecs(() => [
      {
        symbol: 'BRK.A',
        period: '2026-12-01',
        strongBuy: 0,
        buy: 1,
        hold: 3,
        sell: 3,
        strongSell: 3,
      },
    ]);
    const exhausted = await runToolContract(getRecommendations, { symbol: 'BRK.B', offset: 1 });
    expect(exhausted.structuredContent).toMatchObject({
      symbol: 'BRK.B',
      trends: [],
      totalCount: 1,
    });
    expect(exhausted.structuredContent).not.toHaveProperty('truncated');
    expect(exhausted.structuredContent).not.toHaveProperty('nextOffset');
    const exhaustedNotice = (exhausted.structuredContent as { notice?: string }).notice ?? '';
    expect(exhaustedNotice).toContain('BRK.A');
    expect(exhaustedNotice).toContain('traversed');
    expect(exhaustedNotice).not.toMatch(/widen/i);
    expect(exhaustedNotice).not.toMatch(/next offset/i);
    expect(exhausted.content[0]).toMatchObject({
      text: expect.stringContaining('No recommendation trends on this page.'),
    });
  });

  it('escapes symbol, period, and trends[].symbol in format()', () => {
    const raw = getRecommendations.format!({
      symbol: 'A<B>*C*',
      trends: [
        {
          symbol: 'T<1>*2*',
          period: '2026 <Q1> *est*',
          strongBuy: 1,
          buy: 2,
          hold: 3,
          sell: 4,
          strongSell: 5,
        },
      ],
    })
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    const parsed = parseMarkdown(raw);
    expect(parsed.nodeTypes).not.toContain('html_inline');
    expect(parsed.nodeTypes).not.toContain('emph');
    expect(parsed.text).toContain('A<B>*C*');
    expect(parsed.text).toContain('2026 <Q1> *est*');
    expect(parsed.text).toContain('T<1>*2*');
  });

  it.each(['AAPL,MSFT', 'AAPL, MSFT', 'AAPL,', ',AAPL'])(
    'rejects comma-separated symbol %j with multiple_symbols before any upstream call',
    async (symbol) => {
      mockRecs(() => []);
      const service = svc.getFinnhubService();
      const result = await runToolContract(getRecommendations, { symbol });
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
      expect(service.recommendations).not.toHaveBeenCalled();
    },
  );
});
