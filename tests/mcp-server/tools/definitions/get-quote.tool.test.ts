/**
 * @fileoverview Tests for finnhub_get_quote.
 * @module tests/mcp-server/tools/definitions/get-quote.tool.test
 */

import { forbidden, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getQuote } from '@/mcp-server/tools/definitions/get-quote.tool.js';
import * as svc from '@/services/finnhub/finnhub-service.js';

interface Mocks {
  marketStatus?: () => unknown;
  quote?: () => unknown;
}

function mockService(mocks: Mocks): void {
  vi.spyOn(svc, 'getFinnhubService').mockReturnValue({
    quote: vi.fn().mockImplementation(async () => {
      const v = mocks.quote?.();
      if (v instanceof Error) throw v;
      return v;
    }),
    marketStatus: vi.fn().mockImplementation(async () => {
      const v = mocks.marketStatus?.();
      if (v instanceof Error) throw v;
      return v;
    }),
  } as unknown as svc.FinnhubService);
}

const liveQuote = {
  c: 291.13,
  d: -4.5,
  dp: -1.5222,
  h: 297.14,
  l: 289.62,
  o: 296.03,
  pc: 295.63,
  t: 1781294400,
};

const openStatusSameDay = {
  exchange: 'US',
  holiday: null,
  isOpen: true,
  session: 'regular',
  t: 1781294460,
  timezone: 'America/New_York',
};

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

describe('getQuote', () => {
  afterEach(() => vi.restoreAllMocks());

  it('normalizes the symbol in forbidden error data and text', async () => {
    mockService({
      quote: () => forbidden('HTTP 403'),
      marketStatus: () => ({ isOpen: false, session: null, holiday: null }),
    });
    const result = await runToolContract(getQuote, { symbol: ' shop.to ' });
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
    expect(svc.getFinnhubService().quote).toHaveBeenCalledWith('SHOP.TO', expect.anything());
  });

  it.each([
    ['aapl', 'AAPL'],
    ['mSfT', 'MSFT'],
    [' AAPL ', 'AAPL'],
    [' brk.b ', 'BRK.B'],
    [' BF-A ', 'BF-A'],
  ])('normalizes %s before quote requests and on both surfaces', async (symbol, normalized) => {
    mockService({
      quote: () => liveQuote,
      marketStatus: () => openStatusSameDay,
    });
    const service = svc.getFinnhubService();
    const result = await runToolContract(getQuote, { symbol });
    expect(service.quote).toHaveBeenCalledWith(normalized, expect.anything());
    expect(result.structuredContent).toMatchObject({ symbol: normalized, current: 291.13 });
    expect(result.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ text: expect.stringContaining(`**${normalized}**`) }),
      ]),
    );
  });

  it.each(['', '   ', '\t\n'])(
    'rejects blank required symbol %j before any upstream work',
    async (symbol) => {
      mockService({ quote: () => liveQuote });
      const service = svc.getFinnhubService();
      const result = await runToolContract(getQuote, { symbol });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(service.quote).not.toHaveBeenCalled();
      expect(service.marketStatus).not.toHaveBeenCalled();
    },
  );

  it('preserves an uppercase US class-share symbol in the quote and text', async () => {
    mockService({
      quote: () => liveQuote,
      marketStatus: () => openStatusSameDay,
    });
    const result = await getQuote.handler(
      getQuote.input.parse({ symbol: 'BRK.B' }),
      createMockContext({ errors: getQuote.errors }),
    );
    expect(result.symbol).toBe('BRK.B');
    expect(getQuote.format!(result)).toEqual([
      expect.objectContaining({ text: expect.stringContaining('**BRK.B**') }),
    ]);
  });

  it('returns a live quote with priceIsLive=true when the market is open', async () => {
    mockService({
      quote: () => liveQuote,
      marketStatus: () => openStatusSameDay,
    });
    const ctx = createMockContext({ errors: getQuote.errors });
    const input = getQuote.input.parse({ symbol: 'AAPL' });
    const result = await getQuote.handler(input, ctx);

    expect(result.symbol).toBe('AAPL');
    expect(result.current).toBe(291.13);
    expect(result.percentChange).toBe(-1.5222);
    expect(result.marketOpen).toBe(true);
    expect(result.priceIsLive).toBe(true);
    expect(result).toMatchObject({ session: 'regular', holiday: null });
    expect(result).toEqual(expect.schemaMatching(getQuote.output));
    expect(result.quoteTime).toBe(new Date(1781294400 * 1000).toISOString());

    const text = getQuote.format!(result)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(text).toContain('(regular — live)');
    expect(text).toContain('Market session: regular');
  });

  it('marks priceIsLive=false when the market is closed', async () => {
    mockService({
      quote: () => liveQuote,
      marketStatus: () => ({ holiday: null, isOpen: false, session: null }),
    });
    const ctx = createMockContext({ errors: getQuote.errors });
    const input = getQuote.input.parse({ symbol: 'AAPL' });
    const result = await getQuote.handler(input, ctx);

    expect(result.marketOpen).toBe(false);
    expect(result.priceIsLive).toBe(false);
  });

  it('returns and formats pre-market status without treating the quote as live', async () => {
    mockService({
      quote: () => liveQuote,
      marketStatus: () => ({ holiday: null, isOpen: false, session: 'pre-market' }),
    });
    const ctx = createMockContext({ errors: getQuote.errors });

    const result = await getQuote.handler(getQuote.input.parse({ symbol: 'AAPL' }), ctx);

    expect(result).toMatchObject({
      marketOpen: false,
      priceIsLive: false,
      session: 'pre-market',
      holiday: null,
    });
    const text = getQuote.format!(result)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(text).toContain('(pre-market — last trade, market closed)');
    expect(text).toContain('Market session: pre-market');
  });

  it('returns and formats a named holiday closure without inventing a session', async () => {
    mockService({
      quote: () => liveQuote,
      marketStatus: () => ({ holiday: 'Christmas Day', isOpen: false, session: null }),
    });
    const ctx = createMockContext({ errors: getQuote.errors });

    const result = await getQuote.handler(getQuote.input.parse({ symbol: 'AAPL' }), ctx);

    expect(result).toMatchObject({
      marketOpen: false,
      priceIsLive: false,
      session: null,
      holiday: 'Christmas Day',
    });
    const text = getQuote.format!(result)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(text).toContain('(last trade, market closed)');
    expect(text).toContain('Holiday: Christmas Day');
    expect(text).not.toContain('Market session:');
  });

  it('degrades to marketOpen=null / priceIsLive=false when market-status fails', async () => {
    mockService({
      quote: () => liveQuote,
      marketStatus: () => new Error('status endpoint down'),
    });
    const ctx = createMockContext({ errors: getQuote.errors });
    const input = getQuote.input.parse({ symbol: 'AAPL' });
    const result = await getQuote.handler(input, ctx);

    expect(result.current).toBe(291.13);
    expect(result.marketOpen).toBeNull();
    expect(result.priceIsLive).toBe(false);
    expect(result).toMatchObject({ session: null, holiday: null });
    expect(result).toEqual(expect.schemaMatching(getQuote.output));

    const text = getQuote.format!(result)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(text).toContain('(freshness unknown)');
    expect(text).not.toContain('Market session:');
    expect(text).not.toContain('Holiday:');
  });

  it('throws symbol_not_found on the all-zero sentinel (c=0, t=0, d/dp null)', async () => {
    mockService({
      quote: () => ({ c: 0, d: null, dp: null, h: 0, l: 0, o: 0, pc: 0, t: 0 }),
      marketStatus: () => ({ holiday: null, isOpen: false, session: null }),
    });
    const ctx = createMockContext({ errors: getQuote.errors });
    const input = getQuote.input.parse({ symbol: 'ZZZZBOGUS' });

    const err = await Promise.resolve(getQuote.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data.reason).toBe('symbol_not_found');
  });

  it('re-keys an upstream 403 to not_us_or_paid (Forbidden)', async () => {
    mockService({
      quote: () => forbidden('HTTP 403'),
      marketStatus: () => ({ holiday: null, isOpen: false, session: null }),
    });
    const ctx = createMockContext({ errors: getQuote.errors });
    const input = getQuote.input.parse({ symbol: 'SHOP.TO' });

    const err = await Promise.resolve(getQuote.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(err.data.reason).toBe('not_us_or_paid');
  });

  it('format() renders closed-market freshness and exact numeric change', () => {
    const closed = getQuote.format!({
      symbol: 'AAPL',
      current: 291.13,
      change: -4.5,
      percentChange: -1.52,
      high: 297,
      low: 289,
      open: 296,
      previousClose: 295.63,
      quoteTime: '2026-06-12T00:00:00.000Z',
      marketOpen: false,
      session: null,
      holiday: null,
      priceIsLive: false,
    });
    const text = closed.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toBe(
      '**AAPL** $291.13 ▼ -1.52% (last trade, market closed)\n' +
        'Change: -4.5 | Open: 296 | High: 297 | Low: 289 | Prev close: 295.63\n' +
        'Quote time: 2026-06-12T00:00:00.000Z | Market open: no',
    );
  });

  it('format() preserves the existing unknown-freshness wording', () => {
    const blocks = getQuote.format!({
      symbol: 'AAPL',
      current: 291.13,
      change: -4.5,
      percentChange: -1.52,
      high: 297,
      low: 289,
      open: 296,
      previousClose: 295.63,
      quoteTime: '2026-06-12T00:00:00.000Z',
      marketOpen: null,
      session: null,
      holiday: null,
      priceIsLive: false,
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');

    expect(text).toContain('(freshness unknown)');
    expect(text).not.toContain('Market open:');
  });

  it('characterizes null change/percentChange and 2-request forwarding for non-comma symbols', async () => {
    mockService({
      quote: () => ({ ...liveQuote, d: null, dp: null }),
      marketStatus: () => ({ isOpen: false, session: null, holiday: null }),
    });
    const service = svc.getFinnhubService();
    const result = await runToolContract(getQuote, { symbol: '603020.SS' });
    expect(result.isError).toBeUndefined();
    expect(service.quote).toHaveBeenCalledTimes(1);
    expect(service.marketStatus).toHaveBeenCalledTimes(1);
    expect(service.quote).toHaveBeenCalledWith('603020.SS', expect.anything());
    const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('Change: n/a');
    expect(text).toContain('n/a');
  });

  it('forwards non-comma semicolon delimiter without multiple_symbols rejection', async () => {
    mockService({
      quote: () => liveQuote,
      marketStatus: () => ({ isOpen: false, session: null, holiday: null }),
    });
    const result = await runToolContract(getQuote, { symbol: 'AAPL;MSFT' });
    expect(result.isError).toBeUndefined();
    expect(svc.getFinnhubService().quote).toHaveBeenCalledWith('AAPL;MSFT', expect.anything());
  });

  it.each(['overnight', 'extended-after-hours'])(
    'accepts session %j verbatim on both surfaces with 2 upstream calls',
    async (session) => {
      mockService({
        quote: () => ({
          c: 123.62,
          d: -3.91,
          dp: -3.0659,
          h: 129.67,
          l: 123.54,
          o: 127.31,
          pc: 127.53,
          t: 1797282000,
        }),
        marketStatus: () => ({
          exchange: 'US',
          holiday: null,
          isOpen: false,
          session,
          t: 1797301712,
          timezone: 'America/New_York',
        }),
      });
      const service = svc.getFinnhubService();
      const result = await runToolContract(getQuote, { symbol: 'NVDA' });
      expect(result.isError).toBeUndefined();
      expect(service.quote).toHaveBeenCalledTimes(1);
      expect(service.marketStatus).toHaveBeenCalledTimes(1);
      expect(result.structuredContent).toMatchObject({
        marketOpen: false,
        priceIsLive: false,
        session,
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      expect(text).toContain(`(${session} — last trade, market closed)`);
      expect(text).toContain(`Market session: ${session}`);
    },
  );

  it.each([undefined, null, '', '   ', 42])(
    'normalizes omitted, empty, or non-string session/holiday (%j) to null without blank lines',
    async (bad) => {
      mockService({
        quote: () => liveQuote,
        marketStatus: () => ({
          exchange: 'US',
          holiday: bad,
          isOpen: false,
          session: bad,
          t: 1797301712,
          timezone: 'America/New_York',
        }),
      });
      const result = await runToolContract(getQuote, { symbol: 'NVDA' });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        marketOpen: false,
        session: null,
        holiday: null,
        priceIsLive: false,
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      expect(text).toContain('(last trade, market closed)');
      expect(text).not.toContain('Market session:');
      expect(text).not.toContain('Holiday:');
    },
  );

  it('distinguishes same-day closed, earlier-day open, and UTC-midnight-crossing same-day open', async () => {
    // Same-day post-market close (2026-12-14)
    mockService({
      quote: () => ({ ...liveQuote, c: 123.62, pc: 127.53, t: 1797282000 }),
      marketStatus: () => ({
        exchange: 'US',
        holiday: null,
        isOpen: false,
        session: 'post-market',
        t: 1797282060,
        timezone: 'America/New_York',
      }),
    });
    const closed = await runToolContract(getQuote, { symbol: 'NVDA' });
    expect(closed.structuredContent).toMatchObject({ marketOpen: false, priceIsLive: false });
    const closedText = closed.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(closedText).toContain('(post-market — last trade, market closed)');
    expect(closedText).not.toContain('prior close');

    // Earlier-day trade during open hours (2026-12-11 quote on 2026-12-14)
    mockService({
      quote: () => ({ ...liveQuote, t: 1797022800 }),
      marketStatus: () => ({
        exchange: 'US',
        holiday: null,
        isOpen: true,
        session: 'regular',
        t: 1797264000,
        timezone: 'America/New_York',
      }),
    });
    const stale = await runToolContract(getQuote, { symbol: 'NVDA' });
    expect(stale.structuredContent).toMatchObject({ marketOpen: true, priceIsLive: false });
    expect(stale.content.map((b) => (b.type === 'text' ? b.text : '')).join('')).toContain(
      '(regular — last trade from an earlier day, market open)',
    );

    // Same exchange day across UTC midnight in America/New_York
    const quoteEpoch = Math.floor(Date.parse('2026-06-12T20:00:00Z') / 1000);
    const statusEpoch = Math.floor(Date.parse('2026-06-13T00:30:00Z') / 1000);
    mockService({
      quote: () => ({ ...liveQuote, t: quoteEpoch }),
      marketStatus: () => ({
        exchange: 'US',
        holiday: null,
        isOpen: true,
        session: 'regular',
        t: statusEpoch,
        timezone: 'America/New_York',
      }),
    });
    const crossUtc = await runToolContract(getQuote, { symbol: 'NVDA' });
    expect(crossUtc.structuredContent).toMatchObject({ marketOpen: true, priceIsLive: true });
    expect(crossUtc.content.map((b) => (b.type === 'text' ? b.text : '')).join('')).toContain(
      '(regular — live)',
    );
  });

  it.each([
    { marketOpen: true, priceIsLive: true, session: 'regular', expected: 'regular — live' },
    { marketOpen: true, priceIsLive: true, session: null, expected: 'live' },
    {
      marketOpen: true,
      priceIsLive: false,
      session: 'regular',
      expected: 'regular — last trade from an earlier day, market open',
    },
    {
      marketOpen: true,
      priceIsLive: false,
      session: null,
      expected: 'last trade from an earlier day, market open',
    },
    {
      marketOpen: false,
      priceIsLive: false,
      session: 'post-market',
      expected: 'post-market — last trade, market closed',
    },
    { marketOpen: false, priceIsLive: false, session: null, expected: 'last trade, market closed' },
    { marketOpen: null, priceIsLive: false, session: 'regular', expected: 'freshness unknown' },
    { marketOpen: null, priceIsLive: false, session: null, expected: 'freshness unknown' },
    { marketOpen: null, priceIsLive: true, session: 'regular', expected: 'freshness unknown' },
  ])(
    'format() renders freshness for marketOpen=$marketOpen priceIsLive=$priceIsLive session=$session',
    ({ marketOpen, priceIsLive, session, expected }) => {
      const text = getQuote.format!({
        symbol: 'NVDA',
        current: 120,
        change: 1,
        percentChange: 0.5,
        high: 121,
        low: 119,
        open: 119.5,
        previousClose: 119,
        quoteTime: '2026-12-14T21:00:00.000Z',
        marketOpen,
        session,
        holiday: null,
        priceIsLive,
      })
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');
      expect(text).toContain(`(${expected})`);
      expect(text).not.toContain('prior close');
    },
  );

  it.each([
    {
      label: 'NaN status.t',
      status: {
        isOpen: true,
        session: 'regular',
        holiday: null,
        t: Number.NaN,
        timezone: 'America/New_York',
      },
    },
    {
      label: 'Infinity status.t',
      status: {
        isOpen: true,
        session: 'regular',
        holiday: null,
        t: Number.POSITIVE_INFINITY,
        timezone: 'America/New_York',
      },
    },
    {
      label: 'omitted status.t',
      status: { isOpen: true, session: 'regular', holiday: null, timezone: 'America/New_York' },
    },
    {
      label: 'out-of-range status.t',
      status: {
        isOpen: true,
        session: 'regular',
        holiday: null,
        t: 1e20,
        timezone: 'America/New_York',
      },
    },
    {
      label: 'omitted timezone',
      status: { isOpen: true, session: 'regular', holiday: null, t: liveQuote.t },
    },
    {
      label: 'empty timezone',
      status: { isOpen: true, session: 'regular', holiday: null, t: liveQuote.t, timezone: '' },
    },
    {
      label: 'invalid timezone',
      status: {
        isOpen: true,
        session: 'regular',
        holiday: 'X',
        t: liveQuote.t,
        timezone: 'Mars/Olympus',
      },
    },
  ])('degrades to unknown status on isOpen=true with $label', async ({ status }) => {
    mockService({ quote: () => liveQuote, marketStatus: () => status });
    const ctx = createMockContext({ errors: getQuote.errors });
    const warnSpy = vi.spyOn(ctx.log, 'warning');
    const result = await getQuote.handler(getQuote.input.parse({ symbol: 'NVDA' }), ctx);
    expect(result).toMatchObject({
      marketOpen: null,
      session: null,
      holiday: null,
      priceIsLive: false,
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
  });

  it('documents the exchange-date freshness rule without calling current prior close', () => {
    expect(getQuote.description).not.toContain('prior close');
    expect(getQuote.output.shape.current.description).toContain('previousClose');
    expect(getQuote.output.shape.priceIsLive.description).toContain('timezone');
  });

  it('preserves exact change and percentChange precision including sub-cent and -0', async () => {
    mockService({
      quote: () => ({ ...liveQuote, d: 0.0025, dp: -3.0659 }),
      marketStatus: () => ({ isOpen: false, session: 'post-market', holiday: null }),
    });
    const res = await runToolContract(getQuote, { symbol: 'NVDA' });
    expect(res.structuredContent).toMatchObject({ change: 0.0025, percentChange: -3.0659 });
    const text = res.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('-3.0659%');
    expect(text).toContain('Change: 0.0025');

    const cases: Array<{
      change: number | null;
      pct: number | null;
      expectedChg: string;
      expectedPct: string;
    }> = [
      { change: -0.005, pct: 0.005, expectedChg: 'Change: -0.005', expectedPct: '▲ +0.005%' },
      { change: 0.005, pct: -0.0025, expectedChg: 'Change: 0.005', expectedPct: '▼ -0.0025%' },
      { change: 0, pct: 0, expectedChg: 'Change: 0', expectedPct: '▬ 0%' },
      { change: -0, pct: -0, expectedChg: 'Change: 0', expectedPct: '▬ 0%' },
      { change: null, pct: null, expectedChg: 'Change: n/a', expectedPct: 'n/a' },
    ];
    for (const c of cases) {
      const formatted = getQuote.format!({
        symbol: 'NVDA',
        current: 100,
        change: c.change,
        percentChange: c.pct,
        high: 101,
        low: 99,
        open: 100,
        previousClose: 100,
        quoteTime: '2026-12-14T21:00:00.000Z',
        marketOpen: false,
        session: null,
        holiday: null,
        priceIsLive: false,
      })
        .map((b) => (b.type === 'text' ? b.text : ''))
        .join('');
      expect(formatted).toContain(c.expectedChg);
      expect(formatted).toContain(c.expectedPct);
      if (Object.is(c.change, -0)) {
        expect(formatted).not.toContain('Change: -0');
        expect(formatted).not.toContain('-0%');
      }
    }
  });

  it('escapes symbol, both session sites, and holiday in format()', () => {
    const raw = getQuote.format!({
      symbol: 'A<B>*C*',
      current: 10,
      change: 1,
      percentChange: 10,
      high: 10,
      low: 9,
      open: 9,
      previousClose: 9,
      quoteTime: '2026-12-14T21:00:00.000Z',
      marketOpen: false,
      session: 'after <S> *hours*',
      holiday: 'Company <TEST> *Holdings*',
      priceIsLive: false,
    })
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    const parsed = parseMarkdown(raw);
    expect(parsed.nodeTypes).not.toContain('html_inline');
    expect(parsed.nodeTypes).not.toContain('emph');
    expect(parsed.text).toContain('A<B>*C*');
    expect(parsed.text.split('after <S> *hours*').length - 1).toBe(2);
    expect(parsed.text).toContain('Holiday: Company <TEST> *Holdings*');

    for (const sym of ['BRK.B', '603020.SS', 'AT&T']) {
      const symText = parseMarkdown(
        getQuote.format!({
          symbol: sym,
          current: 10,
          change: 0,
          percentChange: 0,
          high: 10,
          low: 10,
          open: 10,
          previousClose: 10,
          quoteTime: '2026-12-14T21:00:00.000Z',
          marketOpen: false,
          session: null,
          holiday: null,
          priceIsLive: false,
        })
          .map((b) => (b.type === 'text' ? b.text : ''))
          .join(''),
      ).text;
      expect(symText).toContain(sym);
    }
  });

  it.each(['AAPL,MSFT', 'AAPL, MSFT', 'AAPL,', ',AAPL'])(
    'rejects comma-separated symbol %j with multiple_symbols before any upstream call',
    async (symbol) => {
      mockService({ quote: () => liveQuote, marketStatus: () => openStatusSameDay });
      const service = svc.getFinnhubService();
      const result = await runToolContract(getQuote, { symbol });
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
      expect(service.quote).not.toHaveBeenCalled();
      expect(service.marketStatus).not.toHaveBeenCalled();
    },
  );
});
