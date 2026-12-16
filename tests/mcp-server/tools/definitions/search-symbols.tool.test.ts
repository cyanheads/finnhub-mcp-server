/**
 * @fileoverview Tests for finnhub_search_symbols.
 * @module tests/mcp-server/tools/definitions/search-symbols.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FinnhubService } from '@/services/finnhub/finnhub-service.js';

const { counterAddMock } = vi.hoisted(() => ({
  counterAddMock: vi.fn(),
}));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...actual,
    createCounter: (...args: Parameters<typeof actual.createCounter>) => {
      const counter = actual.createCounter(...args);
      return {
        add: (...addArgs: Parameters<typeof counter.add>) => {
          counterAddMock(...addArgs);
          return counter.add(...addArgs);
        },
      };
    },
  };
});

const { searchSymbols } = await import('@/mcp-server/tools/definitions/search-symbols.tool.js');
const svc = await import('@/services/finnhub/finnhub-service.js');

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

function mockSearch(impl: () => unknown): void {
  vi.spyOn(svc, 'getFinnhubService').mockReturnValue({
    search: vi.fn().mockImplementation(async () => impl()),
  } as unknown as FinnhubService);
}

describe('searchSymbols', () => {
  const savedApiKey = process.env.FINNHUB_API_KEY;
  const savedClamp = process.env.FINNHUB_CLAMP_LIMITS;

  beforeEach(() => {
    process.env.FINNHUB_API_KEY = 'test-key';
    delete process.env.FINNHUB_CLAMP_LIMITS;
    counterAddMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (savedApiKey === undefined) delete process.env.FINNHUB_API_KEY;
    else process.env.FINNHUB_API_KEY = savedApiKey;
    if (savedClamp === undefined) delete process.env.FINNHUB_CLAMP_LIMITS;
    else process.env.FINNHUB_CLAMP_LIMITS = savedClamp;
  });

  it('resolves a company name to symbols, likely-US Common Stock first', async () => {
    mockSearch(() => ({
      count: 3,
      result: [
        // Intl common-stock listed before a US one upstream — must be re-sorted.
        {
          symbol: '603020.SS',
          displaySymbol: '603020.SS',
          description: 'Apple Flavor Group',
          type: 'Common Stock',
        },
        { symbol: 'AAPL', displaySymbol: 'AAPL', description: 'Apple Inc', type: 'Common Stock' },
        { symbol: 'APLE', displaySymbol: 'APLE', description: 'Apple Hospitality', type: 'REIT' },
      ],
    }));
    const ctx = createMockContext({ errors: searchSymbols.errors });
    const input = searchSymbols.input.parse({ query: 'apple' });
    const result = await searchSymbols.handler(input, ctx);

    // Likely-US Common Stock surfaces first; isLikelyUS reflects the symbol heuristic.
    expect(result.results[0]?.symbol).toBe('AAPL');
    expect(result.results[0]?.isLikelyUS).toBe(true);
    const intl = result.results.find((r) => r.symbol === '603020.SS');
    expect(intl?.isLikelyUS).toBe(false);
    expect(getEnrichment(ctx).totalCount).toBe(3);
  });

  it('preserves Finnhub order within each result rank', async () => {
    mockSearch(() => ({
      count: 4,
      result: [
        { symbol: 'FIRST.L', displaySymbol: 'FIRST.L', description: 'First', type: 'REIT' },
        { symbol: 'MSFT', displaySymbol: 'MSFT', description: 'Microsoft', type: 'Common Stock' },
        { symbol: 'AAPL', displaySymbol: 'AAPL', description: 'Apple', type: 'Common Stock' },
        { symbol: 'SECOND.L', displaySymbol: 'SECOND.L', description: 'Second', type: 'REIT' },
      ],
    }));

    const result = await searchSymbols.handler(
      searchSymbols.input.parse({ query: 'technology' }),
      createMockContext({ errors: searchSymbols.errors }),
    );

    expect(result.results.map(({ symbol }) => symbol)).toEqual([
      'MSFT',
      'AAPL',
      'FIRST.L',
      'SECOND.L',
    ]);
  });

  it.each([
    { query: 'sPy', symbol: 'SPY', displaySymbol: 'SPY', type: 'ETP' },
    { query: 'tM', symbol: 'TM', displaySymbol: 'TM', type: 'ADR' },
    { query: 'tOy', symbol: 'EXAMPLE.T', displaySymbol: 'TOY', type: 'ADR' },
  ])('returns the exact $query match before applying a one-row limit', async (row) => {
    const { query, ...exact } = row;
    mockSearch(() => ({
      count: 2,
      result: [
        { ...exact, description: 'Exact match' },
        { symbol: 'OTHER', displaySymbol: 'OTHER', description: 'Other', type: 'Common Stock' },
      ],
    }));

    const result = await runToolContract(searchSymbols, { query, limit: 1 });

    expect(result.structuredContent).toMatchObject({
      results: [exact],
      totalCount: 2,
      truncated: true,
      shown: 1,
      cap: 1,
    });
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining(`**${exact.symbol}**`),
    });
  });

  it('retains Finnhub order for duplicate exact matches across security types', async () => {
    mockSearch(() => ({
      count: 2,
      result: ['ADR', 'Common Stock'].map((type) => ({
        symbol: 'BABA',
        displaySymbol: 'BABA',
        description: 'Alibaba',
        type,
      })),
    }));

    const result = await runToolContract(searchSymbols, { query: 'BABA' });

    expect(result.structuredContent).toMatchObject({
      results: [{ type: 'ADR' }, { type: 'Common Stock' }],
    });
  });

  it.each([true, false])(
    'echoes the applied exchange with matches present: %s',
    async (matched) => {
      const results = matched
        ? [
            {
              symbol: 'BAC',
              displaySymbol: 'BAC',
              description: 'Bank of America',
              type: 'Common Stock',
            },
          ]
        : [];
      mockSearch(() => ({ count: results.length, result: results }));

      const result = await runToolContract(searchSymbols, { query: 'bank', exchange: ' us ' });

      expect(svc.getFinnhubService().search).toHaveBeenCalledWith('bank', expect.anything(), 'US');
      expect(result.structuredContent).toMatchObject({ exchange: 'US', results });
      expect(result.content[0]).toMatchObject({ text: expect.stringContaining('Exchange: US') });
    },
  );

  it.each([undefined, '', '   '])('searches globally when the exchange is %j', async (exchange) => {
    mockSearch(() => ({ count: 0, result: [] }));

    const result = await runToolContract(searchSymbols, { query: 'bank', exchange });

    expect(svc.getFinnhubService().search).toHaveBeenCalledWith(
      'bank',
      expect.anything(),
      undefined,
    );
    expect(result.structuredContent).not.toHaveProperty('exchange');
    expect(result.content[0]).toMatchObject({
      text: expect.stringContaining('No matching symbols on this page.'),
    });
  });

  it('rejects a non-string exchange before making an upstream request', async () => {
    const serviceGetter = vi.spyOn(svc, 'getFinnhubService');

    const result = await runToolContract(
      searchSymbols,
      JSON.parse('{"query":"bank","exchange":{"code":"US"}}'),
    );

    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.InvalidParams },
    });
    expect(serviceGetter).not.toHaveBeenCalled();
  });

  it('accepts an exact 20-character query', async () => {
    const search = vi.fn().mockResolvedValue({ count: 0, result: [] });
    vi.spyOn(svc, 'getFinnhubService').mockReturnValue({ search } as unknown as FinnhubService);

    const input = searchSymbols.input.parse({ query: 'abcdefghijklmnopqrst' });
    await searchSymbols.handler(input, createMockContext({ errors: searchSymbols.errors }));

    expect(search).toHaveBeenCalledOnce();
  });

  it('classifies US class-share symbols separately from exchange suffixes and ranks them first', async () => {
    mockSearch(() => ({
      count: 10,
      result: [
        {
          symbol: '603020.SS',
          displaySymbol: '603020.SS',
          description: 'China Co',
          type: 'Common Stock',
        },
        {
          symbol: '2788.T',
          displaySymbol: '2788.T',
          description: 'Japan Co',
          type: 'Common Stock',
        },
        { symbol: 'SHEL.L', displaySymbol: 'SHEL.L', description: 'UK Co', type: 'Common Stock' },
        ...['BRK.A', 'BRK.B', 'BF.A', 'BF.B', 'HEI.A', 'LEN.B', 'MOG.A'].map((symbol) => ({
          symbol,
          displaySymbol: symbol,
          description: `${symbol} class share`,
          type: 'Common Stock',
        })),
      ],
    }));

    const result = await searchSymbols.handler(
      searchSymbols.input.parse({ query: 'class shares' }),
      createMockContext({ errors: searchSymbols.errors }),
    );

    expect(result.results.map(({ symbol }) => symbol)).toEqual([
      'BRK.A',
      'BRK.B',
      'BF.A',
      'BF.B',
      'HEI.A',
      'LEN.B',
      'MOG.A',
      '603020.SS',
      '2788.T',
      'SHEL.L',
    ]);
    expect(result.results.slice(0, 7).every(({ isLikelyUS }) => isLikelyUS)).toBe(true);
    expect(result.results.slice(7).every(({ isLikelyUS }) => !isLikelyUS)).toBe(true);

    const blocks = searchSymbols.format!({ results: result.results });
    const text = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('');
    expect(text).toContain('**BRK.A**');
    expect(text).toContain('likely US');
    expect(text).not.toContain('international');
  });

  it('rejects a 21-character query before resolving the Finnhub service', () => {
    const serviceGetter = vi.spyOn(svc, 'getFinnhubService');
    const parsed = searchSymbols.input.safeParse({ query: 'abcdefghijklmnopqrstu' });

    expect(parsed.success).toBe(false);
    expect(parsed.error?.issues[0]?.message).toContain('20 characters');
    expect(parsed.error?.issues[0]?.message).toContain('shorter company name or ticker fragment');
    expect(serviceGetter).not.toHaveBeenCalled();
  });

  it('emits a notice and zero total when nothing matches', async () => {
    mockSearch(() => ({ count: 0, result: [] }));
    const ctx = createMockContext({ errors: searchSymbols.errors });
    const input = searchSymbols.input.parse({ query: 'zzzznotarealco' });
    const result = await searchSymbols.handler(input, ctx);

    expect(result.results).toHaveLength(0);
    const enrich = getEnrichment(ctx);
    expect(enrich.totalCount).toBe(0);
    expect(enrich.notice).toContain('zzzznotarealco');
  });

  it('discloses truncation when more matches exist than the limit', async () => {
    mockSearch(() => ({
      count: 25,
      result: Array.from({ length: 25 }, (_, i) => ({
        symbol: `SYM${i}`,
        displaySymbol: `SYM${i}`,
        description: `Co ${i}`,
        type: 'Common Stock',
      })),
    }));
    const ctx = createMockContext({ errors: searchSymbols.errors });
    const input = searchSymbols.input.parse({ query: 'bank', limit: 5 });
    const result = await searchSymbols.handler(input, ctx);

    expect(result.results).toHaveLength(5);
    const enrich = getEnrichment(ctx);
    expect(enrich.totalCount).toBe(25);
    expect(enrich.truncated).toBe(true);
    expect(enrich.shown).toBe(5);
    expect(enrich.cap).toBe(5);
  });

  it('format() renders the symbol, description, and likely-US heuristic', () => {
    const blocks = searchSymbols.format!({
      results: [
        {
          symbol: 'AAPL',
          displaySymbol: 'AAPL',
          description: 'Apple Inc',
          type: 'Common Stock',
          isLikelyUS: true,
        },
      ],
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('AAPL');
    expect(text).toContain('Apple Inc');
    expect(text).toContain('likely US');
  });

  it('characterizes verbatim forwarding of padded queries without trimming', async () => {
    mockSearch(() => ({ count: 0, result: [] }));
    const res = await runToolContract(searchSymbols, { query: ' bank ' });
    expect(res.isError).toBeUndefined();
    expect(svc.getFinnhubService().search).toHaveBeenCalledWith(
      ' bank ',
      expect.anything(),
      undefined,
    );
  });

  it.each(['', '   ', '\t\n'])(
    'rejects blank query %j before calling Finnhub with a valid example',
    async (query) => {
      mockSearch(() => ({ count: 0, result: [] }));
      const service = svc.getFinnhubService();
      const res = await runToolContract(searchSymbols, { query });
      expect(res.isError).toBe(true);
      expect(res.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      const issues = (res.structuredContent as { error: { data?: { issues?: unknown[] } } }).error
        .data?.issues;
      expect(issues).toHaveLength(1);
      const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      expect(text).toMatch(/Apple|AAPL/);
      expect(service.search).not.toHaveBeenCalled();
    },
  );

  it('emits exchange-aware empty notice with raw structuredContent and escaped trailer', async () => {
    mockSearch(() => ({ count: 0, result: [] }));
    const res = await runToolContract(searchSymbols, { query: 'bank', exchange: '*US*' });
    expect(res.isError).toBeUndefined();
    const rawNotice = (res.structuredContent as { notice?: string }).notice ?? '';
    expect(rawNotice).toContain('*US*');
    expect(rawNotice).toContain('US');
    expect(rawNotice).toMatch(/omit.*exchange/i);
    const trailer = res.content[1]?.type === 'text' ? res.content[1].text : '';
    const quoteBlock = trailer
      .split('\n')
      .filter((line) => line.startsWith('>'))
      .join('\n');
    const parsedTrailer = parseMarkdown(quoteBlock);
    expect(parsedTrailer.nodeTypes).not.toContain('emph');
    expect(parsedTrailer.text).toBe(rawNotice);

    // Without exchange keeps the exact baseline notice wording
    const globalRes = await runToolContract(searchSymbols, { query: '*x*' });
    const globalNotice = (globalRes.structuredContent as { notice?: string }).notice ?? '';
    expect(globalNotice).toBe(
      'No symbols matched "*x*". Try the company\'s common name or a ticker fragment.',
    );
    const globalTrailer = globalRes.content[1]?.type === 'text' ? globalRes.content[1].text : '';
    const globalQuote = globalTrailer
      .split('\n')
      .filter((line) => line.startsWith('>'))
      .join('\n');
    expect(parseMarkdown(globalQuote).nodeTypes).not.toContain('emph');
    expect(parseMarkdown(globalQuote).text).toBe(globalNotice);
  });

  it('pages ranked results via offset/nextOffset preserving Finnhub order within each tier', async () => {
    const upstream = {
      count: 4,
      result: [
        { symbol: 'ZZ.L', displaySymbol: 'ZZ.L', description: 'Z', type: 'ETP' },
        { symbol: 'MSFT', displaySymbol: 'MSFT', description: 'Microsoft', type: 'Common Stock' },
        { symbol: 'AAPL', displaySymbol: 'AAPL', description: 'Apple', type: 'Common Stock' },
        { symbol: 'BANK', displaySymbol: 'BANK', description: 'Exact', type: 'ETP' },
      ],
    };
    mockSearch(() => upstream);
    const seen: string[] = [];
    let offset: number | undefined;
    for (let i = 0; i < 10; i++) {
      const res = await runToolContract(searchSymbols, {
        query: 'bank',
        limit: 1,
        ...(offset !== undefined && { offset }),
      });
      const sc = res.structuredContent as {
        nextOffset?: number;
        results: Array<{ symbol: string }>;
        totalCount: number;
      };
      expect(sc.totalCount).toBe(4);
      seen.push(...sc.results.map((r) => r.symbol));
      offset = sc.nextOffset;
      if (offset === undefined) break;
    }
    expect(seen).toEqual(['BANK', 'MSFT', 'AAPL', 'ZZ.L']);
    expect(svc.getFinnhubService().search).toHaveBeenCalledTimes(4);
    expect(searchSymbols.enrichment).toHaveProperty('nextOffset');
    expect(searchSymbols.enrichment).not.toHaveProperty('fetchedFrom');
    expect(searchSymbols.enrichment).not.toHaveProperty('fetchedTo');
  });

  it('handles offset validation, exhausted pages, and count > result.length cleanly', async () => {
    mockSearch(() => ({ count: 0, result: [] }));
    for (const bad of [-1, 1.5]) {
      const res = await runToolContract(searchSymbols, { query: 'bank', offset: bad });
      expect(res.isError).toBe(true);
      expect(svc.getFinnhubService().search).not.toHaveBeenCalled();
    }

    // count > result.length with rows present: totalCount stays count, no truncated/nextOffset on last row
    mockSearch(() => ({
      count: 50,
      result: [{ symbol: 'BAC', displaySymbol: 'BAC', description: 'BofA', type: 'Common Stock' }],
    }));
    const last = await runToolContract(searchSymbols, { query: 'bank', limit: 10 });
    expect(last.structuredContent).toMatchObject({ totalCount: 50 });
    expect(last.structuredContent).not.toHaveProperty('truncated');
    expect(last.structuredContent).not.toHaveProperty('nextOffset');

    // Exhausted offset
    const exhausted = await runToolContract(searchSymbols, { query: 'bank', limit: 10, offset: 1 });
    expect(exhausted.structuredContent).toMatchObject({ totalCount: 50, results: [] });
    expect(exhausted.structuredContent).not.toHaveProperty('truncated');
    expect(exhausted.structuredContent).not.toHaveProperty('nextOffset');
    const exhaustedNotice = (exhausted.structuredContent as { notice?: string }).notice ?? '';
    expect(exhaustedNotice).toContain('traversed');
    expect(exhaustedNotice).not.toMatch(/widen/i);
    expect(exhaustedNotice).not.toMatch(/next offset/i);
    expect(exhausted.content[0]).toMatchObject({
      text: expect.stringContaining('No matching symbols on this page.'),
    });

    // count > 0 with empty result array: distinct notice (not zero-match, not traversed)
    mockSearch(() => ({ count: 7, result: [] }));
    const mismatch = await runToolContract(searchSymbols, { query: 'bank' });
    expect(mismatch.structuredContent).toMatchObject({ totalCount: 7, results: [] });
    expect(mismatch.structuredContent).not.toHaveProperty('truncated');
    expect(mismatch.structuredContent).not.toHaveProperty('nextOffset');
    const mismatchNotice = (mismatch.structuredContent as { notice?: string }).notice ?? '';
    expect(mismatchNotice).toContain('7');
    expect(mismatchNotice).not.toContain('No symbols matched');
    expect(mismatchNotice).not.toContain('traversed');
  });

  it('allows limits up to 250 without clamping and clamps larger limits for short and over-cap responses', async () => {
    const makeRows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        symbol: `SYM${i}`,
        displaySymbol: `SYM${i}`,
        description: `Company ${i}`,
        type: 'Common Stock',
      }));

    // limit: 51 on 11 rows -> no clamp, no notice, no counter, no nextOffset
    mockSearch(() => ({ count: 11, result: makeRows(11) }));
    const ctx51 = createMockContext({ errors: searchSymbols.errors });
    const log51 = vi.spyOn(ctx51.log, 'info');
    const res51 = await searchSymbols.handler(
      searchSymbols.input.parse({ query: 'bank', limit: 51 }),
      ctx51,
    );
    expect(res51.results).toHaveLength(11);
    expect(getEnrichment(ctx51)).toEqual({ totalCount: 11 });
    expect(counterAddMock).not.toHaveBeenCalled();
    expect(log51).not.toHaveBeenCalledWith('Clamped oversized page limit', expect.anything());

    // limit: 500 on 11 rows (short) -> returns all 11 with clamp notice stating no remainder, no truncated/cap/nextOffset
    const shortRes = await runToolContract(searchSymbols, { query: 'bank', limit: 500 });
    expect(shortRes.structuredContent).toMatchObject({ totalCount: 11 });
    expect((shortRes.structuredContent as { results: unknown[] }).results).toHaveLength(11);
    expect(shortRes.structuredContent).not.toHaveProperty('truncated');
    expect(shortRes.structuredContent).not.toHaveProperty('cap');
    expect(shortRes.structuredContent).not.toHaveProperty('nextOffset');
    const shortNotice = (shortRes.structuredContent as { notice?: string }).notice ?? '';
    expect(shortNotice).toMatch(/500.*250.*11/);
    expect(shortNotice).toContain('no further rows remain');
    expect(counterAddMock).toHaveBeenCalledWith(1, { tool: 'finnhub_search_symbols' });

    // limit: 500 on 260 rows (over cap) -> 250 returned, truncated, cap=250, nextOffset=250, joined notice, log + counter
    counterAddMock.mockReset();
    mockSearch(() => ({ count: 260, result: makeRows(260) }));
    const ctxOver = createMockContext({ errors: searchSymbols.errors });
    const logOver = vi.spyOn(ctxOver.log, 'info');
    const overRes = await searchSymbols.handler(
      searchSymbols.input.parse({ query: 'bank', limit: 500 }),
      ctxOver,
    );
    expect(overRes.results).toHaveLength(250);
    const overEnrich = getEnrichment(ctxOver);
    expect(overEnrich).toMatchObject({
      totalCount: 260,
      truncated: true,
      shown: 250,
      cap: 250,
      nextOffset: 250,
    });
    expect(String(overEnrich.notice)).toMatch(/500.*250.*260.*10 remaining/);
    expect(String(overEnrich.notice)).toContain('offset 250');
    expect(logOver).toHaveBeenCalledWith('Clamped oversized page limit', {
      tool: 'finnhub_search_symbols',
      requested: 500,
      applied: 250,
    });
    expect(counterAddMock).toHaveBeenCalledWith(1, { tool: 'finnhub_search_symbols' });

    const overContract = await runToolContract(searchSymbols, { query: 'bank', limit: 500 });
    expect(overContract.content[1]).toMatchObject({
      text: expect.stringMatching(/500.*250.*260.*10 remaining/),
    });

    const limitDesc = searchSymbols.input.shape.limit.description ?? '';
    expect(limitDesc.match(/\b10\b/g)).toHaveLength(1);
    expect(limitDesc.match(/\b250\b/g)).toHaveLength(1);
  });

  it('rejects limits above 250 with limit_exceeded before fetching when FINNHUB_CLAMP_LIMITS=false', async () => {
    vi.resetModules();
    process.env.FINNHUB_API_KEY = 'test-key';
    process.env.FINNHUB_CLAMP_LIMITS = 'false';
    const freshSvc = await import('@/services/finnhub/finnhub-service.js');
    const { searchSymbols: freshTool } = await import(
      '@/mcp-server/tools/definitions/search-symbols.tool.js'
    );
    const searchFn = vi.fn().mockResolvedValue({ count: 0, result: [] });
    vi.spyOn(freshSvc, 'getFinnhubService').mockReturnValue({
      search: searchFn,
    } as unknown as typeof freshSvc.FinnhubService.prototype);

    const ok = await runToolContract(freshTool, { query: 'bank', limit: 250 });
    expect(ok.isError).toBeUndefined();
    expect(searchFn).toHaveBeenCalledTimes(1);

    searchFn.mockClear();
    const rejected = await runToolContract(freshTool, { query: 'bank', limit: 251 });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'limit_exceeded' },
      },
    });
    expect(searchFn).not.toHaveBeenCalled();
  });

  it('escapes symbol, displaySymbol, description, and type in format() and mentions _insider_activity', () => {
    const raw = searchSymbols.format!({
      results: [
        {
          symbol: 'S<1>*2*',
          displaySymbol: 'D<1>*2*',
          description: 'Company <TEST> *Holdings*',
          type: 'Common <T> *Stock*',
          isLikelyUS: true,
        },
        {
          symbol: 'BRK.B',
          displaySymbol: '603020.SS',
          description: 'AT&T',
          type: '',
          isLikelyUS: true,
        },
      ],
    })
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    const parsed = parseMarkdown(raw);
    expect(parsed.nodeTypes).not.toContain('html_inline');
    expect(parsed.nodeTypes).not.toContain('emph');
    expect(parsed.text).toContain('S<1>*2*');
    expect(parsed.text).toContain('D<1>*2*');
    expect(parsed.text).toContain('Company <TEST> *Holdings*');
    expect(parsed.text).toContain('Common <T> *Stock*');
    expect(parsed.text).toContain('BRK.B');
    expect(parsed.text).toContain('603020.SS');
    expect(parsed.text).toContain('AT&T');
    expect(searchSymbols.output.shape.results.element.shape.symbol.description).toContain(
      '_insider_activity',
    );
  });
});
