import { Node, mergeAttributes } from '@tiptap/core';
import katex from 'katex';

const MAX_FORMULA = 4096;
const KATEX_OPTIONS = {
  trust: false,
  throwOnError: true,
  strict: 'ignore',
  maxExpand: 256,
  maxSize: 12,
};
const OUTPUTS = new Set(['htmlAndMathml', 'mathml', 'html']);

/**
 * Read one inline formula at `pos`, using the same rules as the chat renderer.
 * Returns null for escaped dollars, price-like text, code, and unfinished input.
 */
export function readInlineMath(source, pos, end = source.length) {
  if (pos >= end) return null;

  const ch = source.charAt(pos);
  let open = '';
  let close = '';
  let display = false;

  if (ch === '\\') {
    const next = source.charAt(pos + 1);
    if (next === '(') { open = '\\('; close = '\\)'; }
    else if (next === '[') { open = '\\['; close = '\\]'; display = true; }
    else return null;
  } else if (ch === '$') {
    if (source.charAt(pos + 1) === '$') return null;
    let slashes = 0;
    for (let i = pos - 1; i >= 0 && source.charAt(i) === '\\'; i--) slashes++;
    if (slashes % 2 === 1) return null;
    open = '$';
    close = '$';
  } else {
    return null;
  }

  const start = pos + open.length;
  if (start >= end) return null;
  const limit = Math.min(end, start + MAX_FORMULA + 1);
  let at = -1;

  for (let i = start; i < limit; i++) {
    const c = source.charAt(i);
    if (c === '\n' || c === '`') break;
    if (c === '\\' && (source.charAt(i + 1) === '(' || source.charAt(i + 1) === '[')) break;
    if (open === '$') {
      if (c === '\\' && source.charAt(i + 1) === '$') { i++; continue; }
      if (c === '$') {
        if (i > start && !/\s/.test(source.charAt(start)) && !/\s/.test(source.charAt(i - 1)) && !/\d/.test(source.charAt(i + 1))) at = i;
        break;
      }
    } else if (c === '\\' && source.charAt(i + 1) === close.charAt(1)) {
      at = i;
      break;
    }
  }

  if (at < 0 || at === start || at - start > MAX_FORMULA) return null;
  return { latex: source.slice(start, at), end: at + close.length, display, delimiter: open };
}

/**
 * Read a display formula starting at `start`. Delimiter lines are matched after
 * trimming, so a formula may be indented by up to three spaces; interior lines
 * are returned verbatim so their indentation stays part of the LaTeX. `end` is
 * exclusive; the returned `endLine` is also exclusive.
 */
export function readBlockMath(lineAt, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start >= end) return null;

  const rawLine = lineAt(start);
  if (typeof rawLine !== 'string') return null;

  const line = rawLine.trim();
  const open = line.startsWith('$$') ? '$$' : line.startsWith('\\[') ? '\\[' : '';
  if (!open) return null;

  const close = open === '$$' ? '$$' : '\\]';
  const rest = line.slice(open.length);
  // A formula at the size bound must still fit in canonical source: the body,
  // both delimiters and the two newlines `formatMath` places around a block.
  // The bound is inclusive so a maximal formula can be reimported.
  const spanLimit = MAX_FORMULA + open.length + close.length + 2;
  let content;
  let endLine;

  if (rest.length > close.length && rest.endsWith(close)) {
    content = rest.slice(0, rest.length - close.length);
    endLine = start + 1;
  } else if (rest.length > 0) {
    return null;
  } else {
    let closing = -1;
    let scanned = line.length;
    for (let next = start + 1; next < end; next++) {
      const text = lineAt(next);
      if (typeof text !== 'string') return null;
      scanned += text.length + 1;
      if (scanned > spanLimit) return null;
      const trimmed = text.trim();
      if (trimmed === close) { closing = next; break; }
      if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) return null;
    }
    if (closing < 0) return null;

    const parts = [];
    for (let k = start + 1; k < closing; k++) {
      const text = lineAt(k);
      if (typeof text !== 'string') return null;
      parts.push(text);
    }
    content = parts.join('\n');
    endLine = closing + 1;
  }

  if (content.length > MAX_FORMULA || !content.trim()) return null;
  return { latex: content, endLine, delimiter: open };
}

/** Render trusted-free KaTeX HTML, or null when the source is invalid. */
export function renderMath(latex, display, output = 'htmlAndMathml') {
  if (typeof latex !== 'string' || latex.length === 0 || latex.length > MAX_FORMULA) return null;
  if (!latex.trim()) return null;
  const kind = OUTPUTS.has(output) ? output : 'htmlAndMathml';
  try {
    return katex.renderToString(latex, { ...KATEX_OPTIONS, displayMode: Boolean(display), output: kind });
  } catch {
    return null;
  }
}

/** Canonical Markdown-ish source for a math node. */
export function formatMath(latex, display) {
  return display ? `\\[\n${latex}\n\\]` : `\\(${latex}\\)`;
}

function createMathNode({ name, mathType, group, inline }) {
  const display = !inline;
  return Node.create({
    name,
    group,
    inline,
    atom: true,
    selectable: true,
    addAttributes() {
      return { latex: { default: '', rendered: false } };
    },
    parseHTML() {
      return [{
        tag: `[data-document-math="${mathType}"]`,
        getAttrs: element => ({ latex: element.getAttribute('data-latex') ?? '' }),
      }];
    },
    renderHTML({ node, HTMLAttributes }) {
      const latex = typeof node.attrs.latex === 'string' ? node.attrs.latex : '';
      return [
        inline ? 'span' : 'div',
        mergeAttributes(HTMLAttributes, { 'data-document-math': mathType, 'data-latex': latex }),
        latex,
      ];
    },
    renderText({ node }) {
      const latex = typeof node.attrs.latex === 'string' ? node.attrs.latex : '';
      return formatMath(latex, display);
    },
  });
}

export const MathInline = createMathNode({ name: 'mathInline', mathType: 'inline', group: 'inline', inline: true });
export const MathBlock = createMathNode({ name: 'mathBlock', mathType: 'block', group: 'block', inline: false });