/**
 * @fileoverview Shared local paging, limit clamping, and enrichment bounds for
 * Finnhub list tools.
 * @module mcp-server/tools/definitions/window-page
 */

import { type Context, z } from '@cyanheads/mcp-ts-core';
import { createCounter } from '@cyanheads/mcp-ts-core/utils';
import { getServerConfig } from '@/config/server-config.js';
import { joinNotices } from './tool-helpers.js';

/** Continuation field for a paged tool without a date window. */
export const nextOffsetEnrichment = {
  nextOffset: z
    .number()
    .int()
    .optional()
    .describe('Offset for the next page of fetched rows. Each page refetches upstream data.'),
};

/** Bounds and continuation for a paged, date-windowed tool response. */
export const windowPageEnrichment = {
  fetchedFrom: z.string().optional().describe('Earliest date or timestamp among all fetched rows.'),
  fetchedTo: z.string().optional().describe('Latest date or timestamp among all fetched rows.'),
  ...nextOffsetEnrichment,
};

/** Options for {@link pageWindow}. */
export interface PageWindowOptions {
  coverage?: { fetchedFrom: string; fetchedTo: string };
  /** Notices placed before any paging or exhaustion guidance in the single `notice` string. */
  notices?: ReadonlyArray<string | undefined | false>;
  /** Upstream-reported total when it can differ from `rows.length` (e.g. search `count`). */
  totalCount?: number;
}

/**
 * Slice already-sorted rows, report total/bounds, and emit at most one joined
 * `notice` (handling last-wins overwrite between `ctx.enrich.truncated` and
 * `ctx.enrich.notice`).
 */
export function pageWindow<T>(
  rows: readonly T[],
  input: { limit: number; offset?: number | undefined },
  ctx: Pick<Context, 'enrich'>,
  options?: PageWindowOptions,
): T[] {
  const offset = input.offset ?? 0;
  const page = rows.slice(offset, offset + input.limit);
  ctx.enrich.total(options?.totalCount ?? rows.length);
  if (options?.coverage) {
    ctx.enrich({
      fetchedFrom: options.coverage.fetchedFrom,
      fetchedTo: options.coverage.fetchedTo,
    });
  }

  const parts: Array<string | undefined | false> = options?.notices ? [...options.notices] : [];
  const nextOffset = offset + page.length;

  if (nextOffset < rows.length) {
    parts.push(
      `Showing ${page.length} of ${rows.length} fetched rows (cap ${input.limit}). Use offset ${nextOffset} with the same query to continue through the fetched rows.`,
    );
    ctx.enrich({ nextOffset });
    const guidance = joinNotices(parts);
    ctx.enrich.truncated({
      shown: page.length,
      cap: input.limit,
      ...(guidance !== undefined && { guidance }),
    });
  } else {
    if (rows.length > 0 && offset >= rows.length) {
      parts.push(
        `Offset ${offset} is past the end of the ${rows.length} fetched ${rows.length === 1 ? 'row' : 'rows'}; all fetched rows were already traversed.`,
      );
    }
    const notice = joinNotices(parts);
    if (notice !== undefined) ctx.enrich.notice(notice);
  }
  return page;
}

/** Result of evaluating a caller's `limit` against a path's cap. */
export interface ClampLimitResult {
  appliedLimit: number;
  clamped: boolean;
}

let _limitClampedCounter: ReturnType<typeof createCounter> | undefined;

function getLimitClampedCounter(): ReturnType<typeof createCounter> {
  _limitClampedCounter ??= createCounter(
    'finnhub.limit.clamped',
    'Number of tool requests whose limit was clamped to the path cap',
    '{request}',
  );
  return _limitClampedCounter;
}

/**
 * Apply the per-path limit cap respecting `FINNHUB_CLAMP_LIMITS`. Returns
 * `null` when clamping is disabled and `requested > cap` so the caller can
 * throw `ctx.fail('limit_exceeded', ...)` inline.
 */
export function resolveClampedLimit(
  requested: number,
  cap: number,
  toolName: string,
  mode: string | undefined,
  ctx: Pick<Context, 'log'>,
): ClampLimitResult | null {
  if (requested <= cap) return { appliedLimit: requested, clamped: false };
  if (!getServerConfig().clampLimits) return null;
  ctx.log.info('Clamped oversized page limit', {
    tool: toolName,
    ...(mode !== undefined && { mode }),
    requested,
    applied: cap,
  });
  getLimitClampedCounter().add(1, { tool: toolName, ...(mode !== undefined && { mode }) });
  return { appliedLimit: cap, clamped: true };
}

/** Format the clamp notice after fetching so available and remaining counts are exact. */
export function formatClampNotice(
  requested: number,
  applied: number,
  available: number,
  offset: number,
): string {
  const shown = Math.max(0, Math.min(applied, available - offset));
  const nextOffset = offset + shown;
  const remainder = Math.max(0, available - nextOffset);
  if (remainder > 0) {
    return `Requested limit ${requested} exceeded the ${applied}-row cap and was clamped to ${applied}; ${available} available (${remainder} remaining past offset ${nextOffset}).`;
  }
  return `Requested limit ${requested} exceeded the ${applied}-row cap and was clamped to ${applied}; ${available} available and no further rows remain.`;
}
