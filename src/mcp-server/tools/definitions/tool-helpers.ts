/**
 * @fileoverview Shared helpers for Finnhub tool definitions: render-time
 * notice escaping, notice composition, deterministic code-unit comparison,
 * multi-symbol detection, and ticker substitution detection.
 * @module mcp-server/tools/definitions/tool-helpers
 */

import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';

/**
 * Render-time `enrichmentTrailer` config for `notice` fields. Escapes
 * untrusted caller/provider text only when rendering `content[]` so
 * `structuredContent.notice` stays raw and CommonMark read-back matches it.
 */
export const escapedNoticeTrailer = {
  notice: {
    render(value: string | undefined): string {
      return escapeMarkdownInline(value ?? '')
        .split(/\r\n|\r|\n/)
        .map((line) => (line === '' ? '>' : `> ${line}`))
        .join('\n');
    },
  },
};

/** Join non-empty notice fragments into a single string (or `undefined` when none apply). */
export function joinNotices(parts: ReadonlyArray<string | undefined | false>): string | undefined {
  const kept = parts.filter((part): part is string => typeof part === 'string' && part.length > 0);
  return kept.length > 0 ? kept.join(' ') : undefined;
}

/** Build a notice naming cross-mode filters ignored in `activeMode` (or `undefined` if none). */
export function ignoredFiltersNotice(
  fields: readonly string[],
  activeMode: string,
  acceptingMode: string,
): string | undefined {
  if (fields.length === 0) return;
  const subject = fields.length === 1 ? 'this filter applies' : 'these filters apply';
  return `Ignored ${fields.join(', ')} in ${activeMode} mode (${subject} only to ${acceptingMode} mode).`;
}

/** Locale-independent UTF-16 code-unit comparison for deterministic sorting. */
export function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Deterministic code-unit comparison for nullable strings (null sorts last). */
export function compareNullableText(
  a: string | null,
  b: string | null,
  descending = false,
): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return descending ? compareText(b, a) : compareText(a, b);
}

/** Deterministic ascending comparison for nullable numbers (null/undefined sort last). */
export function compareNullableNumber(
  a: number | null | undefined,
  b: number | null | undefined,
): number {
  const aMissing = a === null || a === undefined;
  const bMissing = b === null || b === undefined;
  if (aMissing && bMissing) return 0;
  if (aMissing) return 1;
  if (bMissing) return -1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** True when a single-symbol input contains a comma separating multiple tickers. */
export function hasMultipleSymbols(symbol: string): boolean {
  return symbol.includes(',');
}

/** Normalize an optional upstream ticker string to a trimmed value or `null`. */
export function normalizeOptionalTicker(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Build one deduplicated substitution notice when any non-null upstream ticker
 * differs from `queried` (case-insensitive exact match). Returns raw text —
 * tools pair this with {@link escapedNoticeTrailer} for Markdown escaping.
 */
export function symbolSubstitutionNotice(
  queried: string,
  returned: Iterable<string | null | undefined>,
): string | undefined {
  const queriedUpper = queried.toUpperCase();
  const seen = new Set<string>();
  const others: string[] = [];
  for (const candidate of returned) {
    const normalized = normalizeOptionalTicker(candidate);
    if (!normalized) continue;
    const upper = normalized.toUpperCase();
    if (upper === queriedUpper || seen.has(upper)) continue;
    seen.add(upper);
    others.push(normalized);
  }
  if (others.length === 0) return undefined;
  return `Requested ${queried}, but Finnhub returned data for ${others.join(', ')}; per-share figures and currency belong to the returned listing.`;
}
