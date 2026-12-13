/**
 * Tiptap JSON -> a standalone, fully escaped HTML document.
 *
 * Used for exports and printing. Styling is inlined because the result leaves
 * the app: it is opened from disk, mailed, or rasterised into a PDF by the
 * client.
 */
import { renderMath } from '@marvelous-docs/document-math'
import { documentNodeFrom, nodeText, orderedListStart, type TiptapMark, type TiptapNode } from './nodes.js'

/** Escapes text for HTML text and attribute contexts. */
export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeHref(value: string): string {
  const href = value.trim();
  if (!href) return '#';
  if (/^(https?:|mailto:|tel:|#|\/|\.\/|\.\.\/|\?)/i.test(href)) return href;
  if (/^[a-z][a-z0-9+.-]*:/i.test(href)) return '#';
  return href;
}

function safeColor(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  return /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value) ? value : null;
}

/**
 * Inline style for a block's attributes: text alignment, and indentation.
 *
 * Both live on the node rather than in a container, so the export has to render them
 * or a document loses its shape on the way out. Indentation is a `padding-inline-start`
 * in `em`, matching the editor's rule - a margin would collapse through the container
 * edge in some renderers and the first indented paragraph would sit flush.
 */
const INDENT_STEP_EM = 1.6

function blockStyle(node: TiptapNode): string {
  const declarations: string[] = []
  const align = node.attrs?.textAlign
  if (align === 'center' || align === 'right' || align === 'justify') declarations.push('text-align:' + align)
  const indent = Number(node.attrs?.indent ?? 0)
  if (Number.isFinite(indent) && indent > 0) declarations.push('padding-inline-start:' + (indent * INDENT_STEP_EM).toFixed(1) + 'em')
  return declarations.length ? ' style="' + declarations.join(';') + '"' : ''
}

function renderHtmlMarks(value: string, marks: TiptapMark[]): string {
  const has = (type: string) => marks.find(mark => mark.type === type);
  if (has('code')) value = '<code>' + value + '</code>';
  if (has('bold')) value = '<strong>' + value + '</strong>';
  if (has('italic')) value = '<em>' + value + '</em>';
  if (has('strike')) value = '<s>' + value + '</s>';
  if (has('underline')) value = '<u>' + value + '</u>';
  const highlight = has('highlight');
  if (highlight) {
    const color = safeColor(highlight.attrs?.color);
    value = color ? '<mark style="background-color: ' + color + '">' + value + '</mark>' : '<mark>' + value + '</mark>';
  }
  const style = has('textStyle');
  if (style) {
    const color = safeColor(style.attrs?.color);
    if (color) value = '<span style="color: ' + color + '">' + value + '</span>';
  }
  const link = has('link');
  if (link) {
    const href = escapeHtml(safeHref(String(link.attrs?.href ?? '')));
    value = '<a href="' + href + '" rel="noopener noreferrer" target="_blank">' + value + '</a>';
  }
  return value;
}

function renderHtmlTextNode(node: TiptapNode): string {
  const text = node.text ?? '';
  if (!text) return '';
  return renderHtmlMarks(escapeHtml(text), node.marks ?? []);
}

/**
 * Math for exports and print: native MathML from the shared renderer, inside the
 * span/div the browser's PDF preprocessor looks for. A formula KaTeX rejects
 * falls back to its escaped source; nothing from the LaTeX reaches a tag or an
 * attribute unescaped.
 */
function renderHtmlMath(latex: string, display: boolean): string {
  const source = escapeHtml(latex);
  const body = renderMath(latex, display, 'mathml') ?? source;
  if (display) {
    return '<div class="ai-math-display" data-document-math="block" data-latex="' + source + '">' + body + '</div>';
  }
  return '<span class="ai-math-inline" data-document-math="inline" data-latex="' + source + '">' + body + '</span>';
}

function renderHtmlInline(nodes: TiptapNode[] | undefined): string {
  if (!nodes) return '';
  return nodes.map(node => {
    if (node.type === 'hardBreak') return '<br>';
    if (node.type === 'text') return renderHtmlTextNode(node);
    if (node.type === 'mathInline') {
      const latex = typeof node.attrs?.latex === 'string' ? node.attrs.latex : '';
      return renderHtmlMarks(renderHtmlMath(latex, false), node.marks ?? []);
    }
    return renderHtmlInline(node.content);
  }).join('');
}

function tableSpanAttribute(name: 'colspan' | 'rowspan', value: unknown, max: number): string {
  // Native cells use a count of at least one. Do not turn malformed zero
  // into HTML's special rowspan=0 (span to the end of the row group).
  return typeof value === 'number' && Number.isInteger(value) && value > 1 && value <= max
    ? ' ' + name + '="' + value + '"'
    : '';
}

function headingLevel(node: TiptapNode): number {
  return Math.min(6, Math.max(1, Number(node.attrs?.level ?? 1) || 1));
}

function renderHtmlBlock(node: TiptapNode): string {
  switch (node.type) {
    case 'paragraph': {
      const inner = renderHtmlInline(node.content);
      return '<p' + blockStyle(node) + '>' + inner + '</p>';
    }
    case 'heading': {
      const level = headingLevel(node);
      return '<h' + level + blockStyle(node) + '>' + renderHtmlInline(node.content) + '</h' + level + '>';
    }
    case 'image': {
      const src = typeof node.attrs?.src === 'string' ? safeHref(node.attrs.src) : '';
      if (!src) return '';
      const alt = escapeHtml(String(node.attrs?.alt ?? ''));
      return '<img src="' + escapeHtml(src) + '" alt="' + alt + '" style="max-width:100%;height:auto">';
    }
    case 'blockquote':
      return '<blockquote>' + renderHtmlBlocks(node.content ?? []) + '</blockquote>';
    case 'mathBlock': {
      const latex = typeof node.attrs?.latex === 'string' ? node.attrs.latex : '';
      return renderHtmlMath(latex, true);
    }
    case 'codeBlock': {
      const language = typeof node.attrs?.language === 'string' ? node.attrs.language : '';
      const className = language ? ' class="language-' + escapeHtml(language) + '"' : '';
      return '<pre><code' + className + '>' + escapeHtml(nodeText(node)) + '</code></pre>';
    }
    case 'bulletList':
      return '<ul>' + renderHtmlBlocks(node.content ?? []) + '</ul>';
    case 'orderedList': {
      const start = orderedListStart(node);
      return '<ol' + (start !== 1 ? ' start="' + start + '"' : '') + '>' + renderHtmlBlocks(node.content ?? []) + '</ol>';
    }
    case 'listItem':
      return '<li>' + renderHtmlBlocks(node.content ?? []) + '</li>';
    case 'taskList':
      return '<ul class="task-list">' + renderHtmlBlocks(node.content ?? []) + '</ul>';
    case 'taskItem': {
      const checked = node.attrs?.checked === true;
      return '<li class="task-item"><input type="checkbox" disabled' + (checked ? ' checked' : '') + '>'
        + '<div class="task-body">' + renderHtmlBlocks(node.content ?? []) + '</div></li>';
    }
    case 'horizontalRule':
      return '<hr>';
    case 'table':
      return '<table>' + renderHtmlBlocks(node.content ?? []) + '</table>';
    case 'tableRow':
      return '<tr>' + renderHtmlBlocks(node.content ?? []) + '</tr>';
    case 'tableHeader':
    case 'tableCell': {
      const tag = node.type === 'tableHeader' ? 'th' : 'td';
      const spans = tableSpanAttribute('colspan', node.attrs?.colspan, 1000)
        + tableSpanAttribute('rowspan', node.attrs?.rowspan, 65534);
      return '<' + tag + spans + '>' + renderHtmlBlocks(node.content ?? []) + '</' + tag + '>';
    }
    default:
      if (typeof node.text === 'string') return escapeHtml(node.text);
      return renderHtmlBlocks(node.content ?? []);
  }
}

function renderHtmlBlocks(nodes: TiptapNode[]): string {
  return nodes.map(node => renderHtmlBlock(node)).join('');
}

const STANDALONE_STYLES = [
  'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;line-height:1.6;color:#1f2329;margin:0;padding:2.5rem 1.5rem;}',
  'article{max-width:46rem;margin:0 auto;}',
  'h1,h2,h3,h4,h5,h6{line-height:1.25;}',
  '.document-title{margin:0 0 .75em;font-size:clamp(1.8rem,4vw,2.35rem);overflow-wrap:anywhere;}',
  'table{border-collapse:collapse;width:100%;}',
  'th,td{border:1px solid #dee0e3;padding:.4rem .6rem;text-align:left;vertical-align:top;}',
  'th{background:#f3f5f7;font-weight:700;}',
  'th>p,td>p{margin:0;}th>p+p,td>p+p{margin-top:.5em;}',
  'code{background:#f2f3f5;border-radius:4px;padding:.1rem .3rem;font-size:.9em;}',
  'pre{background:#f5f6f7;border-radius:6px;padding:1rem;overflow:auto;}pre code{background:none;padding:0;}',
  'blockquote{margin:1rem 0;padding-left:1rem;border-left:3px solid #dee0e3;color:#646a73;}',
  'ul.task-list{list-style:none;padding:0;margin:.75em 0;}',
  '.task-item{display:grid;grid-template-columns:1em minmax(0,1fr);gap:.6em;align-items:start;margin:.35em 0;}',
  '.task-item>input{font:inherit;inline-size:1em;block-size:1em;margin:.3em 0 0;}',
  '.task-body{min-width:0;overflow-wrap:anywhere;}',
  '.task-body>:first-child{margin-top:0;}.task-body>:last-child{margin-bottom:0;}',
  '.task-body>ul.task-list{margin:.35em 0 0;}',
  'hr{border:none;border-top:1px solid #dee0e3;margin:2rem 0;}',
  '.ai-math-inline{display:inline-block;vertical-align:middle;}.ai-math-display{display:block;text-align:center;margin:1rem 0;}',
  // On paper nothing can scroll. Let long words, code and table contents
  // reflow instead of printing only the part visible in a scrollport.
  '@media print{',
  'body{padding:0;}article{max-width:none;overflow-wrap:anywhere;}',
  'pre{white-space:pre-wrap;overflow:visible;}table{table-layout:fixed;}',
  'h1,h2,h3{break-after:avoid;}tr{break-inside:avoid;}',
  '}',
].join('\n');

function comparableTitle(value: string): string {
  return value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLowerCase();
}

function hasMatchingBodyTitle(content: TiptapNode[], title: string): boolean {
  const key = comparableTitle(title);
  return content.some(node => {
    if (node.type !== 'heading' || headingLevel(node) !== 1) return false;
    const words = (node.content ?? []).map(child => child.type === 'hardBreak' ? ' ' : nodeText(child)).join('');
    return comparableTitle(words) === key;
  });
}

export type HtmlOptions = { title?: string };

/** Renders a complete, fully escaped HTML document for printing or pasting. */
export function tiptapToHtml(docJson: unknown, options: HtmlOptions = {}): string {
  const document = documentNodeFrom(docJson);
  const explicitTitle = options.title?.trim() ?? '';
  const title = escapeHtml(explicitTitle || 'Document');
  const visibleTitle = explicitTitle && !hasMatchingBodyTitle(document.content, explicitTitle)
    ? '<h1 class="document-title">' + title + '</h1>'
    : '';
  const body = visibleTitle + renderHtmlBlocks(document.content);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    '<title>' + title + '</title>',
    '<style>' + STANDALONE_STYLES + '</style>',
    '</head>',
    '<body>',
    '<article>',
    body,
    '</article>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}
