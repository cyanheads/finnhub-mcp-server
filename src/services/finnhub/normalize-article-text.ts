/**
 * @fileoverview Converts Finnhub headline and summary HTML fragments to text.
 * @module services/finnhub/normalize-article-text
 */

import { type DefaultTreeAdapterTypes, defaultTreeAdapter, html, parseFragment } from 'parse5';

const PARAGRAPH_TAGS = new Set([
  'address',
  'article',
  'blockquote',
  'dd',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'ul',
]);
const HIDDEN_TAGS = new Set(['script', 'style', 'template']);
const TABLE_CONTAINER_TAGS = new Set(['col', 'colgroup', 'table', 'tbody', 'tfoot', 'thead', 'tr']);
const CELL_TAGS = new Set(['td', 'th']);
const HTML_WHITESPACE = /[\t\n\f\r ]+/g;
const HTML_WHITESPACE_ONLY = /^[\t\n\f\r ]*$/;
const COMPACT_COMPARISON = /[A-Za-z0-9]<[A-Za-z]>[A-Za-z0-9]/;

type WalkFrame =
  | { kind: 'node'; node: DefaultTreeAdapterTypes.ChildNode }
  | {
      breaks: number;
      exitCaption: boolean;
      exitCell: boolean;
      exitPre: boolean;
      exitRow: 'inner' | 'none' | 'top';
      kind: 'exit';
      prevInTableContainer: boolean;
    };

/**
 * Decode entities once and preserve paragraph, list-item, table row/cell, and
 * `<pre>` whitespace boundaries from the parsed fragment.
 */
export function normalizeArticleText(value: string): string {
  if (!value.includes('<') && !value.includes('&')) return value.replace(/\r\n?/g, '\n');

  // An unmatched '<' can be an ordinary comparison, even following real markup.
  const tailStart = value.indexOf('<', value.lastIndexOf('>') + 1);
  const fragment =
    tailStart === -1
      ? value
      : value.slice(0, tailStart) + value.slice(tailStart).replaceAll('<', '&lt;');
  const { childNodes } = parseFragment(fragment, {
    sourceCodeLocationInfo: COMPACT_COMPARISON.test(fragment),
  });
  if (!childNodes.some(defaultTreeAdapter.isElementNode)) {
    return childNodes
      .filter(defaultTreeAdapter.isTextNode)
      .map((node) => node.value)
      .join('')
      .replace(/\r\n?/g, '\n');
  }

  const chunks: string[] = [];
  let hasOutput = false;
  let atLineStart = true;
  let trailingNewlines = 0;
  let pendingBreaks = 0;
  let pendingSpace = false;

  let preDepth = 0;
  let inTableContainer = false;
  let cellDepth = 0;
  let cellChunks: string[] = [];
  let cellPendingSpace = false;
  let topRowCells: string[] | null = null;
  const innerRowCellCounts: number[] = [];

  function flushBreaks(): void {
    if (pendingBreaks === 0) return;
    pendingSpace = false;
    if (hasOutput) {
      const needed = pendingBreaks - trailingNewlines;
      if (needed > 0) {
        chunks.push('\n'.repeat(needed));
        trailingNewlines = pendingBreaks;
      }
      atLineStart = true;
    }
    pendingBreaks = 0;
  }

  function appendNormalText(raw: string): void {
    if (raw.length === 0) return;
    const collapsed = raw.replace(HTML_WHITESPACE, ' ');
    if (collapsed === ' ') {
      if (pendingBreaks === 0 && hasOutput && !atLineStart) pendingSpace = true;
      return;
    }
    const hasLeading = collapsed.startsWith(' ');
    const hasTrailing = collapsed.endsWith(' ');
    const core = collapsed.slice(hasLeading ? 1 : 0, hasTrailing ? -1 : undefined);
    flushBreaks();
    if ((pendingSpace || hasLeading) && hasOutput && !atLineStart) {
      chunks.push(' ');
    }
    pendingSpace = false;
    chunks.push(core);
    hasOutput = true;
    atLineStart = false;
    trailingNewlines = 0;
    if (hasTrailing) pendingSpace = true;
  }

  function appendRawText(raw: string): void {
    if (raw.length === 0) return;
    const text = raw.replace(/\r\n?/g, '\n');
    flushBreaks();
    chunks.push(text);
    hasOutput = true;
    let ends = 0;
    for (let i = text.length - 1; i >= 0 && text.charCodeAt(i) === 10; i--) ends++;
    trailingNewlines = ends === text.length ? trailingNewlines + ends : ends;
    atLineStart = trailingNewlines > 0;
    pendingSpace = false;
  }

  function appendCellText(raw: string): void {
    if (raw.length === 0) return;
    const collapsed = raw.replace(HTML_WHITESPACE, ' ');
    if (collapsed === ' ') {
      if (cellChunks.length > 0) cellPendingSpace = true;
      return;
    }
    const hasLeading = collapsed.startsWith(' ');
    const hasTrailing = collapsed.endsWith(' ');
    const core = collapsed.slice(hasLeading ? 1 : 0, hasTrailing ? -1 : undefined);
    if ((cellPendingSpace || hasLeading) && cellChunks.length > 0) {
      cellChunks.push(' ');
    }
    cellPendingSpace = false;
    cellChunks.push(core);
    if (hasTrailing) cellPendingSpace = true;
  }

  function appendText(raw: string): void {
    if (cellDepth > 0) appendCellText(raw);
    else if (preDepth > 0) appendRawText(raw);
    else appendNormalText(raw);
  }

  function emitLine(text: string): void {
    if (text.length === 0) return;
    pendingBreaks = Math.max(pendingBreaks, 1);
    appendNormalText(text);
    pendingBreaks = Math.max(pendingBreaks, 1);
  }

  const stack: WalkFrame[] = [];
  for (let i = childNodes.length - 1; i >= 0; i--) {
    const child = childNodes[i];
    if (child) stack.push({ kind: 'node', node: child });
  }

  while (stack.length > 0) {
    const frame = stack.pop();
    if (!frame) continue;

    if (frame.kind === 'exit') {
      if (frame.exitCell) {
        if (cellDepth === 1) {
          const text = cellChunks.join('');
          cellChunks = [];
          cellPendingSpace = false;
          if (topRowCells !== null) topRowCells.push(text);
          else emitLine(text);
        }
        cellDepth -= 1;
      } else if (frame.exitCaption) {
        if (cellDepth === 1) {
          const text = cellChunks.join('');
          cellChunks = [];
          cellPendingSpace = false;
          emitLine(text);
        } else if (cellChunks.length > 0) {
          cellPendingSpace = true;
        }
        cellDepth -= 1;
      }
      if (frame.exitRow === 'top') {
        if (topRowCells !== null && topRowCells.length > 0) {
          emitLine(topRowCells.join(' | '));
        }
        topRowCells = null;
      } else if (frame.exitRow === 'inner') {
        innerRowCellCounts.pop();
        if (cellChunks.length > 0) cellPendingSpace = true;
      }
      if (frame.exitPre) preDepth -= 1;
      inTableContainer = frame.prevInTableContainer;
      if (frame.breaks > 0) {
        if (cellDepth > 0) {
          if (cellChunks.length > 0) cellPendingSpace = true;
        } else {
          pendingBreaks = Math.max(pendingBreaks, frame.breaks);
        }
      }
      continue;
    }

    const { node } = frame;
    if (defaultTreeAdapter.isTextNode(node)) {
      if (inTableContainer && HTML_WHITESPACE_ONLY.test(node.value)) continue;
      appendText(node.value);
      continue;
    }
    if (!defaultTreeAdapter.isElementNode(node) || HIDDEN_TAGS.has(node.tagName)) continue;
    if (node.tagName === 'br') {
      if (cellDepth > 0) {
        if (cellChunks.length > 0) cellPendingSpace = true;
      } else if (preDepth > 0) {
        appendRawText('\n');
      } else {
        pendingBreaks += 1;
      }
      continue;
    }

    // HTML parsers read x<y>z as an opening tag. Preserve that exact operand
    // pattern when the tag has no HTML meaning and no matching end tag.
    const location = node.sourceCodeLocation;
    const startTag = location?.startTag;
    if (
      startTag &&
      !location.endTag &&
      html.getTagID(node.tagName) === html.TAG_ID.UNKNOWN &&
      COMPACT_COMPARISON.test(fragment.slice(startTag.startOffset - 1, startTag.endOffset + 1))
    ) {
      appendText(fragment.slice(startTag.startOffset, startTag.endOffset));
    }

    const { tagName } = node;
    const prevInTableContainer = inTableContainer;
    const isCell = CELL_TAGS.has(tagName);
    const isCaption = tagName === 'caption';
    const isRow = tagName === 'tr';
    const isPre = tagName === 'pre';
    const breaks = PARAGRAPH_TAGS.has(tagName) ? 2 : tagName === 'li' ? 1 : 0;

    if (breaks > 0) {
      if (cellDepth > 0) {
        if (cellChunks.length > 0) cellPendingSpace = true;
      } else {
        pendingBreaks = Math.max(pendingBreaks, breaks);
      }
    }

    let exitRow: 'inner' | 'none' | 'top' = 'none';
    if (isRow) {
      if (cellDepth === 0) {
        topRowCells = [];
        exitRow = 'top';
      } else {
        if (cellChunks.length > 0) cellPendingSpace = true;
        innerRowCellCounts.push(0);
        exitRow = 'inner';
      }
    }

    if (isCell) {
      if (cellDepth === 0) {
        cellChunks = [];
        cellPendingSpace = false;
      } else {
        const lastIdx = innerRowCellCounts.length - 1;
        const count = innerRowCellCounts[lastIdx];
        if (count !== undefined) {
          if (count > 0) {
            if (cellChunks.length > 0) cellChunks.push(' ');
            cellChunks.push('|');
            cellPendingSpace = true;
          }
          innerRowCellCounts[lastIdx] = count + 1;
        }
      }
      cellDepth += 1;
      inTableContainer = false;
    } else if (isCaption) {
      if (cellDepth === 0) {
        cellChunks = [];
        cellPendingSpace = false;
      } else if (cellChunks.length > 0) {
        cellPendingSpace = true;
      }
      cellDepth += 1;
      inTableContainer = false;
    } else if (TABLE_CONTAINER_TAGS.has(tagName)) {
      inTableContainer = true;
    }

    if (isPre) preDepth += 1;

    stack.push({
      kind: 'exit',
      breaks,
      exitCaption: isCaption,
      exitCell: isCell,
      exitPre: isPre,
      exitRow,
      prevInTableContainer,
    });
    for (let i = node.childNodes.length - 1; i >= 0; i--) {
      const child = node.childNodes[i];
      if (child) stack.push({ kind: 'node', node: child });
    }
  }

  return chunks.join('');
}
