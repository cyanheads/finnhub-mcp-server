/**
 * @fileoverview Tests for finnhub_get_insider_activity.
 * @module tests/mcp-server/tools/definitions/get-insider-activity.tool.test
 */

import type { AppConfig } from '@cyanheads/mcp-ts-core/config';
import { forbidden, JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import type { StorageService } from '@cyanheads/mcp-ts-core/storage';
import {
  createFetchMock,
  createMockContext,
  runToolContract,
} from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as serverConfig from '@/config/server-config.js';
import { getInsiderActivity } from '@/mcp-server/tools/definitions/get-insider-activity.tool.js';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import * as svc from '@/services/finnhub/finnhub-service.js';
import type { FinnhubInsiderTransaction } from '@/services/finnhub/types.js';
import dalSentiment2026 from '../../../fixtures/insider-sentiment-dal-2026.json' with {
  type: 'json',
};
import aaplExcerpt from '../../../fixtures/insider-transactions-aapl-excerpt.json' with {
  type: 'json',
};
import dalW4 from '../../../fixtures/insider-transactions-dal-w4.json' with { type: 'json' };

interface ServiceMocks {
  insiderSentiment?: (...args: unknown[]) => unknown;
  insiderTransactions?: (...args: unknown[]) => unknown;
}

const FINNHUB_ORIGIN = 'https://finnhub.io';

function setConfig(clampLimits = true): void {
  vi.spyOn(serverConfig, 'getServerConfig').mockReturnValue({
    apiKey: 'test-key',
    baseUrl: `${FINNHUB_ORIGIN}/api/v1`,
    clampLimits,
  });
}

function mockService(mocks: ServiceMocks): {
  insiderSentiment: ReturnType<typeof vi.fn>;
  insiderTransactions: ReturnType<typeof vi.fn>;
} {
  const wrap = (fn?: (...args: unknown[]) => unknown) =>
    vi.fn().mockImplementation(async (...args: unknown[]) => {
      const value = fn?.(...args);
      if (value instanceof Error) throw value;
      return value;
    });
  const insiderTransactions = wrap(mocks.insiderTransactions);
  const insiderSentiment = wrap(mocks.insiderSentiment);
  vi.spyOn(svc, 'getFinnhubService').mockReturnValue({
    insiderTransactions,
    insiderSentiment,
  } as unknown as svc.FinnhubService);
  return { insiderTransactions, insiderSentiment };
}

function contentText(result: { content: ReadonlyArray<{ type: string; text?: string }> }): string {
  return result.content
    .map((block) => (block.type === 'text' ? (block.text ?? '') : ''))
    .join('\n');
}

function parseCommonMark(markdown: string): { nodeTypes: string[]; plainText: string } {
  const walker = new Parser().parse(markdown).walker();
  const nodeTypes: string[] = [];
  let plainText = '';
  let step = walker.next();
  while (step) {
    const { node, entering } = step;
    if (entering) {
      nodeTypes.push(node.type);
      if (node.type === 'text' || node.type === 'code') {
        plainText += node.literal ?? '';
      } else if (node.type === 'softbreak' || node.type === 'linebreak') {
        plainText += '\n';
      }
    }
    step = walker.next();
  }
  return { nodeTypes, plainText };
}

describe('getInsiderActivity', () => {
  beforeEach(() => setConfig(true));
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('registers with read-only open-world annotations and no colliding enrichment symbol', () => {
    expect(allToolDefinitions).toContain(getInsiderActivity);
    expect(getInsiderActivity.name).toBe('finnhub_get_insider_activity');
    expect(getInsiderActivity.annotations).toEqual({ readOnlyHint: true, openWorldHint: true });
    expect(getInsiderActivity.enrichment).not.toHaveProperty('symbol');
  });

  it('maps, sorts, and renders the live DAL w4 fixture including post-window filing dates', async () => {
    const { insiderTransactions } = mockService({ insiderTransactions: () => dalW4 });
    const result = await runToolContract(getInsiderActivity, {
      symbol: ' dal ',
      mode: 'transactions',
      from: '2026-10-10',
      to: '2026-11-08',
    });

    expect(insiderTransactions).toHaveBeenCalledTimes(1);
    expect(insiderTransactions).toHaveBeenCalledWith(
      'DAL',
      '2026-10-10',
      '2026-11-08',
      expect.anything(),
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      mode: 'transactions',
      symbol: 'DAL',
      totalCount: 6,
      fetchedFrom: '2026-10-29',
      fetchedTo: '2026-11-06',
      from: '2026-10-10',
      to: '2026-11-08',
    });
    expect(result.structuredContent).not.toHaveProperty('sentiment');
    expect(result.structuredContent).not.toHaveProperty('monthsWithoutData');
    expect(result.structuredContent).not.toHaveProperty('truncated');
    expect(result.structuredContent).not.toHaveProperty('nextOffset');
    expect(result.structuredContent).not.toHaveProperty('notice');

    const rows = (result.structuredContent as { transactions: Array<Record<string, unknown>> })
      .transactions;
    expect(rows).toHaveLength(6);
    expect(
      rows
        .slice(0, 4)
        .every(
          (row) =>
            row.transactionDate === '2026-11-06' &&
            row.filingDate === '2026-11-09' &&
            row.filingId === '0001683168-26-008443',
        ),
    ).toBe(true);
    expect(
      rows.map((row) => [row.transactionDate, row.transactionCode, row.change, row.price]),
    ).toEqual([
      ['2026-11-06', 'M', -13000, 0],
      ['2026-11-06', 'M', 13000, 39.78],
      ['2026-11-06', 'S', -15000, 85.82],
      ['2026-11-06', 'S', -13000, 86.064],
      ['2026-11-04', 'S', -44950, 89.287],
      ['2026-10-29', 'S', -50000, 82],
    ]);
    expect(rows[0]).toEqual({
      symbol: 'DAL',
      name: 'BELLEMARE ALAIN',
      transactionDate: '2026-11-06',
      filingDate: '2026-11-09',
      transactionCode: 'M',
      change: -13000,
      sharesHeld: 20060,
      isDerivative: true,
      price: 0,
      currency: null,
      source: 'sec',
      filingId: '0001683168-26-008443',
    });

    const text = contentText(result);
    expect(text).toContain('price 0 | currency n/a');
    expect(text).toContain('shares held 20060');
    expect(text).toContain('derivative true');
    expect(text).toContain('price 86.064');
    expect(text).toContain('filing 0001683168-26-008443');
  });

  it('preserves zero share counts, apostrophes, and sharesHeld tie-breaks on AAPL excerpt', async () => {
    mockService({ insiderTransactions: () => aaplExcerpt });
    const result = await runToolContract(getInsiderActivity, {
      symbol: 'AAPL',
      mode: 'transactions',
      from: '2026-10-01',
      to: '2026-10-20',
    });

    const rows = (result.structuredContent as { transactions: Array<Record<string, unknown>> })
      .transactions;
    expect(
      rows.map((row) => [row.transactionDate, row.name, row.transactionCode, row.sharesHeld]),
    ).toEqual([
      ['2026-10-16', 'Borders Ben', 'S', 38288],
      ['2026-10-16', 'Borders Ben', 'S', 38328],
      ['2026-10-02', "O'BRIEN DEIRDRE", 'S', 136810],
      ['2026-10-02', 'COOK TIMOTHY D', 'G', 3237843],
      ['2026-10-01', "O'BRIEN DEIRDRE", 'F', 183199],
      ['2026-10-01', "O'BRIEN DEIRDRE", 'M', 0],
    ]);
    const text = contentText(result);
    expect(text).toContain("O'BRIEN DEIRDRE");
    expect(text).toContain('shares held 0');
    expect(text).toContain('code G');
  });

  it('pages equal-date transactions stably across reshuffled refetches and handles exhausted offsets', async () => {
    const permutations = [
      [...dalW4.data],
      [...dalW4.data].reverse(),
      [dalW4.data[3], dalW4.data[0], dalW4.data[5], dalW4.data[1], dalW4.data[4], dalW4.data[2]],
      [dalW4.data[2], dalW4.data[1], dalW4.data[0], dalW4.data[3], dalW4.data[4], dalW4.data[5]],
      [dalW4.data[5], dalW4.data[4], dalW4.data[3], dalW4.data[2], dalW4.data[1], dalW4.data[0]],
    ];
    let call = 0;
    mockService({
      insiderTransactions: () => ({ symbol: 'DAL', data: permutations[call++] }),
    });

    const base = {
      symbol: 'DAL',
      mode: 'transactions' as const,
      from: '2026-10-10',
      to: '2026-11-08',
      limit: 2,
    };
    const page0 = await runToolContract(getInsiderActivity, base);
    const page1 = await runToolContract(getInsiderActivity, { ...base, offset: 2 });
    const page2 = await runToolContract(getInsiderActivity, { ...base, offset: 4 });
    const exactEnd = await runToolContract(getInsiderActivity, { ...base, offset: 6 });
    const pastEnd = await runToolContract(getInsiderActivity, { ...base, offset: 10 });

    expect(page0.structuredContent).toMatchObject({
      totalCount: 6,
      truncated: true,
      shown: 2,
      cap: 2,
      nextOffset: 2,
    });
    expect(page1.structuredContent).toMatchObject({
      totalCount: 6,
      truncated: true,
      shown: 2,
      cap: 2,
      nextOffset: 4,
    });
    expect(page2.structuredContent).toMatchObject({ totalCount: 6 });
    expect(page2.structuredContent).not.toHaveProperty('nextOffset');
    expect(page2.structuredContent).not.toHaveProperty('truncated');

    const stitched = [page0, page1, page2].flatMap(
      (page) =>
        (
          page.structuredContent as {
            transactions: Array<{ transactionCode: string; change: number }>;
          }
        ).transactions,
    );
    expect(stitched.map((row) => [row.transactionCode, row.change])).toEqual([
      ['M', -13000],
      ['M', 13000],
      ['S', -15000],
      ['S', -13000],
      ['S', -44950],
      ['S', -50000],
    ]);

    for (const exhausted of [exactEnd, pastEnd]) {
      expect(exhausted.structuredContent).toMatchObject({
        transactions: [],
        totalCount: 6,
        fetchedFrom: '2026-10-29',
        fetchedTo: '2026-11-06',
        notice: expect.stringContaining('past the end of the 6 fetched rows'),
      });
      expect(exhausted.structuredContent).not.toHaveProperty('nextOffset');
      expect(contentText(exhausted)).toContain('No insider transactions on this page.');
      expect(contentText(exhausted)).not.toMatch(/widen/i);
    }
  });

  it('normalizes sparse/omitted fields to null, preserves zeroes, and sorts null dates last', async () => {
    const sparse: FinnhubInsiderTransaction[] = [
      {},
      {
        symbol: '   ',
        currency: '   ',
        transactionPrice: 0,
        share: 0,
        change: 0,
        isDerivative: false,
      },
      {
        symbol: ' dal ',
        name: 'Jane Doe',
        transactionDate: '2026-11-01',
        filingDate: '2026-11-02',
        transactionCode: 'P',
        change: 100,
        share: 100,
        isDerivative: false,
        transactionPrice: 50,
        currency: ' USD ',
        source: 'sec',
        id: '0001',
      },
      {
        symbol: 'DAL',
        name: 'Jane Doe',
        transactionDate: '2026-11-01',
        filingDate: '2026-11-02',
        transactionCode: 'P',
        change: 100,
        share: 100,
        isDerivative: true,
        transactionPrice: 50,
        currency: 'USD',
        source: 'sec',
        id: '0001',
      },
    ];
    mockService({ insiderTransactions: () => ({ symbol: 'DAL', data: sparse }) });
    const result = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'transactions',
      from: '2026-10-01',
      to: '2026-11-15',
    });

    const rows = (result.structuredContent as { transactions: Array<Record<string, unknown>> })
      .transactions;
    expect(result.structuredContent).toMatchObject({
      fetchedFrom: '2026-11-01',
      fetchedTo: '2026-11-01',
    });
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(rows[0]).toMatchObject({ isDerivative: false, currency: 'USD', symbol: 'dal' });
    expect(rows[1]).toMatchObject({ isDerivative: true });
    expect(rows[2]).toEqual({
      symbol: null,
      name: null,
      transactionDate: null,
      filingDate: null,
      transactionCode: null,
      change: 0,
      sharesHeld: 0,
      isDerivative: false,
      price: 0,
      currency: null,
      source: null,
      filingId: null,
    });
    expect(rows[3]).toEqual({
      symbol: null,
      name: null,
      transactionDate: null,
      filingDate: null,
      transactionCode: null,
      change: null,
      sharesHeld: null,
      isDerivative: null,
      price: null,
      currency: null,
      source: null,
      filingId: null,
    });

    const text = contentText(result);
    expect(text).toContain('change 0 | shares held 0 | price 0 | currency n/a | derivative false');
    expect(text).toContain(
      '- n/a (filed n/a) | n/a | n/a | code n/a | change n/a | shares held n/a | price n/a | currency n/a | derivative n/a | source n/a | filing n/a',
    );
  });

  it('omits fetchedFrom/fetchedTo when all transaction rows lack transactionDate', async () => {
    mockService({
      insiderTransactions: () => ({ symbol: 'DAL', data: [{ name: 'No Date' }] }),
    });
    const result = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'transactions',
      from: '2026-10-01',
      to: '2026-11-01',
    });
    expect(result.structuredContent).toMatchObject({ totalCount: 1 });
    expect(result.structuredContent).not.toHaveProperty('fetchedFrom');
    expect(result.structuredContent).not.toHaveProperty('fetchedTo');
  });

  it('clamps oversized transaction limits when FINNHUB_CLAMP_LIMITS is true (short and over-cap)', async () => {
    mockService({ insiderTransactions: () => dalW4 });
    const shortRes = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'transactions',
      from: '2026-10-10',
      to: '2026-11-08',
      limit: 1001,
    });
    expect(shortRes.isError).not.toBe(true);
    expect(shortRes.structuredContent).toMatchObject({
      totalCount: 6,
      notice:
        'Requested limit 1001 exceeded the 1000-row cap and was clamped to 1000; 6 available and no further rows remain.',
    });
    expect(shortRes.structuredContent).not.toHaveProperty('truncated');
    expect(shortRes.structuredContent).not.toHaveProperty('nextOffset');

    const many = Array.from({ length: 1005 }, (_, index) => ({
      ...dalW4.data[0],
      id: `filing-${String(index).padStart(4, '0')}`,
    }));
    const { insiderTransactions } = mockService({
      insiderTransactions: () => ({ symbol: 'DAL', data: many }),
    });
    const overRes = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'transactions',
      from: '2026-10-10',
      to: '2026-11-08',
      limit: 1001,
    });
    expect(insiderTransactions).toHaveBeenCalledTimes(1);
    expect((overRes.structuredContent as { transactions: unknown[] }).transactions).toHaveLength(
      1000,
    );
    expect(overRes.structuredContent).toMatchObject({
      totalCount: 1005,
      truncated: true,
      shown: 1000,
      cap: 1000,
      nextOffset: 1000,
      notice: expect.stringMatching(/clamped to 1000.*5 remaining past offset 1000.*offset 1000/),
    });
  });

  it('rejects transaction limit above 1,000 when clamping is off and accepts exact 1,000', async () => {
    setConfig(false);
    const { insiderTransactions } = mockService({ insiderTransactions: () => dalW4 });

    const rejected = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'transactions',
      limit: 1001,
    });
    expect(rejected.isError).toBe(true);
    expect(rejected.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: {
          reason: 'limit_exceeded',
          requested: 1001,
          cap: 1000,
          recovery: { hint: expect.stringContaining('1000') },
        },
      },
    });
    expect(insiderTransactions).not.toHaveBeenCalled();

    const accepted = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'transactions',
      limit: 1000,
    });
    expect(accepted.isError).not.toBe(true);
    expect(insiderTransactions).toHaveBeenCalledTimes(1);
  });

  it('returns DAL Jan–Nov 2026 sentiment newest first with ascending monthsWithoutData', async () => {
    const { insiderSentiment } = mockService({ insiderSentiment: () => dalSentiment2026 });
    const result = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'sentiment',
      from: '2026-01-01',
      to: '2026-11-30',
    });

    expect(insiderSentiment).toHaveBeenCalledTimes(1);
    expect(insiderSentiment).toHaveBeenCalledWith(
      'DAL',
      '2026-01-01',
      '2026-11-30',
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({
      mode: 'sentiment',
      symbol: 'DAL',
      monthsWithoutData: ['2026-03', '2026-07', '2026-09'],
      totalCount: 8,
      fetchedFrom: '2026-01',
      fetchedTo: '2026-11',
      from: '2026-01-01',
      to: '2026-11-30',
    });
    expect(result.structuredContent).not.toHaveProperty('transactions');

    const rows = (result.structuredContent as { sentiment: Array<{ year: number; month: number }> })
      .sentiment;
    expect(rows.map((row) => row.month)).toEqual([11, 10, 8, 6, 5, 4, 2, 1]);

    const text = contentText(result);
    expect(text).toContain('2026-01 | DAL | change -452671 | mspr -43.374622');
    expect(text).toContain('2026-10 | DAL | change -50000 | mspr -100');
    expect(text).toContain('Months without data: 2026-03, 2026-07, 2026-09');
  });

  it('filters leaked out-of-window sentiment months locally before counts, coverage, and missing months', async () => {
    const { insiderSentiment } = mockService({ insiderSentiment: () => dalSentiment2026 });
    const result = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'sentiment',
      from: '2026-04-15',
      to: '2026-06-15',
    });

    expect(insiderSentiment).toHaveBeenCalledWith(
      'DAL',
      '2026-04-15',
      '2026-06-15',
      expect.anything(),
    );
    expect(result.structuredContent).toMatchObject({
      mode: 'sentiment',
      symbol: 'DAL',
      sentiment: [
        { symbol: 'DAL', year: 2026, month: 6, change: 28718, mspr: 91.86233 },
        { symbol: 'DAL', year: 2026, month: 5, change: -70331, mspr: -78.36236 },
        { symbol: 'DAL', year: 2026, month: 4, change: -65184, mspr: -43.89377 },
      ],
      monthsWithoutData: [],
      totalCount: 3,
      fetchedFrom: '2026-04',
      fetchedTo: '2026-06',
      from: '2026-04-15',
      to: '2026-06-15',
    });
    expect(contentText(result)).toContain('Months without data: none');
    expect(contentText(result)).not.toContain('2026-01');
    expect(contentText(result)).not.toContain('2026-11');
  });

  it('computes cross-year monthsWithoutData before paging, supports reshuffled paging, and keeps sentiment uncapped', async () => {
    setConfig(false);
    const crossYear = [
      { symbol: 'DAL', year: 2026, month: 1, change: 10, mspr: 15 },
      { symbol: 'DAL', year: 2025, month: 11, change: -5, mspr: -20 },
      { symbol: 'DAL', year: 2026, month: 1, change: 10, mspr: 5 },
      { symbol: 'DAL', year: 2026, month: 1, change: -2, mspr: 0 },
    ];
    let flip = false;
    mockService({
      insiderSentiment: () => {
        flip = !flip;
        return { symbol: 'DAL', data: flip ? crossYear : [...crossYear].reverse() };
      },
    });

    const page0 = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'sentiment',
      from: '2025-11-15',
      to: '2026-02-10',
      limit: 2,
    });
    const page1 = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'sentiment',
      from: '2025-11-15',
      to: '2026-02-10',
      limit: 2,
      offset: 2,
    });
    const exhausted = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'sentiment',
      from: '2025-11-15',
      to: '2026-02-10',
      limit: 2,
      offset: 4,
    });
    const uncapped = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'sentiment',
      from: '2025-11-15',
      to: '2026-02-10',
      limit: 2000,
    });

    expect(page0.structuredContent).toMatchObject({
      monthsWithoutData: ['2025-12', '2026-02'],
      totalCount: 4,
      nextOffset: 2,
      truncated: true,
    });
    expect(
      [page0, page1].flatMap(
        (page) =>
          (
            page.structuredContent as {
              sentiment: Array<{ month: number; change: number; mspr: number }>;
            }
          ).sentiment,
      ),
    ).toEqual([
      { symbol: 'DAL', year: 2026, month: 1, change: -2, mspr: 0 },
      { symbol: 'DAL', year: 2026, month: 1, change: 10, mspr: 5 },
      { symbol: 'DAL', year: 2026, month: 1, change: 10, mspr: 15 },
      { symbol: 'DAL', year: 2025, month: 11, change: -5, mspr: -20 },
    ]);
    expect(exhausted.structuredContent).toMatchObject({
      sentiment: [],
      monthsWithoutData: ['2025-12', '2026-02'],
      totalCount: 4,
      notice: expect.stringContaining('past the end of the 4 fetched rows'),
    });
    expect(contentText(exhausted)).toContain('No insider sentiment observations on this page.');
    expect(contentText(exhausted)).not.toMatch(/widen/i);

    expect(uncapped.isError).not.toBe(true);
    expect(uncapped.structuredContent).not.toHaveProperty('notice');
    expect((uncapped.structuredContent as { sentiment: unknown[] }).sentiment).toHaveLength(4);
  });

  it('defaults date windows to 90 days (transactions) and 365 days (sentiment) for omitted or empty bounds', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T12:00:00Z'));
    const { insiderTransactions, insiderSentiment } = mockService({
      insiderTransactions: () => ({ symbol: 'DAL', data: [] }),
      insiderSentiment: () => ({ symbol: 'DAL', data: [] }),
    });

    const tx = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'transactions',
      from: '',
      to: '',
    });
    expect(insiderTransactions).toHaveBeenCalledWith(
      'DAL',
      '2026-09-17',
      '2026-12-16',
      expect.anything(),
    );
    expect(tx.structuredContent).toMatchObject({ from: '2026-09-17', to: '2026-12-16' });

    const sent = await runToolContract(getInsiderActivity, { symbol: 'DAL', mode: 'sentiment' });
    expect(insiderSentiment).toHaveBeenCalledWith(
      'DAL',
      '2025-12-16',
      '2026-12-16',
      expect.anything(),
    );
    expect(sent.structuredContent).toMatchObject({ from: '2025-12-16', to: '2026-12-16' });
  });

  it('succeeds on empty windows in both modes with a verify/widen notice and no coverage bounds', async () => {
    mockService({
      insiderTransactions: () => ({ symbol: 'ZZZZNOTREAL9', data: [] }),
      insiderSentiment: () => ({ symbol: 'ZZZZNOTREAL9', data: [] }),
    });

    const tx = await runToolContract(getInsiderActivity, {
      symbol: 'ZZZZNOTREAL9',
      mode: 'transactions',
      from: '2026-01-01',
      to: '2026-03-31',
    });
    expect(tx.isError).not.toBe(true);
    expect(tx.structuredContent).toMatchObject({
      transactions: [],
      totalCount: 0,
      notice: expect.stringMatching(/Unknown and quiet valid.*finnhub_search_symbols.*widen/i),
    });
    expect(tx.structuredContent).not.toHaveProperty('fetchedFrom');
    expect(tx.structuredContent).not.toHaveProperty('fetchedTo');
    expect(contentText(tx)).toContain('No insider transactions on this page.');

    const sent = await runToolContract(getInsiderActivity, {
      symbol: 'ZZZZNOTREAL9',
      mode: 'sentiment',
      from: '2026-01-01',
      to: '2026-03-31',
    });
    expect(sent.isError).not.toBe(true);
    expect(sent.structuredContent).toMatchObject({
      sentiment: [],
      monthsWithoutData: ['2026-01', '2026-02', '2026-03'],
      totalCount: 0,
      notice: expect.stringMatching(/Unknown and quiet valid.*finnhub_search_symbols.*widen/i),
    });
    expect(sent.structuredContent).not.toHaveProperty('fetchedFrom');
    expect(contentText(sent)).toContain('No insider sentiment observations on this page.');
  });

  it('reports symbol substitution from response.symbol and later-page rows, raw in JSON and escaped in Markdown', async () => {
    const rawTicker = 'BRK*A <tag> [x](https://example.com)';
    mockService({
      insiderTransactions: () => ({
        symbol: 'BRK.A',
        data: [
          { ...dalW4.data[0], symbol: 'BRK.B', transactionDate: '2026-11-06' },
          { ...dalW4.data[5], symbol: 'brk.a', transactionDate: '2026-11-05' },
          { ...dalW4.data[4], symbol: rawTicker, transactionDate: '2026-11-04' },
        ],
      }),
    });

    const result = await runToolContract(getInsiderActivity, {
      symbol: 'BRK.B',
      mode: 'transactions',
      from: '2026-10-01',
      to: '2026-11-10',
      limit: 1,
    });
    const notice = (result.structuredContent as { notice: string }).notice;
    expect(notice).toContain(`Finnhub returned data for BRK.A, ${rawTicker}`);
    expect(notice).toContain('Showing 1 of 3 fetched rows');
    expect(notice.match(/BRK\.A/gi)).toHaveLength(1);

    const text = contentText(result);
    expect(text).toContain('\\<tag>');
    const { nodeTypes, plainText } = parseCommonMark(text);
    expect(nodeTypes).not.toContain('html_inline');
    expect(nodeTypes).not.toContain('link');
    expect(plainText).toContain(notice);
  });

  it('ignores out-of-window sentiment rows when checking for symbol substitution and handles filtered-empty windows', async () => {
    mockService({
      insiderSentiment: () => ({
        symbol: 'DAL',
        data: [
          { symbol: 'OTHER', year: 2026, month: 1, change: 10, mspr: 50 },
          { symbol: 'DAL', year: 2026, month: 5, change: 20, mspr: 60 },
        ],
      }),
    });
    const hit = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'sentiment',
      from: '2026-05-01',
      to: '2026-05-31',
    });
    expect(hit.structuredContent).toMatchObject({ totalCount: 1, monthsWithoutData: [] });
    expect(hit.structuredContent).not.toHaveProperty('notice');

    const miss = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'sentiment',
      from: '2026-03-01',
      to: '2026-03-31',
    });
    expect(miss.structuredContent).toMatchObject({
      sentiment: [],
      totalCount: 0,
      monthsWithoutData: ['2026-03'],
      notice: expect.stringMatching(/finnhub_search_symbols.*widen/i),
    });
    expect(miss.structuredContent).not.toHaveProperty('fetchedFrom');
    expect(miss.structuredContent).not.toHaveProperty('fetchedTo');
  });

  it('reports top-level sentiment symbol substitution even when rows are empty', async () => {
    mockService({
      insiderSentiment: () => ({ symbol: 'BRK.A', data: [] }),
    });
    const result = await runToolContract(getInsiderActivity, {
      symbol: 'BRK.B',
      mode: 'sentiment',
      from: '2026-05-01',
      to: '2026-05-31',
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 0,
      notice: expect.stringMatching(/BRK\.A.*No insider sentiment/),
    });
  });

  it('joins clamp, substitution, and pagination notices into one notice without overwriting', async () => {
    const many = Array.from({ length: 1002 }, (_, index) => ({
      ...dalW4.data[0],
      id: `id-${String(index).padStart(4, '0')}`,
      symbol: index === 1001 ? 'DALX' : 'DAL',
    }));
    mockService({ insiderTransactions: () => ({ symbol: 'DAL', data: many }) });
    const result = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'transactions',
      from: '2026-10-01',
      to: '2026-11-10',
      limit: 1500,
    });
    expect(result.structuredContent).toMatchObject({
      totalCount: 1002,
      shown: 1000,
      cap: 1000,
      nextOffset: 1000,
      truncated: true,
      notice: expect.stringMatching(
        /Requested limit 1500.*clamped to 1000.*returned data for DALX.*Showing 1000 of 1002/,
      ),
    });
  });

  it('escapes Markdown-significant provider/caller strings in format() without dropping any arm', () => {
    const blocks = getInsiderActivity.format!({
      mode: 'transactions',
      symbol: 'A*B',
      transactions: [
        {
          symbol: '*SYM*',
          name: 'Doe [link](https://example.com) <b>x</b>',
          transactionDate: '2026-11-06',
          filingDate: '2026-11-09',
          transactionCode: 'S*',
          change: -10,
          sharesHeld: 0,
          isDerivative: false,
          price: 0,
          currency: 'U*D',
          source: 'sec_1',
          filingId: 'id-1',
        },
      ],
      sentiment: [{ symbol: '*S*', year: 2026, month: 11, change: -10, mspr: -12.3456 }],
      monthsWithoutData: ['2026-10'],
    });
    const text = blocks.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
    const { nodeTypes, plainText } = parseCommonMark(text);
    expect(nodeTypes).not.toContain('emph');
    expect(nodeTypes).not.toContain('link');
    expect(nodeTypes).not.toContain('html_inline');
    expect(plainText).toContain('A*B');
    expect(plainText).toContain('*SYM*');
    expect(plainText).toContain('Doe [link](https://example.com) <b>x</b>');
    expect(plainText).toContain('mspr -12.3456');
    expect(plainText).toContain('Months without data: 2026-10');
  });

  it.each(['', '   ', '\t'])(
    'rejects blank symbol %j via schema validation before fetching',
    async (symbol) => {
      const { insiderTransactions } = mockService({
        insiderTransactions: () => ({ symbol: '', data: [] }),
      });
      const result = await runToolContract(getInsiderActivity, { symbol, mode: 'transactions' });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(insiderTransactions).not.toHaveBeenCalled();
    },
  );

  it.each(['AAPL,MSFT', 'aapl, msft', 'AAPL,', ',MSFT'])(
    'rejects comma-separated symbol %j with multiple_symbols before fetching',
    async (symbol) => {
      const { insiderTransactions } = mockService({ insiderTransactions: () => dalW4 });
      const result = await runToolContract(getInsiderActivity, { symbol, mode: 'transactions' });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.ValidationError,
          data: { reason: 'multiple_symbols', recovery: { hint: expect.any(String) } },
        },
      });
      expect(insiderTransactions).not.toHaveBeenCalled();
    },
  );

  it.each([
    { mode: 'transactions' as const, from: '   ', to: '2026-11-01', reason: 'invalid_date' },
    { mode: 'sentiment' as const, from: '2026-02-29', to: '2026-03-01', reason: 'invalid_date' },
    { mode: 'transactions' as const, from: '2026-01-01', to: '04/01/2026', reason: 'invalid_date' },
    {
      mode: 'transactions' as const,
      from: '2026-11-02',
      to: '2026-11-01',
      reason: 'inverted_date_window',
    },
    {
      mode: 'sentiment' as const,
      from: '2026-12-17',
      to: '',
      reason: 'inverted_date_window',
    },
  ])('rejects $reason ($mode from="$from" to="$to") before fetching', async (testCase) => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-16T12:00:00Z'));
    const { insiderTransactions, insiderSentiment } = mockService({});
    const result = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: testCase.mode,
      from: testCase.from,
      to: testCase.to,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: testCase.reason, recovery: { hint: expect.any(String) } },
      },
    });
    expect(contentText(result)).not.toContain('\\`');
    expect(insiderTransactions).not.toHaveBeenCalled();
    expect(insiderSentiment).not.toHaveBeenCalled();
  });

  it.each([{ limit: 0 }, { limit: -1 }, { limit: 1.5 }, { offset: -1 }, { offset: 1.5 }])(
    'rejects invalid paging input %j before fetching',
    async (extra) => {
      const { insiderTransactions } = mockService({});
      const result = await runToolContract(getInsiderActivity, {
        symbol: 'DAL',
        mode: 'transactions',
        ...extra,
      });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams },
      });
      expect(insiderTransactions).not.toHaveBeenCalled();
    },
  );

  it('skips non-integer and out-of-range sentiment year/month rows without failing output validation', async () => {
    mockService({
      insiderSentiment: () => ({
        symbol: 'DAL',
        data: [
          { symbol: 'DAL', year: Number.NaN, month: 4, change: 1, mspr: 10 },
          { symbol: 'DAL', year: 2026.5, month: 4, change: 1, mspr: 10 },
          { symbol: 'DAL', year: 2026, month: Number.NaN, change: 1, mspr: 10 },
          { symbol: 'DAL', year: 2026, month: 4.5, change: 1, mspr: 10 },
          { symbol: 'DAL', year: 2026, month: 0, change: 1, mspr: 10 },
          { symbol: 'DAL', year: 2026, month: 13, change: 1, mspr: 10 },
          { symbol: 'DAL', year: 2026, month: 5, change: 42, mspr: 25 },
        ],
      }),
    });
    const result = await runToolContract(getInsiderActivity, {
      symbol: 'DAL',
      mode: 'sentiment',
      from: '2026-04-01',
      to: '2026-06-30',
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      sentiment: [{ symbol: 'DAL', year: 2026, month: 5, change: 42, mspr: 25 }],
      monthsWithoutData: ['2026-04', '2026-06'],
      totalCount: 1,
    });
  });

  it.each(['transactions', 'sentiment'] as const)(
    'maps HTTP 403 in %s mode to not_us_or_paid and preserves cause',
    async (mode) => {
      const upstream = forbidden('HTTP 403');
      mockService({
        insiderTransactions: () => upstream,
        insiderSentiment: () => upstream,
      });

      const contract = await runToolContract(getInsiderActivity, { symbol: ' shop.to ', mode });
      expect(contract.isError).toBe(true);
      expect(contract.structuredContent).toMatchObject({
        error: {
          code: JsonRpcErrorCode.Forbidden,
          data: {
            reason: 'not_us_or_paid',
            symbol: 'SHOP.TO',
            recovery: { hint: expect.stringContaining('paid plan') },
          },
        },
      });

      const ctx = createMockContext({ errors: getInsiderActivity.errors });
      const thrown = await Promise.resolve(
        getInsiderActivity.handler(
          getInsiderActivity.input.parse({ symbol: 'SHOP.TO', mode }),
          ctx,
        ),
      ).catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(McpError);
      expect((thrown as McpError).cause).toBe(upstream);
    },
  );

  it('routes through FinnhubService at the fetch boundary with one request per call', async () => {
    const http = createFetchMock([
      {
        method: 'GET',
        match: (req) => {
          const url = new URL(req.url);
          return (
            url.origin === FINNHUB_ORIGIN && url.pathname === '/api/v1/stock/insider-transactions'
          );
        },
        respond: (req) => {
          const symbol = new URL(req.url).searchParams.get('symbol');
          if (symbol === 'SHOP.TO') {
            return Response.json(
              { error: "You don't have access to this resource." },
              { status: 403 },
            );
          }
          return Response.json(dalW4);
        },
      },
      {
        method: 'GET',
        match: (req) => {
          const url = new URL(req.url);
          return (
            url.origin === FINNHUB_ORIGIN && url.pathname === '/api/v1/stock/insider-sentiment'
          );
        },
        respond: Response.json(dalSentiment2026),
      },
    ]);
    http.install();
    try {
      svc.initFinnhubService({} as AppConfig, {} as StorageService);

      const tx = await runToolContract(getInsiderActivity, {
        symbol: 'DAL',
        mode: 'transactions',
        from: '2026-10-10',
        to: '2026-11-08',
      });
      expect(tx.isError).not.toBe(true);
      expect(http.calls).toHaveLength(1);
      const txUrl = new URL(http.calls[0]!.request.url);
      expect(txUrl.searchParams.get('symbol')).toBe('DAL');
      expect(txUrl.searchParams.get('from')).toBe('2026-10-10');
      expect(txUrl.searchParams.get('to')).toBe('2026-11-08');
      expect(txUrl.searchParams.get('token')).toBe('test-key');

      const sent = await runToolContract(getInsiderActivity, {
        symbol: 'DAL',
        mode: 'sentiment',
        from: '2026-04-15',
        to: '2026-06-15',
      });
      expect(sent.isError).not.toBe(true);
      expect(http.calls).toHaveLength(2);
      expect((sent.structuredContent as { sentiment: unknown[] }).sentiment).toHaveLength(3);

      const denied = await runToolContract(getInsiderActivity, {
        symbol: 'SHOP.TO',
        mode: 'transactions',
        from: '2026-10-10',
        to: '2026-11-08',
      });
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.Forbidden, data: { reason: 'not_us_or_paid' } },
      });
      expect(http.calls).toHaveLength(3);
    } finally {
      http.restore();
    }
  });
});
