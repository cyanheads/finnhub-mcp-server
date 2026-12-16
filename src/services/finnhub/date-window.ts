/**
 * @fileoverview Resolves and validates the UTC date bounds passed to Finnhub.
 * @module services/finnhub/date-window
 */

import { z } from '@cyanheads/mcp-ts-core';
import { validationError } from '@cyanheads/mcp-ts-core/errors';

const isoDate = z.iso.date();
const DAY_MS = 86_400_000;

/** Resolve empty or omitted bounds relative to today, then validate the effective window. */
export function dateWindow(
  input: { from?: string | undefined; to?: string | undefined },
  fromDays: number,
  toDays: number,
): { from: string; to: string; now: number } {
  const now = Date.now();
  const from = input.from || new Date(now + fromDays * DAY_MS).toISOString().slice(0, 10);
  const to = input.to || new Date(now + toDays * DAY_MS).toISOString().slice(0, 10);

  for (const [field, value] of Object.entries({ from, to })) {
    if (!isoDate.safeParse(value).success) {
      throw validationError(
        `${field} must be a real YYYY-MM-DD date, received ${JSON.stringify(value)}.`,
        {
          reason: 'invalid_date',
          field,
          value,
        },
      );
    }
  }
  if (from > to) {
    throw validationError(`Start date ${from} must be on or before end date ${to}.`, {
      reason: 'inverted_date_window',
      from,
      to,
    });
  }
  return { from, to, now };
}

/**
 * Subtract whole UTC calendar months from `nowMs`, clamping the day of month
 * to the target month's end (e.g. 2026-03-31 minus 1 month → 2026-02-28).
 */
export function subtractUtcMonths(nowMs: number, months: number): string {
  const date = new Date(nowMs);
  const totalMonths = date.getUTCFullYear() * 12 + date.getUTCMonth() - months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(date.getUTCDate(), lastDay);
  return new Date(Date.UTC(targetYear, targetMonth, day)).toISOString().slice(0, 10);
}

/** Half-open UTC epoch-second bounds `[from 00:00:00Z, (to + 1 day) 00:00:00Z)`. */
export function utcDateRangeEpochBounds(
  from: string,
  to: string,
): { startSec: number; endExclusiveSec: number } {
  const startMs = Date.parse(`${from}T00:00:00Z`);
  const endExclusiveMs = Date.parse(`${to}T00:00:00Z`) + DAY_MS;
  return { startSec: startMs / 1000, endExclusiveSec: endExclusiveMs / 1000 };
}
