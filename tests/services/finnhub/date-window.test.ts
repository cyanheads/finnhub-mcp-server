/**
 * @fileoverview Tests for UTC date-window resolution, clamped UTC month
 * subtraction, and half-open epoch-second range bounds.
 * @module tests/services/finnhub/date-window.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { describe, expect, it, vi } from 'vitest';
import {
  dateWindow,
  subtractUtcMonths,
  utcDateRangeEpochBounds,
} from '@/services/finnhub/date-window.js';

describe('dateWindow', () => {
  it('resolves omitted and empty bounds relative to the shared UTC clock and returns now', () => {
    const fixed = Date.parse('2026-12-16T12:00:00Z');
    const spy = vi.spyOn(Date, 'now').mockReturnValue(fixed);
    try {
      expect(dateWindow({}, -7, 0)).toEqual({
        from: '2026-12-09',
        to: '2026-12-16',
        now: fixed,
      });
      expect(dateWindow({ from: '', to: '' }, 0, 14)).toEqual({
        from: '2026-12-16',
        to: '2026-12-30',
        now: fixed,
      });
    } finally {
      spy.mockRestore();
    }
  });

  it('rejects whitespace-only and nonexistent dates with invalid_date', () => {
    for (const bad of ['   ', '2026-02-30', 'not-a-date']) {
      let caught: unknown;
      try {
        dateWindow({ from: bad, to: '2026-12-16' }, -7, 0);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(McpError);
      const mcp = caught as McpError;
      expect(mcp.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(mcp.data).toMatchObject({ reason: 'invalid_date', field: 'from', value: bad });
    }
  });

  it('rejects inverted windows with inverted_date_window', () => {
    let caught: unknown;
    try {
      dateWindow({ from: '2026-12-20', to: '2026-12-10' }, -7, 0);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(McpError);
    expect((caught as McpError).data).toMatchObject({ reason: 'inverted_date_window' });
  });
});

describe('subtractUtcMonths', () => {
  it.each([
    ['2026-12-16T08:00:00Z', 1, '2026-11-16'],
    ['2026-12-16T08:00:00Z', 12, '2025-12-16'],
    ['2026-03-31T23:59:59Z', 1, '2026-02-28'],
    ['2024-03-31T00:00:00Z', 1, '2024-02-29'],
    ['2024-02-29T12:00:00Z', 12, '2023-02-28'],
    ['2026-01-31T00:00:00Z', 1, '2025-12-31'],
    ['2026-05-31T00:00:00Z', 1, '2026-04-30'],
  ])('%s minus %d month(s) -> %s', (iso, months, expected) => {
    expect(subtractUtcMonths(Date.parse(iso), months)).toBe(expected);
  });
});

describe('utcDateRangeEpochBounds', () => {
  it('returns [from 00:00:00Z, (to + 1 day) 00:00:00Z) in epoch seconds', () => {
    const bounds = utcDateRangeEpochBounds('2026-11-12', '2026-11-12');
    expect(bounds.startSec).toBe(1_794_441_600);
    expect(bounds.endExclusiveSec).toBe(1_794_528_000);
    // 2026-11-12T23:59:59Z is included; 2026-11-13T00:00:00Z is excluded.
    expect(1_794_527_999 >= bounds.startSec && 1_794_527_999 < bounds.endExclusiveSec).toBe(true);
    expect(1_794_528_000 < bounds.endExclusiveSec).toBe(false);
  });
});
