/**
 * @fileoverview Tests for finnhub_get_earnings.
 * @module tests/mcp-server/tools/definitions/get-earnings.tool.test
 */

import { forbidden, JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as serverConfig from '@/config/server-config.js';
import { getEarnings } from '@/mcp-server/tools/definitions/get-earnings.tool.js';
import * as svc from '@/services/finnhub/finnhub-service.js';

function wireText(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

function collectMarkdown(markdown: string): { nodeTypes: string[]; text: string } {
  const walker = new Parser().parse(markdown).walker();
  const nodeTypes: string[] = [];
  let text = '';
  for (let step = walker.next(); step; step = walker.next()) {
    const { node, entering } = step;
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

interface Mocks {
  earnings?: (...args: unknown[]) => unknown;
  earningsCalendar?: (...args: unknown[]) => unknown;
}

function mockService(mocks: Mocks): void {
  const wrap = (fn?: (...args: unknown[]) => unknown) =>
    vi.fn().mockImplementation(async (...args: unknown[]) => {
      const v = fn?.(...args);
      if (v instanceof Error) throw v;
      return v;
    });
  vi.spyOn(svc, 'getFinnhubService').mockReturnValue({
    earnings: wrap(mocks.earnings),
    earningsCalendar: wrap(mocks.earningsCalendar),
  } as unknown as svc.FinnhubService);
}

describe('getEarnings', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each(['history', 'calendar'] as const)(
    'normalizes the symbol in forbidden %s errors',
    async (mode) => {
      mockService({
        earnings: () => forbidden('HTTP 403'),
        earningsCalendar: () => forbidden('HTTP 403'),
      });
      const result = await runToolContract(getEarnings, { mode, symbol: ' sap.de ' });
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
    },
  );

  it.each([
    [' spy ', 'SPY'],
    ['qqq', 'QQQ'],
    ['zzzzbogus', 'ZZZZBOGUS'],
  ])(
    'normalizes %s history and preserves conditional empty-success guidance on both surfaces',
    async (symbol, normalized) => {
      mockService({ earnings: () => [] });
      const result = await runToolContract(getEarnings, { mode: 'history', symbol });
      expect(svc.getFinnhubService().earnings).toHaveBeenCalledWith(normalized, expect.anything());
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        mode: 'history',
        history: [],
        totalCount: 0,
        notice: expect.stringContaining('ETFs, funds, or trusts may'),
      });
      const text = result.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      expect(text).toContain('ETFs, funds, or trusts may');
      expect(text).toContain(`"${normalized}"`);
      expect(text).toContain('finnhub_get_quote');
      expect(text).toContain('finnhub_search_symbols');
      expect(svc.getFinnhubService().earnings).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    [' brk.b ', 'BRK.B'],
    ['   ', undefined],
  ])(
    'normalizes optional calendar filter %j before fetching and empty-result guidance',
    async (symbol, normalized) => {
      mockService({ earningsCalendar: () => ({ earningsCalendar: [] }) });
      const result = await runToolContract(getEarnings, {
        mode: 'calendar',
        symbol,
        from: '2030-01-01',
        to: '2030-01-02',
      });
      expect(svc.getFinnhubService().earningsCalendar).toHaveBeenCalledWith(
        '2030-01-01',
        '2030-01-02',
        normalized,
        expect.anything(),
      );
      const notice = normalized
        ? 'No earnings releases for "BRK.B" between 2030-01-01 and 2030-01-02. Widen the date window or verify the ticker with finnhub_search_symbols.'
        : 'No earnings releases between 2030-01-01 and 2030-01-02. Widen the date window.';
      expect(result.structuredContent).toMatchObject({ notice, calendar: [] });
      expect(result.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: expect.stringContaining(notice) }),
        ]),
      );
    },
  );

  it('rejects whitespace-only history without making an unfiltered request', async () => {
    mockService({ earnings: () => [] });
    const result = await runToolContract(getEarnings, { mode: 'history', symbol: ' \t ' });
    expect(result.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'missing_symbol' } },
    });
    expect(svc.getFinnhubService().earnings).not.toHaveBeenCalled();
  });

  it('history mode: surfaces actual-vs-estimate surprise %, newest first', async () => {
    mockService({
      earnings: () => [
        {
          actual: 2.01,
          estimate: 1.9884,
          period: '2026-03-31',
          quarter: 2,
          surprise: 0.0216,
          surprisePercent: 1.0863,
          symbol: 'AAPL',
          year: 2026,
        },
        {
          actual: 2.84,
          estimate: 2.7257,
          period: '2025-12-31',
          quarter: 1,
          surprise: 0.1143,
          surprisePercent: 4.1934,
          symbol: 'AAPL',
          year: 2026,
        },
      ],
    });
    const ctx = createMockContext({ errors: getEarnings.errors });
    const input = getEarnings.input.parse({ mode: 'history', symbol: 'AAPL' });
    const result = await getEarnings.handler(input, ctx);

    expect(result.mode).toBe('history');
    expect(result.history?.[0]?.surprisePercent).toBe(1.0863);
    expect(result.history?.[0]?.actualEPS).toBe(2.01);
    expect(result.calendar).toBeUndefined();
  });

  it('history mode without a symbol throws missing_symbol', async () => {
    mockService({});
    const ctx = createMockContext({ errors: getEarnings.errors });
    const input = getEarnings.input.parse({ mode: 'history' });

    const err = await Promise.resolve(getEarnings.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(err.data.reason).toBe('missing_symbol');
  });

  it('history mode re-keys an upstream 403 to not_us_or_paid', async () => {
    mockService({ earnings: () => forbidden('HTTP 403') });
    const ctx = createMockContext({ errors: getEarnings.errors });
    const input = getEarnings.input.parse({ mode: 'history', symbol: 'SAP.DE' });

    const err = await Promise.resolve(getEarnings.handler(input, ctx)).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(err.data.reason).toBe('not_us_or_paid');
  });

  it('calendar mode: returns upcoming releases sorted by date, estimate nulls preserved', async () => {
    const earningsCalendar = vi.fn(() => ({
      earningsCalendar: [
        {
          symbol: 'MSFT',
          date: '2026-06-20',
          hour: 'amc',
          epsActual: null,
          epsEstimate: 3.1,
          revenueActual: null,
          revenueEstimate: 64000000000,
          quarter: 4,
          year: 2026,
        },
        {
          symbol: 'ACN',
          date: '2026-06-18',
          hour: 'bmo',
          epsActual: null,
          epsEstimate: null,
          revenueActual: null,
          revenueEstimate: null,
          quarter: 3,
          year: 2026,
        },
      ],
    }));
    mockService({ earningsCalendar });
    const ctx = createMockContext({ errors: getEarnings.errors });
    const input = getEarnings.input.parse({
      mode: 'calendar',
      from: '2026-06-13',
      to: '2026-06-27',
    });
    const result = await getEarnings.handler(input, ctx);

    expect(result.mode).toBe('calendar');
    // Sorted ascending by date: ACN (06-18) before MSFT (06-20).
    expect(result.calendar?.[0]?.symbol).toBe('ACN');
    // Distant/uncovered estimate stays null, not fabricated.
    expect(result.calendar?.[0]?.epsEstimate).toBeNull();
    expect(getEnrichment(ctx).totalCount).toBe(2);
    expect(earningsCalendar).toHaveBeenCalledWith('2026-06-13', '2026-06-27', undefined, ctx);
  });

  it('calendar mode passes a supplied symbol and formats the filtered result', async () => {
    const earningsCalendar = vi.fn(() => ({
      earningsCalendar: [
        {
          symbol: 'AAPL',
          date: '2026-07-30',
          hour: 'amc',
          epsActual: null,
          epsEstimate: 1.42,
          revenueActual: null,
          revenueEstimate: 92_000_000_000,
          quarter: 3,
          year: 2026,
        },
      ],
    }));
    mockService({ earningsCalendar });
    const ctx = createMockContext({ errors: getEarnings.errors });

    const result = await getEarnings.handler(
      getEarnings.input.parse({
        mode: 'calendar',
        symbol: 'AAPL',
        from: '2026-07-01',
        to: '2026-08-01',
      }),
      ctx,
    );

    expect(earningsCalendar).toHaveBeenCalledWith('2026-07-01', '2026-08-01', 'AAPL', ctx);
    expect(result.calendar).toHaveLength(1);
    expect(result.calendar?.[0]?.symbol).toBe('AAPL');
    const text = getEarnings.format!(result)
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('');
    expect(text).toContain('2026-07-30 **AAPL**');
  });

  it('calendar mode re-keys a symbol-filtered upstream 403 to not_us_or_paid', async () => {
    mockService({ earningsCalendar: () => forbidden('HTTP 403') });
    const ctx = createMockContext({ errors: getEarnings.errors });

    const err = await Promise.resolve(
      getEarnings.handler(
        getEarnings.input.parse({
          mode: 'calendar',
          symbol: 'SAP.DE',
          from: '2026-07-01',
          to: '2026-08-01',
        }),
        ctx,
      ),
    ).catch((error) => error);

    expect(err).toMatchObject({
      code: JsonRpcErrorCode.Forbidden,
      data: {
        reason: 'not_us_or_paid',
        symbol: 'SAP.DE',
        recovery: {
          hint: 'Free tier is US equities only; use a US symbol or a paid plan.',
        },
      },
    });
  });

  it('calendar mode defaults to a market-wide 14-day window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-13T12:00:00.000Z'));
    try {
      const earningsCalendar = vi.fn(() => ({ earningsCalendar: [] }));
      mockService({ earningsCalendar });
      const ctx = createMockContext({ errors: getEarnings.errors });

      const result = await getEarnings.handler(getEarnings.input.parse({ mode: 'calendar' }), ctx);

      expect(result).toEqual({
        mode: 'calendar',
        basis: 'adjusted (non-GAAP)',
        calendar: [],
      });
      expect(earningsCalendar).toHaveBeenCalledWith('2026-06-13', '2026-06-27', undefined, ctx);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats empty calendar date strings as omitted and ignores unused history dates', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-13T12:00:00Z'));
    try {
      mockService({ earnings: () => [], earningsCalendar: () => ({ earningsCalendar: [] }) });
      const calendar = await runToolContract(getEarnings, { mode: 'calendar', from: '', to: '' });
      expect(calendar.isError).not.toBe(true);
      expect(svc.getFinnhubService().earningsCalendar).toHaveBeenCalledWith(
        '2026-06-13',
        '2026-06-27',
        undefined,
        expect.anything(),
      );
      const history = await runToolContract(getEarnings, {
        mode: 'history',
        symbol: 'AAPL',
        from: 'next week',
        to: '2026-02-31',
      });
      expect(history.isError).not.toBe(true);
      expect(history.structuredContent).toMatchObject({
        symbol: 'AAPL',
        notice: expect.stringMatching(/from.*to.*calendar/i),
      });
      expect(JSON.stringify(history.structuredContent)).not.toContain('next week');
      expect(JSON.stringify(history.structuredContent)).not.toContain('2026-02-31');
      expect(svc.getFinnhubService().earnings).toHaveBeenCalledWith('AAPL', expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { from: '2026-02-29', to: '2026-03-01', reason: 'invalid_date', value: '2026-02-29' },
    { from: '02/28/2026', to: '2026-03-01', reason: 'invalid_date', value: '02/28/2026' },
    { from: '2026-07-01', to: '', reason: 'inverted_date_window', value: '2026-06-27' },
  ])('rejects invalid calendar bounds before fetching ($from to $to)', async (test) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-13T12:00:00Z'));
    try {
      mockService({ earningsCalendar: () => ({ earningsCalendar: [] }) });
      const result = await runToolContract(getEarnings, {
        mode: 'calendar',
        from: test.from,
        to: test.to,
      });
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: test.reason, recovery: { hint: expect.any(String) } },
        },
      });
      expect(result.content).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ text: expect.stringContaining(test.value) }),
        ]),
      );
      expect(svc.getFinnhubService().earningsCalendar).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('accepts a same-day leap-date window and leaves empty bounds absent', async () => {
    mockService({ earningsCalendar: () => ({ earningsCalendar: [] }) });
    const result = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2028-02-29',
      to: '2028-02-29',
    });
    expect(result.structuredContent).toMatchObject({ calendar: [], totalCount: 0 });
    expect(result.structuredContent).not.toHaveProperty('fetchedFrom');
    expect(svc.getFinnhubService().earningsCalendar).toHaveBeenCalledWith(
      '2028-02-29',
      '2028-02-29',
      undefined,
      expect.anything(),
    );
  });

  it('exposes page continuation, full fetched bounds, and calendar actuals on both surfaces', async () => {
    const raw = [
      {
        symbol: 'BRAVO',
        date: '2026-06-20',
        hour: 'dmh',
        quarter: 2,
        year: 2026,
        epsActual: 0,
        revenueActual: 50,
        epsEstimate: 1,
        revenueEstimate: 51,
      },
      {
        symbol: 'ALPHA',
        date: '2026-06-20',
        hour: '',
        quarter: 2,
        year: 2026,
        epsActual: null,
        revenueActual: null,
        epsEstimate: 1,
        revenueEstimate: 51,
      },
      {
        symbol: 'CHARLIE',
        date: '2026-06-22',
        hour: '',
        quarter: 2,
        year: 2026,
        epsActual: null,
        revenueActual: null,
        epsEstimate: 1,
        revenueEstimate: 51,
      },
    ];
    mockService({ earningsCalendar: () => ({ earningsCalendar: raw.reverse() }) });
    const input = { mode: 'calendar' as const, from: '2026-06-19', to: '2026-06-23', limit: 1 };
    const first = await runToolContract(getEarnings, input);
    expect(first.structuredContent).toMatchObject({
      calendar: [{ symbol: 'ALPHA', epsActual: null, revenueActual: null }],
      totalCount: 3,
      fetchedFrom: '2026-06-20',
      fetchedTo: '2026-06-22',
      nextOffset: 1,
      truncated: true,
    });
    const firstText = JSON.stringify(first.content);
    expect(firstText).toContain('2026-06-22');
    expect(firstText).toContain('offset');
    const second = await runToolContract(getEarnings, { ...input, offset: 1 });
    expect(second.structuredContent).toMatchObject({
      calendar: [{ symbol: 'BRAVO', epsActual: 0, revenueActual: 50, hour: 'dmh' }],
      nextOffset: 2,
    });
    expect(JSON.stringify(second.content)).toContain('EPS actual 0');
    expect(JSON.stringify(second.content)).toContain('revenue actual 50');
    const last = await runToolContract(getEarnings, { ...input, offset: 2 });
    expect(last.structuredContent).toMatchObject({
      calendar: [{ symbol: 'CHARLIE' }],
      totalCount: 3,
    });
    expect(last.structuredContent).not.toHaveProperty('nextOffset');
    const exhausted = await runToolContract(getEarnings, { ...input, offset: 4 });
    expect(exhausted.structuredContent).toMatchObject({ calendar: [], totalCount: 3 });
    expect(exhausted.structuredContent).not.toHaveProperty('nextOffset');
    expect(JSON.stringify(exhausted.content)).not.toContain('Widen');
  });

  it('reports the upstream cap alongside local continuation', async () => {
    const row = {
      symbol: 'EXAMPLE',
      date: '2026-06-20',
      hour: '',
      quarter: 2,
      year: 2026,
      epsActual: null,
      revenueActual: null,
      epsEstimate: null,
      revenueEstimate: null,
    };
    mockService({
      earningsCalendar: () => ({ earningsCalendar: Array.from({ length: 1500 }, () => row) }),
    });
    const result = await runToolContract(getEarnings, { mode: 'calendar', limit: 1 });
    expect(result.structuredContent).toMatchObject({
      totalCount: 1500,
      nextOffset: 1,
      notice: expect.stringMatching(/upstream.*offset/i),
    });
    expect(JSON.stringify(result.content)).toMatch(/upstream.*offset/i);
  });

  it('represents omitted calendar actuals as unavailable on both surfaces', async () => {
    mockService({
      earningsCalendar: () => ({
        earningsCalendar: [
          {
            symbol: 'EXAMPLE',
            date: '2026-06-20',
            hour: '',
            quarter: 2,
            year: 2026,
            epsEstimate: 1,
            revenueEstimate: 10,
          },
        ],
      }),
    });
    const result = await runToolContract(getEarnings, { mode: 'calendar' });
    expect(result.structuredContent).toMatchObject({
      calendar: [{ epsActual: null, revenueActual: null }],
    });
    expect(JSON.stringify(result.content)).toContain('EPS actual n/a, revenue actual n/a');
  });

  it('accepts a history limit above 100 and a calendar limit of 101', async () => {
    mockClampConfig(true);
    mockService({
      earnings: () => [
        {
          symbol: 'AAPL',
          period: '2026-03-31',
          year: 2026,
          quarter: 2,
          actual: 2,
          estimate: 1,
          surprise: 1,
          surprisePercent: 100,
        },
      ],
      earningsCalendar: () => ({ earningsCalendar: [] }),
    });
    const history = await runToolContract(getEarnings, {
      mode: 'history',
      symbol: 'AAPL',
      limit: 5000,
    });
    expect(history.structuredContent).toMatchObject({
      history: [{ period: '2026-03-31', symbol: 'AAPL' }],
      totalCount: 1,
    });
    expect(history.structuredContent).not.toHaveProperty('notice');
    expect(JSON.stringify(history.content)).toContain('2026-03-31');
    const calendar101 = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2030-01-01',
      to: '2030-01-02',
      limit: 101,
    });
    expect(calendar101.isError).not.toBe(true);
    expect(calendar101.structuredContent).toMatchObject({ calendar: [], totalCount: 0 });
    expect(svc.getFinnhubService().earningsCalendar).toHaveBeenCalledTimes(1);
  });

  it.each([-1, 1.5])('rejects invalid calendar offset %s', async (offset) => {
    mockService({ earningsCalendar: () => ({ earningsCalendar: [] }) });
    const result = await runToolContract(getEarnings, { mode: 'calendar', offset });
    expect(result.isError).toBe(true);
    expect(svc.getFinnhubService().earningsCalendar).not.toHaveBeenCalled();
  });

  it('calendar mode treats an empty symbol as an omitted market-wide filter', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-13T12:00:00Z'));
    const earningsCalendar = vi.fn(() => ({ earningsCalendar: [] }));
    mockService({ earningsCalendar });
    const ctx = createMockContext({ errors: getEarnings.errors });

    const result = await getEarnings.handler(
      getEarnings.input.parse({
        mode: 'calendar',
        symbol: '',
        from: '2026-06-13',
        to: '2026-06-27',
      }),
      ctx,
    );

    expect(result).toEqual({
      mode: 'calendar',
      basis: 'adjusted (non-GAAP)',
      calendar: [],
    });
    expect(earningsCalendar).toHaveBeenCalledWith('2026-06-13', '2026-06-27', undefined, ctx);
    expect(getEnrichment(ctx).notice).toBe(
      'No earnings releases between 2026-06-13 and 2026-06-27. Widen the date window.',
    );
  });

  it('calendar mode truncates only after sorting the full returned window', async () => {
    mockService({
      earningsCalendar: () => ({
        earningsCalendar: [
          {
            symbol: 'LATE',
            date: '2026-06-20',
            hour: 'amc',
            epsActual: null,
            epsEstimate: 1,
            revenueActual: null,
            revenueEstimate: 1,
            quarter: 2,
            year: 2026,
          },
          {
            symbol: 'EARLY',
            date: '2026-06-18',
            hour: 'bmo',
            epsActual: null,
            epsEstimate: 2,
            revenueActual: null,
            revenueEstimate: 2,
            quarter: 2,
            year: 2026,
          },
          {
            symbol: 'MIDDLE',
            date: '2026-06-19',
            hour: '',
            epsActual: null,
            epsEstimate: 3,
            revenueActual: null,
            revenueEstimate: 3,
            quarter: 2,
            year: 2026,
          },
        ],
      }),
    });
    const ctx = createMockContext({ errors: getEarnings.errors });

    const result = await getEarnings.handler(
      getEarnings.input.parse({
        mode: 'calendar',
        from: '2026-06-18',
        to: '2026-06-20',
        limit: 2,
      }),
      ctx,
    );

    expect(result.calendar?.map((entry) => entry.symbol)).toEqual(['EARLY', 'MIDDLE']);
    expect(getEnrichment(ctx)).toMatchObject({ totalCount: 3, truncated: true, shown: 2, cap: 2 });
  });

  it('calendar mode emits a notice when the window is empty', async () => {
    mockService({ earningsCalendar: () => ({ earningsCalendar: [] }) });
    const ctx = createMockContext({ errors: getEarnings.errors });
    const input = getEarnings.input.parse({
      mode: 'calendar',
      from: '2030-01-01',
      to: '2030-01-02',
    });
    const result = await getEarnings.handler(input, ctx);

    expect(result.calendar).toHaveLength(0);
    expect(getEnrichment(ctx).notice).toContain('2030-01-01');
  });

  it('calendar mode returns a successful symbol-filtered empty result with scoped guidance', async () => {
    const earningsCalendar = vi.fn(() => ({ earningsCalendar: [] }));
    mockService({ earningsCalendar });
    const ctx = createMockContext({ errors: getEarnings.errors });

    const result = await getEarnings.handler(
      getEarnings.input.parse({
        mode: 'calendar',
        symbol: 'AAPL',
        from: '2030-01-01',
        to: '2030-01-02',
      }),
      ctx,
    );

    expect(result).toEqual({
      mode: 'calendar',
      basis: 'adjusted (non-GAAP)',
      calendar: [],
    });
    expect(earningsCalendar).toHaveBeenCalledWith('2030-01-01', '2030-01-02', 'AAPL', ctx);
    expect(getEnrichment(ctx).notice).toContain('AAPL');
  });

  it('calendar mode applies truncation after the upstream symbol filter', async () => {
    mockService({
      earningsCalendar: () => ({
        earningsCalendar: Array.from({ length: 3 }, (_, index) => ({
          symbol: 'AAPL',
          date: `2026-07-${30 - index}`,
          hour: 'amc',
          epsActual: null,
          epsEstimate: 1 + index,
          revenueActual: null,
          revenueEstimate: 92_000_000_000 + index,
          quarter: 3,
          year: 2026,
        })),
      }),
    });
    const ctx = createMockContext({ errors: getEarnings.errors });

    const result = await getEarnings.handler(
      getEarnings.input.parse({
        mode: 'calendar',
        symbol: 'AAPL',
        from: '2026-07-01',
        to: '2026-08-01',
        limit: 2,
      }),
      ctx,
    );

    expect(result.calendar).toHaveLength(2);
    expect(result.calendar?.every((entry) => entry.symbol === 'AAPL')).toBe(true);
    expect(getEnrichment(ctx)).toMatchObject({ totalCount: 3, truncated: true, shown: 2, cap: 2 });
  });

  it('format() renders the surprise % for history mode', () => {
    const blocks = getEarnings.format!({
      mode: 'history',
      basis: 'not stated by Finnhub',
      history: [
        {
          symbol: 'AAPL',
          period: '2026-03-31',
          year: 2026,
          quarter: 2,
          actualEPS: 2.01,
          estimateEPS: 1.98,
          surprise: 0.03,
          surprisePercent: 1.09,
        },
      ],
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('');
    expect(text).toContain('2026-03-31');
    expect(text).toContain('1.09%');
  });

  it('format() renders every field of a calendar result', () => {
    const blocks = getEarnings.format!({
      mode: 'calendar',
      basis: 'adjusted (non-GAAP)',
      calendar: [
        {
          symbol: 'AAPL',
          date: '2026-07-30',
          hour: 'amc',
          epsActual: null,
          epsEstimate: 1.42,
          revenueActual: null,
          revenueEstimate: 92_000_000_000,
          year: 2026,
          quarter: 3,
        },
      ],
    });
    const text = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('');

    expect(text).toContain('2026-07-30 **AAPL**');
    expect(text).toContain('FY2026 Q3, amc');
    expect(text).toContain('EPS est 1.42, revenue est 92000000000');
  });

  it.each(['BRK.B', '603020.SS', 'AAPL;MSFT'])(
    'preserves non-comma ticker punctuation %s in both modes',
    async (symbol) => {
      mockService({
        earnings: () => [],
        earningsCalendar: () => ({ earningsCalendar: [] }),
      });
      await runToolContract(getEarnings, { mode: 'history', symbol });
      await runToolContract(getEarnings, {
        mode: 'calendar',
        symbol,
        from: '2030-01-01',
        to: '2030-01-02',
      });
      expect(svc.getFinnhubService().earnings).toHaveBeenCalledWith(symbol, expect.anything());
      expect(svc.getFinnhubService().earningsCalendar).toHaveBeenCalledWith(
        '2030-01-01',
        '2030-01-02',
        symbol,
        expect.anything(),
      );
    },
  );

  it('does not re-key an upstream 403 on unfiltered market-wide calendar calls', async () => {
    mockService({ earningsCalendar: () => forbidden('HTTP 403') });
    const ctx = createMockContext({ errors: getEarnings.errors });
    const err = await Promise.resolve(
      getEarnings.handler(
        getEarnings.input.parse({ mode: 'calendar', from: '2030-01-01', to: '2030-01-02' }),
        ctx,
      ),
    ).catch((e) => e);
    expect(err.code).toBe(JsonRpcErrorCode.Forbidden);
    expect(err.data?.reason).not.toBe('not_us_or_paid');
  });

  it.each([0, -1, 1.5])('rejects invalid limit %s before fetching', async (limit) => {
    mockService({
      earnings: () => [],
      earningsCalendar: () => ({ earningsCalendar: [] }),
    });
    const res = await runToolContract(getEarnings, { mode: 'history', symbol: 'AAPL', limit });
    expect(res.isError).toBe(true);
    expect(svc.getFinnhubService().earnings).not.toHaveBeenCalled();
  });

  it('exposes nullable history[].symbol, renders it unconditionally, and emits deduplicated substitution notices across all fetched rows', async () => {
    mockService({
      earnings: () => [
        {
          symbol: '  BRK.B  ',
          period: '2026-09-30',
          year: 2026,
          quarter: 3,
          actual: 5,
          estimate: 4,
          surprise: 1,
          surprisePercent: 25,
        },
        {
          symbol: '  BRK.A  ',
          period: '2026-06-30',
          year: 2026,
          quarter: 2,
          actual: 9038.3,
          estimate: 7594.5732,
          surprise: 1443.7268,
          surprisePercent: 19.01,
        },
        {
          symbol: 'brk.a',
          period: '2026-03-31',
          year: 2026,
          quarter: 1,
          actual: 7889.445,
          estimate: 8078.5176,
          surprise: -189.0726,
          surprisePercent: -2.3404,
        },
        {
          symbol: '   ',
          period: '2025-12-31',
          year: 2025,
          quarter: 4,
          actual: null,
          estimate: null,
          surprise: null,
          surprisePercent: null,
        },
        {
          symbol: 123 as unknown as string,
          period: '2025-09-30',
          year: 2025,
          quarter: 3,
          actual: null,
          estimate: null,
          surprise: null,
          surprisePercent: null,
        },
        {
          period: '2025-06-30',
          year: 2025,
          quarter: 2,
          actual: null,
          estimate: null,
          surprise: null,
          surprisePercent: null,
        },
      ],
    });
    expect(getEarnings.output.shape).not.toHaveProperty('symbol');
    const page1 = await runToolContract(getEarnings, {
      mode: 'history',
      symbol: 'BRK.B',
      limit: 1,
    });
    expect(page1.structuredContent).toMatchObject({
      history: [{ symbol: 'BRK.B', period: '2026-09-30' }],
      totalCount: 6,
      nextOffset: 1,
      truncated: true,
    });
    const notice = String((page1.structuredContent as { notice?: string }).notice ?? '');
    expect(notice).toContain('Requested BRK.B, but Finnhub returned data for BRK.A');
    expect(notice.match(/BRK\.A/gi)).toHaveLength(1);
    expect(notice).toContain('offset 1');
    const text1 = wireText(page1);
    expect(text1).toContain('BRK.B');
    expect(text1).toContain('Requested BRK.B');
    expect(text1).toContain('offset 1');

    const all = await runToolContract(getEarnings, {
      mode: 'history',
      symbol: 'BRK.B',
      limit: 10,
    });
    expect(
      (all.structuredContent as { history: Array<{ symbol: string | null }> }).history.map(
        (r) => r.symbol,
      ),
    ).toEqual(['BRK.B', 'BRK.A', 'brk.a', null, null, null]);
    expect(wireText(all)).not.toContain('null');

    mockService({
      earnings: () => [
        {
          symbol: 'nvda',
          period: '2026-12-31',
          year: 2027,
          quarter: 3,
          actual: 2.68,
          estimate: 2.5252,
          surprise: 0.1548,
          surprisePercent: 6.1302,
        },
      ],
    });
    const matched = await runToolContract(getEarnings, { mode: 'history', symbol: 'NVDA' });
    expect(matched.structuredContent).not.toHaveProperty('notice');
    expect(wireText(matched)).toContain('nvda');
  });

  it('emits calendar substitution notice only when symbol-filtered, checking rows past the page', async () => {
    mockService({
      earningsCalendar: () => ({
        earningsCalendar: [
          {
            symbol: 'BRK.A',
            date: '2027-02-27',
            hour: '',
            quarter: 4,
            year: 2026,
            epsActual: null,
            epsEstimate: 8426.7246,
            revenueActual: null,
            revenueEstimate: 103011106829,
          },
          {
            symbol: 'BRK.B',
            date: '2027-02-26',
            hour: '',
            quarter: 4,
            year: 2026,
            epsActual: null,
            epsEstimate: 5,
            revenueActual: null,
            revenueEstimate: 103011106829,
          },
        ],
      }),
    });
    const filtered = await runToolContract(getEarnings, {
      mode: 'calendar',
      symbol: 'BRK.B',
      from: '2027-01-01',
      to: '2027-03-31',
      limit: 1,
    });
    expect(filtered.structuredContent).toMatchObject({
      calendar: [{ symbol: 'BRK.B' }],
      nextOffset: 1,
      notice: expect.stringMatching(/BRK\.B.*BRK\.A.*offset 1/),
    });
    const unfiltered = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2027-01-01',
      to: '2027-03-31',
      limit: 10,
    });
    expect(unfiltered.structuredContent).not.toHaveProperty('notice');
  });

  it('labels history[].period as Finnhub reported period without changing the raw value', async () => {
    const periodDesc =
      getEarnings.output.shape.history.unwrap().element.shape.period.description ?? '';
    expect(periodDesc).toMatch(/Finnhub/i);
    expect(periodDesc).toMatch(/reported period/i);
    expect(periodDesc).toMatch(/not necessarily.*fiscal period end/i);
    expect(periodDesc).toContain('year');
    expect(periodDesc).toContain('quarter');

    mockService({
      earnings: () => [
        {
          symbol: 'NVDA',
          period: '2026-12-31',
          year: 2027,
          quarter: 3,
          actual: 2.68,
          estimate: 2.5252,
          surprise: 0.1548,
          surprisePercent: 6.1302,
        },
      ],
    });
    const res = await runToolContract(getEarnings, { mode: 'history', symbol: 'NVDA' });
    expect(res.structuredContent).toMatchObject({
      history: [{ period: '2026-12-31', year: 2027, quarter: 3 }],
    });
    expect(wireText(res)).toContain('Finnhub period 2026-12-31');
    expect(svc.getFinnhubService().earnings).toHaveBeenCalledTimes(1);
  });

  it('warns on calendar windows before the 1-month free-tier boundary and respects month-end clamping', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));

    mockService({ earningsCalendar: () => ({ earningsCalendar: [] }) });
    const dalEmpty = await runToolContract(getEarnings, {
      mode: 'calendar',
      symbol: 'DAL',
      from: '2026-01-01',
      to: '2026-12-15',
    });
    const dalNotice = String((dalEmpty.structuredContent as { notice?: string }).notice ?? '');
    expect(dalNotice).not.toMatch(/widen/i);
    expect(dalNotice).toContain('1 month');
    expect(dalNotice).toContain('history');
    expect(dalNotice).toMatch(/announcement dates/i);
    expect(dalNotice).toContain('finnhub_search_symbols');

    mockService({
      earningsCalendar: () => ({
        earningsCalendar: [
          {
            symbol: 'NVDA',
            date: '2026-11-17',
            hour: 'amc',
            quarter: 3,
            year: 2027,
            epsActual: 2.68,
            epsEstimate: 2.5252,
            revenueActual: 115844000000,
            revenueEstimate: 111294878734,
          },
        ],
      }),
    });
    const nvdaPop = await runToolContract(getEarnings, {
      mode: 'calendar',
      symbol: 'NVDA',
      from: '2026-08-01',
      to: '2026-11-30',
    });
    expect((nvdaPop.structuredContent as { notice?: string }).notice).toContain('1 month');

    mockService({
      earningsCalendar: () => ({
        earningsCalendar: [
          {
            symbol: 'OLD',
            date: '2026-11-15',
            hour: 'bmo',
            quarter: 3,
            year: 2026,
            epsActual: 1,
            epsEstimate: 1,
            revenueActual: 10,
            revenueEstimate: 10,
          },
        ],
      }),
    });
    const paidRow = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2026-10-15',
      to: '2026-11-20',
    });
    expect(paidRow.structuredContent).not.toHaveProperty('notice');

    mockService({ earningsCalendar: () => ({ earningsCalendar: [] }) });
    const atBoundary = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2026-11-16',
      to: '2026-11-20',
    });
    const atNotice = String((atBoundary.structuredContent as { notice?: string }).notice ?? '');
    expect(atNotice).toContain('Widen');
    expect(atNotice).not.toContain('1 month');

    vi.setSystemTime(new Date('2026-03-31T00:00:00Z'));
    const marBefore = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2026-02-27',
      to: '2026-03-01',
    });
    expect((marBefore.structuredContent as { notice?: string }).notice).toContain('1 month');
    const marAt = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2026-02-28',
      to: '2026-03-01',
    });
    expect((marAt.structuredContent as { notice?: string }).notice).toContain('Widen');

    vi.setSystemTime(new Date('2024-03-31T00:00:00Z'));
    const leapBefore = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2024-02-28',
      to: '2024-03-01',
    });
    expect((leapBefore.structuredContent as { notice?: string }).notice).toContain('1 month');
    const leapAt = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2024-02-29',
      to: '2024-03-01',
    });
    expect((leapAt.structuredContent as { notice?: string }).notice).toContain('Widen');

    const row = {
      symbol: 'X',
      date: '2024-02-29',
      hour: '',
      quarter: 1,
      year: 2024,
      epsActual: null,
      epsEstimate: null,
      revenueActual: null,
      revenueEstimate: null,
    };
    mockService({
      earningsCalendar: () => ({ earningsCalendar: Array.from({ length: 1500 }, () => row) }),
    });
    const combined = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2024-02-01',
      to: '2024-03-01',
      limit: 1,
    });
    const combinedNotice = String((combined.structuredContent as { notice?: string }).notice ?? '');
    expect(combinedNotice).toContain('1 month');
    expect(combinedNotice).toMatch(/upstream/i);
    expect(combinedNotice).toContain('offset 1');
    expect(wireText(combined)).toContain('1 month');
    expect(wireText(combined)).toContain('offset 1');

    expect(getEarnings.input.shape.mode.description).toMatch(/4 quarters/);
    expect(getEarnings.output.shape.history.description).toMatch(/4 quarters/);
    expect(getEarnings.input.shape.limit.description).toMatch(/4 quarters/);
  });

  it('renders full unrounded surprisePercent digits including sub-0.01%, 0, -0, and null', () => {
    const blocks = getEarnings.format!({
      mode: 'history',
      basis: 'not stated by Finnhub',
      history: [
        {
          symbol: 'A',
          period: '2026-12-31',
          year: 2026,
          quarter: 4,
          actualEPS: 1,
          estimateEPS: 1,
          surprise: 0.0025,
          surprisePercent: 6.1302,
        },
        {
          symbol: 'A',
          period: '2026-09-30',
          year: 2026,
          quarter: 3,
          actualEPS: 1,
          estimateEPS: 1,
          surprise: -0.005,
          surprisePercent: -3.0659,
        },
        {
          symbol: 'A',
          period: '2026-06-30',
          year: 2026,
          quarter: 2,
          actualEPS: 1,
          estimateEPS: 1,
          surprise: 0.0025,
          surprisePercent: 0.0025,
        },
        {
          symbol: 'A',
          period: '2026-03-31',
          year: 2026,
          quarter: 1,
          actualEPS: 1,
          estimateEPS: 1,
          surprise: -0.005,
          surprisePercent: -0.005,
        },
        {
          symbol: 'A',
          period: '2025-12-31',
          year: 2025,
          quarter: 4,
          actualEPS: 1,
          estimateEPS: 1,
          surprise: 0,
          surprisePercent: 0,
        },
        {
          symbol: 'A',
          period: '2025-09-30',
          year: 2025,
          quarter: 3,
          actualEPS: 1,
          estimateEPS: 1,
          surprise: -0,
          surprisePercent: -0,
        },
        {
          symbol: 'A',
          period: '2025-06-30',
          year: 2025,
          quarter: 2,
          actualEPS: null,
          estimateEPS: null,
          surprise: null,
          surprisePercent: null,
        },
      ],
    });
    const text = blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
    expect(text).toContain('+6.1302%');
    expect(text).toContain('-3.0659%');
    expect(text).toContain('+0.0025%');
    expect(text).toContain('-0.005%');
    expect(text.match(/surprise 0%/g)).toHaveLength(2);
    expect(text).not.toContain('-0%');
    expect(text).toContain('surprise n/a (n/a abs)');
  });

  it('escapes raw strings in format() and escapes notices only at render time', async () => {
    const blocks = getEarnings.format!({
      mode: 'calendar',
      basis: 'adjusted (non-GAAP)',
      history: [
        {
          symbol: 'Company <TEST> *Holdings*',
          period: '2026 <P> *Q*',
          year: 2026,
          quarter: 1,
          actualEPS: 1,
          estimateEPS: 1,
          surprise: 0,
          surprisePercent: 0,
        },
        {
          symbol: 'AT&T',
          period: 'BRK.B',
          year: 2025,
          quarter: 4,
          actualEPS: null,
          estimateEPS: null,
          surprise: null,
          surprisePercent: null,
        },
      ],
      calendar: [
        {
          symbol: 'Company <TEST> *Holdings*',
          date: '2026 <D> *E*',
          hour: 'amc <H> *X*',
          epsActual: null,
          epsEstimate: null,
          revenueActual: null,
          revenueEstimate: null,
          year: 2026,
          quarter: 1,
        },
        {
          symbol: '603020.SS',
          date: '2026-01-01',
          hour: '',
          epsActual: null,
          epsEstimate: null,
          revenueActual: null,
          revenueEstimate: null,
          year: 2026,
          quarter: 1,
        },
      ],
    });
    const md = collectMarkdown(blocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n'));
    expect(md.nodeTypes).not.toContain('html_inline');
    expect(md.nodeTypes).not.toContain('emph');
    expect(md.text).toContain('Company <TEST> *Holdings*');
    expect(md.text).toContain('2026 <P> *Q*');
    expect(md.text).toContain('2026 <D> *E*');
    expect(md.text).toContain('amc <H> *X*');
    expect(md.text).toContain('AT&T');
    expect(md.text).toContain('BRK.B');
    expect(md.text).toContain('603020.SS');

    mockService({ earnings: () => [] });
    const empty = await runToolContract(getEarnings, {
      mode: 'history',
      symbol: '*evil* [a](b) <tag>',
    });
    const rawNotice = String((empty.structuredContent as { notice?: string }).notice ?? '');
    expect(rawNotice).toContain('"*EVIL* [A](B) <TAG>"');
    expect(rawNotice).not.toContain('\\*');
    const trailer = empty.content[1]?.type === 'text' ? empty.content[1].text : '';
    const parsedTrailer = collectMarkdown(trailer);
    expect(parsedTrailer.nodeTypes).not.toContain('emph');
    expect(parsedTrailer.nodeTypes).not.toContain('link');
    expect(parsedTrailer.nodeTypes).not.toContain('html_inline');
    expect(parsedTrailer.text).toContain(rawNotice);
  });

  it.each(['AAPL,MSFT', 'AAPL, MSFT', 'AAPL,', ',AAPL'])(
    'rejects comma-separated symbol %j with multiple_symbols before fetching in both modes',
    async (symbol) => {
      mockService({
        earnings: () => [],
        earningsCalendar: () => ({ earningsCalendar: [] }),
      });
      for (const mode of ['history', 'calendar'] as const) {
        const res = await runToolContract(getEarnings, { mode, symbol });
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
      }
      expect(svc.getFinnhubService().earnings).not.toHaveBeenCalled();
      expect(svc.getFinnhubService().earningsCalendar).not.toHaveBeenCalled();
    },
  );

  it('scopes enrichment filter echo without undefined keys and handles blank vs nonblank ignored filters', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-16T10:00:00Z'));
    expect(getEarnings.enrichment).not.toHaveProperty('category');

    mockService({ earnings: () => [], earningsCalendar: () => ({ earningsCalendar: [] }) });
    const histBlank = await runToolContract(getEarnings, {
      mode: 'history',
      symbol: ' aapl ',
      from: '   ',
      to: '',
    });
    expect(histBlank.structuredContent).toMatchObject({ symbol: 'AAPL' });
    expect(histBlank.structuredContent).not.toHaveProperty('from');
    expect(histBlank.structuredContent).not.toHaveProperty('to');
    expect(histBlank.structuredContent).not.toHaveProperty('category');
    expect((histBlank.structuredContent as { notice?: string }).notice).not.toMatch(/Ignored/);
    expect(wireText(histBlank)).not.toContain('undefined');

    const histIgnored = await runToolContract(getEarnings, {
      mode: 'history',
      symbol: 'AAPL',
      from: 'SECRET-FROM',
    });
    const ignNotice = String((histIgnored.structuredContent as { notice?: string }).notice ?? '');
    expect(ignNotice).toContain(
      'Ignored from in history mode (this filter applies only to calendar mode).',
    );
    expect(ignNotice).not.toContain('SECRET-FROM');
    expect(ignNotice).not.toContain('from, to');

    const calUnfiltered = await runToolContract(getEarnings, { mode: 'calendar' });
    expect(calUnfiltered.structuredContent).toMatchObject({
      from: '2026-12-16',
      to: '2026-12-30',
    });
    expect(calUnfiltered.structuredContent).not.toHaveProperty('symbol');
    expect(wireText(calUnfiltered)).not.toContain('undefined');

    const calFiltered = await runToolContract(getEarnings, {
      mode: 'calendar',
      symbol: ' msft ',
      from: '',
      to: '',
    });
    expect(calFiltered.structuredContent).toMatchObject({
      symbol: 'MSFT',
      from: '2026-12-16',
      to: '2026-12-30',
    });

    const calBadSpace = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '   ',
      to: '2026-12-30',
    });
    expect(calBadSpace.structuredContent).toMatchObject({
      error: { code: JsonRpcErrorCode.ValidationError, data: { reason: 'invalid_date' } },
    });
  });

  it('pages history deterministically across reshuffled ties and handles exhausted offsets', async () => {
    const rows = [
      {
        symbol: 'a',
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actual: 2,
        estimate: 1,
        surprise: 1,
        surprisePercent: 100,
      },
      {
        symbol: 'B',
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actual: 2,
        estimate: 1,
        surprise: 1,
        surprisePercent: 100,
      },
      {
        symbol: 'B',
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actual: 1,
        estimate: 1,
        surprise: 0,
        surprisePercent: 0,
      },
      {
        symbol: 'B',
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actual: 1,
        estimate: 1,
        surprise: 0,
        surprisePercent: null,
      },
      {
        symbol: 'B',
        period: '2026-10-01',
        year: 2026,
        quarter: 3,
        actual: 1,
        estimate: 1,
        surprise: 0,
        surprisePercent: 0,
      },
      {
        symbol: null,
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actual: 1,
        estimate: 1,
        surprise: 0,
        surprisePercent: 0,
      },
      {
        symbol: 'A',
        period: '2026-06-30',
        year: 2026,
        quarter: 2,
        actual: 1,
        estimate: 1,
        surprise: 0,
        surprisePercent: 0,
      },
    ];
    let call = 0;
    mockService({
      earnings: () => {
        const copy = [...rows];
        return call++ % 2 === 0 ? copy : copy.reverse();
      },
    });
    const collected: unknown[] = [];
    let offset: number | undefined = 0;
    while (offset !== undefined) {
      const page = await runToolContract(getEarnings, {
        mode: 'history',
        symbol: 'B',
        limit: 1,
        offset,
      });
      const sc = page.structuredContent as { history: unknown[]; nextOffset?: number };
      collected.push(...sc.history);
      offset = sc.nextOffset;
    }
    expect(collected).toEqual([
      {
        symbol: 'B',
        period: '2026-10-01',
        year: 2026,
        quarter: 3,
        actualEPS: 1,
        estimateEPS: 1,
        surprise: 0,
        surprisePercent: 0,
      },
      {
        symbol: 'B',
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actualEPS: 1,
        estimateEPS: 1,
        surprise: 0,
        surprisePercent: 0,
      },
      {
        symbol: 'B',
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actualEPS: 1,
        estimateEPS: 1,
        surprise: 0,
        surprisePercent: null,
      },
      {
        symbol: 'B',
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actualEPS: 2,
        estimateEPS: 1,
        surprise: 1,
        surprisePercent: 100,
      },
      {
        symbol: 'a',
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actualEPS: 2,
        estimateEPS: 1,
        surprise: 1,
        surprisePercent: 100,
      },
      {
        symbol: null,
        period: '2026-09-30',
        year: 2026,
        quarter: 3,
        actualEPS: 1,
        estimateEPS: 1,
        surprise: 0,
        surprisePercent: 0,
      },
      {
        symbol: 'A',
        period: '2026-06-30',
        year: 2026,
        quarter: 2,
        actualEPS: 1,
        estimateEPS: 1,
        surprise: 0,
        surprisePercent: 0,
      },
    ]);
    expect(svc.getFinnhubService().earnings).toHaveBeenCalledTimes(7);

    const exhausted = await runToolContract(getEarnings, {
      mode: 'history',
      symbol: 'B',
      from: '2020-01-01',
      offset: 7,
      limit: 5,
    });
    expect(exhausted.structuredContent).toMatchObject({ history: [], totalCount: 7 });
    expect(exhausted.structuredContent).not.toHaveProperty('nextOffset');
    expect(exhausted.structuredContent).not.toHaveProperty('truncated');
    const exNotice = String((exhausted.structuredContent as { notice?: string }).notice ?? '');
    expect(exNotice).toContain('Ignored from');
    expect(exNotice).toContain('traversed');
    expect(exNotice).not.toMatch(/widen|next offset/i);
  });

  it('sorts calendar rows by code-unit order and numeric tie-breakers', async () => {
    mockService({
      earningsCalendar: () => ({
        earningsCalendar: [
          {
            symbol: 'a',
            date: '2030-01-01',
            hour: 'amc',
            quarter: 1,
            year: 2030,
            epsActual: null,
            epsEstimate: null,
            revenueActual: null,
            revenueEstimate: null,
          },
          {
            symbol: 'B',
            date: '2030-01-01',
            hour: 'amc',
            quarter: 1,
            year: 2030,
            epsActual: 2,
            epsEstimate: null,
            revenueActual: null,
            revenueEstimate: null,
          },
          {
            symbol: 'B',
            date: '2030-01-01',
            hour: 'amc',
            quarter: 1,
            year: 2030,
            epsActual: 1,
            epsEstimate: null,
            revenueActual: null,
            revenueEstimate: null,
          },
        ],
      }),
    });
    const res = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2030-01-01',
      to: '2030-01-01',
    });
    expect(
      (
        res.structuredContent as { calendar: Array<{ symbol: string; epsActual: number | null }> }
      ).calendar.map((r) => [r.symbol, r.epsActual]),
    ).toEqual([
      ['B', 1],
      ['B', 2],
      ['a', null],
    ]);
  });

  it('clamps calendar limit above 1500 for short and full windows, and rejects with limit_exceeded when disabled', async () => {
    const makeRow = (i: number) => ({
      symbol: `S${String(i).padStart(4, '0')}`,
      date: '2030-01-01',
      hour: '',
      quarter: 1,
      year: 2030,
      epsActual: null,
      epsEstimate: null,
      revenueActual: null,
      revenueEstimate: null,
    });

    mockClampConfig(true);
    mockService({ earningsCalendar: () => ({ earningsCalendar: [makeRow(0), makeRow(1)] }) });
    const shortRes = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2030-01-01',
      to: '2030-01-01',
      limit: 2000,
    });
    expect(shortRes.structuredContent).toMatchObject({
      totalCount: 2,
      notice: expect.stringContaining('Requested limit 2000 exceeded the 1500-row cap'),
    });
    expect((shortRes.structuredContent as { notice?: string }).notice).toContain(
      'no further rows remain',
    );
    expect(shortRes.structuredContent).not.toHaveProperty('truncated');
    expect(shortRes.structuredContent).not.toHaveProperty('cap');
    expect(shortRes.structuredContent).not.toHaveProperty('nextOffset');

    mockService({
      earningsCalendar: () => ({
        earningsCalendar: Array.from({ length: 1502 }, (_, i) => makeRow(i)),
      }),
    });
    const overRes = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2030-01-01',
      to: '2030-01-01',
      limit: 2000,
    });
    expect(overRes.structuredContent).toMatchObject({
      totalCount: 1502,
      shown: 1500,
      cap: 1500,
      truncated: true,
      nextOffset: 1500,
    });
    const overNotice = String((overRes.structuredContent as { notice?: string }).notice ?? '');
    expect(overNotice).toContain('Requested limit 2000 exceeded the 1500-row cap');
    expect(overNotice).toContain('2 remaining past offset 1500');
    expect(overNotice).toMatch(/upstream/i);
    expect(wireText(overRes)).toContain('Requested limit 2000');

    vi.restoreAllMocks();
    mockClampConfig(false);
    mockService({
      earnings: () => [],
      earningsCalendar: () => ({ earningsCalendar: [] }),
    });
    const atCap = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2030-01-01',
      to: '2030-01-01',
      limit: 1500,
    });
    expect(atCap.isError).not.toBe(true);
    expect(svc.getFinnhubService().earningsCalendar).toHaveBeenCalledTimes(1);

    const rejected = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2030-01-01',
      to: '2030-01-01',
      limit: 1501,
    });
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'limit_exceeded' },
      },
    });
    expect(svc.getFinnhubService().earningsCalendar).toHaveBeenCalledTimes(1);

    const histUncapped = await runToolContract(getEarnings, {
      mode: 'history',
      symbol: 'AAPL',
      limit: 5000,
    });
    expect(histUncapped.isError).not.toBe(true);

    const limitDesc = getEarnings.input.shape.limit.description ?? '';
    expect(limitDesc.match(/\b50\b/g)).toHaveLength(1);
    expect(limitDesc.match(/\b1500\b/g)).toHaveLength(1);
  });

  it('includes accounting basis on both surfaces and in schema descriptions', async () => {
    mockService({ earnings: () => [], earningsCalendar: () => ({ earningsCalendar: [] }) });
    const hist = await runToolContract(getEarnings, { mode: 'history', symbol: 'AAPL' });
    expect(hist.structuredContent).toMatchObject({ basis: 'not stated by Finnhub' });
    expect(wireText(hist)).toContain('**Earnings (history)** — basis: not stated by Finnhub');

    const cal = await runToolContract(getEarnings, {
      mode: 'calendar',
      from: '2030-01-01',
      to: '2030-01-01',
    });
    expect(cal.structuredContent).toMatchObject({ basis: 'adjusted (non-GAAP)' });
    expect(wireText(cal)).toContain('**Earnings (calendar)** — basis: adjusted (non-GAAP)');
    expect(wireText(cal)).toContain('**Earnings calendar** (by date; adjusted, non-GAAP):');

    const calShape = getEarnings.output.shape.calendar.unwrap().element.shape;
    for (const key of ['epsActual', 'epsEstimate', 'revenueEstimate', 'revenueActual'] as const) {
      expect(calShape[key].description).toMatch(/adjusted, non-GAAP/i);
    }
    const histShape = getEarnings.output.shape.history.unwrap().element.shape;
    for (const key of ['actualEPS', 'estimateEPS', 'surprise', 'surprisePercent'] as const) {
      expect(histShape[key].description).toMatch(/basis not stated by Finnhub/i);
    }
  });
});
