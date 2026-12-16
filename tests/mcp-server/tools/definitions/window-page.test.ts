/**
 * @fileoverview Unit tests for shared paging, limit clamping, notice escaping,
 * deterministic comparison, and ticker-substitution helpers.
 * @module tests/mcp-server/tools/definitions/window-page.test
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { createMockContext, getEnrichment, runToolContract } from '@cyanheads/mcp-ts-core/testing';
import { Parser } from 'commonmark';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { counterAddMock, createCounterMock, clampLimitsRef } = vi.hoisted(() => ({
  counterAddMock: vi.fn(),
  createCounterMock: vi.fn(),
  clampLimitsRef: { value: true },
}));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  createCounterMock.mockReturnValue({ add: counterAddMock });
  return { ...actual, createCounter: createCounterMock };
});

vi.mock('@/config/server-config.js', () => ({
  getServerConfig: () => ({
    apiKey: 'test-key',
    baseUrl: 'https://finnhub.io/api/v1',
    clampLimits: clampLimitsRef.value,
  }),
}));

const {
  compareNullableNumber,
  compareNullableText,
  compareText,
  escapedNoticeTrailer,
  hasMultipleSymbols,
  ignoredFiltersNotice,
  joinNotices,
  normalizeOptionalTicker,
  symbolSubstitutionNotice,
} = await import('@/mcp-server/tools/definitions/tool-helpers.js');
const { formatClampNotice, pageWindow, resolveClampedLimit } = await import(
  '@/mcp-server/tools/definitions/window-page.js'
);

/** Collect literal text nodes from a CommonMark parse tree. */
function plainText(markdown: string): string {
  const walker = new Parser().parse(markdown).walker();
  let out = '';
  let step = walker.next();
  while (step) {
    const { node, entering } = step;
    if (entering && (node.type === 'text' || node.type === 'code')) {
      out += node.literal ?? '';
    } else if (entering && (node.type === 'softbreak' || node.type === 'linebreak')) {
      out += '\n';
    }
    step = walker.next();
  }
  return out;
}

describe('tool-helpers', () => {
  it('escapes notice text at render time while keeping structuredContent.notice raw', async () => {
    const rawNotice =
      'No symbols matched "*x* [a](b) <tag> &amp;" on exchange "!!!".\nSecond line.';
    const demo = tool('demo_notice', {
      description: 'Test notice escaping.',
      input: z.object({}),
      output: z.object({ ok: z.boolean().describe('ok') }),
      enrichment: { notice: z.string().optional().describe('Notice') },
      enrichmentTrailer: escapedNoticeTrailer,
      async handler(_input, ctx) {
        ctx.enrich.notice(rawNotice);
        return { ok: true };
      },
      format: () => [{ type: 'text', text: 'ok' }],
    });

    const result = await runToolContract(demo, {});
    expect(result.structuredContent).toEqual({ ok: true, notice: rawNotice });
    const trailer = result.content[1]?.type === 'text' ? result.content[1].text : '';
    expect(trailer).toContain('\\<tag>');
    const nodeTypes: string[] = [];
    const walker = new Parser().parse(trailer).walker();
    let step = walker.next();
    while (step) {
      if (step.entering) nodeTypes.push(step.node.type);
      step = walker.next();
    }
    expect(nodeTypes).not.toContain('html_inline');
    expect(nodeTypes).not.toContain('emph');
    expect(nodeTypes).not.toContain('link');
    expect(
      trailer
        .trim()
        .split('\n')
        .every((line) => line.startsWith('> ')),
    ).toBe(true);
    expect(plainText(trailer)).toBe(rawNotice);
  });

  it('joins only non-empty notice parts', () => {
    expect(joinNotices([undefined, false, ''])).toBeUndefined();
    expect(joinNotices(['First.', undefined, false, '', 'Second.'])).toBe('First. Second.');
  });

  it('compares text and nullable values with nulls last and formats ignored-filter notices', () => {
    expect(compareText('a', 'b')).toBe(-1);
    expect(compareText('b', 'a')).toBe(1);
    expect(compareText('B', 'a')).toBe(-1);
    expect(compareText('x', 'x')).toBe(0);
    expect(compareNullableText('B', 'a')).toBe(-1);
    expect(compareNullableText('a', 'B', true)).toBe(-1);
    expect(compareNullableText('a', null)).toBe(-1);
    expect(compareNullableText(null, 'a', true)).toBe(1);
    expect(compareNullableText(null, null)).toBe(0);
    expect(compareNullableNumber(1, 2)).toBe(-1);
    expect(compareNullableNumber(2, null)).toBe(-1);
    expect(compareNullableNumber(null, 2)).toBe(1);
    expect(compareNullableNumber(null, undefined)).toBe(0);
    expect(ignoredFiltersNotice([], 'market', 'company')).toBeUndefined();
    expect(ignoredFiltersNotice(['symbol'], 'market', 'company')).toBe(
      'Ignored symbol in market mode (this filter applies only to company mode).',
    );
    expect(ignoredFiltersNotice(['from', 'to'], 'history', 'calendar')).toBe(
      'Ignored from, to in history mode (these filters apply only to calendar mode).',
    );
    const blockRendered = escapedNoticeTrailer.notice.render('> quote\n- item\n# heading');
    expect(blockRendered.split('\n').every((line) => line.startsWith('> '))).toBe(true);
    expect(plainText(blockRendered)).toBe('> quote\n- item\n# heading');
  });

  it('detects comma-separated symbols and preserves dots, spaces, and semicolons', () => {
    expect(hasMultipleSymbols('AAPL,MSFT')).toBe(true);
    expect(hasMultipleSymbols('AAPL, MSFT')).toBe(true);
    expect(hasMultipleSymbols('AAPL,')).toBe(true);
    expect(hasMultipleSymbols(',AAPL')).toBe(true);
    expect(hasMultipleSymbols('BRK.B')).toBe(false);
    expect(hasMultipleSymbols('603020.SS')).toBe(false);
    expect(hasMultipleSymbols('AAPL;MSFT')).toBe(false);
  });

  it('normalizes optional tickers and emits one deduplicated substitution notice', () => {
    expect(normalizeOptionalTicker('  BRK.A  ')).toBe('BRK.A');
    expect(normalizeOptionalTicker('   ')).toBeNull();
    expect(normalizeOptionalTicker(null)).toBeNull();
    expect(normalizeOptionalTicker(123)).toBeNull();

    expect(symbolSubstitutionNotice('BRK.B', ['brk.b', null, ''])).toBeUndefined();
    expect(symbolSubstitutionNotice('BRK.B', ['BRK.A', 'brk.a', '7203.T'])).toBe(
      'Requested BRK.B, but Finnhub returned data for BRK.A, 7203.T; per-share figures and currency belong to the returned listing.',
    );
  });
});

describe('pageWindow', () => {
  it('pages with continuation, counts, cap, coverage, and composed prior notices', () => {
    const ctx = createMockContext();
    const page = pageWindow([1, 2, 3, 4, 5], { limit: 2, offset: 0 }, ctx, {
      coverage: { fetchedFrom: '2026-01-01', fetchedTo: '2026-01-05' },
      totalCount: 10,
      notices: ['Prior warning.'],
    });
    expect(page).toEqual([1, 2]);
    const enrich = getEnrichment(ctx);
    expect(enrich).toMatchObject({
      totalCount: 10,
      fetchedFrom: '2026-01-01',
      fetchedTo: '2026-01-05',
      nextOffset: 2,
      truncated: true,
      shown: 2,
      cap: 2,
    });
    expect(enrich.notice).toContain('Prior warning.');
    expect(enrich.notice).toContain('Showing 2 of 5');
    expect(enrich.notice).toContain('offset 2');
  });

  it('emits an exhausted-page notice without widen or next offset when offset >= rows.length', () => {
    const ctx = createMockContext();
    const page = pageWindow(['a', 'b'], { limit: 2, offset: 2 }, ctx, {
      notices: ['Ignored filter.'],
    });
    expect(page).toEqual([]);
    const enrich = getEnrichment(ctx);
    expect(enrich.totalCount).toBe(2);
    expect(enrich.nextOffset).toBeUndefined();
    expect(enrich.truncated).toBeUndefined();
    expect(enrich.notice).toContain('Ignored filter.');
    expect(enrich.notice).toContain('2 fetched rows');
    expect(enrich.notice).not.toMatch(/widen/i);
    expect(enrich.notice).not.toMatch(/next offset/i);
  });

  it('omits nextOffset and truncated on exact end or empty rows while preserving prior notices', () => {
    const ctxExact = createMockContext();
    expect(pageWindow(['a', 'b'], { limit: 2, offset: 0 }, ctxExact)).toEqual(['a', 'b']);
    expect(getEnrichment(ctxExact)).toEqual({ totalCount: 2 });

    const ctxEmpty = createMockContext();
    expect(pageWindow([], { limit: 10, offset: 0 }, ctxEmpty, { notices: ['Empty.'] })).toEqual([]);
    expect(getEnrichment(ctxEmpty)).toEqual({ totalCount: 0, notice: 'Empty.' });
  });
});

describe('resolveClampedLimit and formatClampNotice', () => {
  beforeEach(() => {
    clampLimitsRef.value = true;
    counterAddMock.mockReset();
    createCounterMock.mockClear();
  });

  it('passes through limits at or below the cap without logging or incrementing the counter', () => {
    const ctx = createMockContext();
    const infoSpy = vi.spyOn(ctx.log, 'info');
    expect(resolveClampedLimit(250, 250, 'finnhub_get_news', 'company', ctx)).toEqual({
      appliedLimit: 250,
      clamped: false,
    });
    expect(infoSpy).not.toHaveBeenCalled();
    expect(counterAddMock).not.toHaveBeenCalled();
  });

  it('clamps above cap, logs, and increments counter with bounded attributes only', () => {
    const ctx = createMockContext();
    const infoSpy = vi.spyOn(ctx.log, 'info');
    expect(resolveClampedLimit(999, 250, 'finnhub_get_news', 'company', ctx)).toEqual({
      appliedLimit: 250,
      clamped: true,
    });
    expect(infoSpy).toHaveBeenCalledWith('Clamped oversized page limit', {
      tool: 'finnhub_get_news',
      mode: 'company',
      requested: 999,
      applied: 250,
    });
    expect(counterAddMock).toHaveBeenCalledWith(1, {
      tool: 'finnhub_get_news',
      mode: 'company',
    });
  });

  it('returns null when FINNHUB_CLAMP_LIMITS is false and limit exceeds cap', () => {
    clampLimitsRef.value = false;
    const ctx = createMockContext();
    expect(resolveClampedLimit(251, 250, 'finnhub_search_symbols', undefined, ctx)).toBeNull();
    expect(counterAddMock).not.toHaveBeenCalled();
  });

  it('formats clamp notices accurately for remainder, short, and exhausted pages', () => {
    expect(formatClampNotice(500, 250, 300, 0)).toBe(
      'Requested limit 500 exceeded the 250-row cap and was clamped to 250; 300 available (50 remaining past offset 250).',
    );
    expect(formatClampNotice(500, 250, 11, 0)).toBe(
      'Requested limit 500 exceeded the 250-row cap and was clamped to 250; 11 available and no further rows remain.',
    );
    expect(formatClampNotice(500, 250, 300, 300)).toBe(
      'Requested limit 500 exceeded the 250-row cap and was clamped to 250; 300 available and no further rows remain.',
    );
  });
});
