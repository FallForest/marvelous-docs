import { formatMath } from '@marvelous-docs/document-math';
import type { DocJson } from '../types';
import type { AiDocumentSource, AiImage } from './types';
import type { AiWebSource } from './citations';

export type AiWritingDraft = {
  title: string;
  content: DocJson;
  history?: AiWritingDraftVersion[];
};

export type AiWritingDraftVersion = {
  id: string;
  createdAt: string;
  title: string;
  content: DocJson;
};

/**
 * One assistant reply handed to the shell as a NEW document.
 *
 * Text may still be raw Markdown or already-structured editor content; the
 * shell converts and sanitizes it before the create call. A generated picture
 * is saved as a native image node, never as Markdown or HTML, so the upload
 * path and the alt text stay the same as everywhere else in a document.
 *
 * `AiWritingDraft` is a structural subtype of the text arm, so an existing
 * writing dialog can keep handing over its structured draft unchanged.
 */
export type AiDocumentSave =
  | { title: string; content: AiAssistantDocumentContent }
  | { image: AiImage; prompt: string };

export type AiAssistantDocumentContent = string | DocJson | {
  content: string | DocJson;
  documentSources?: readonly AiDocumentSource[];
  webSources?: readonly AiWebSource[];
};

const FALLBACK_TITLE = 'AI 稿件';
const MAX_TITLE_CODE_POINTS = 80;

const CONTEXT_HEADER = '【用户修订的当前稿件】';

export const MAX_WRITING_DRAFT_CHARS = 240_000;
export const MAX_WRITING_DRAFT_VERSIONS = 5;

function isDocJson(value: unknown): value is DocJson {
  if (!isJsonObject(value) || value.schemaVersion !== 1 || !isJsonObject(value.doc)) return false;
  try {
    return JSON.stringify(value).length <= MAX_WRITING_DRAFT_CHARS;
  } catch {
    return false;
  }
}

function sameWritingContent(left: Pick<AiWritingDraft, 'title' | 'content'>, right: Pick<AiWritingDraft, 'title' | 'content'>): boolean {
  try {
    return left.title === right.title && JSON.stringify(left.content) === JSON.stringify(right.content);
  } catch {
    return false;
  }
}

function isRevisionTime(value: string): boolean {
  return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)
    && Number.isFinite(Date.parse(value));
}

/** Retain only valid, bounded private snapshots that fit the current draft budget. */
export function normalizeWritingDraftHistory(draft: AiWritingDraft): AiWritingDraftVersion[] {
  const source = draft.history;
  if (!Array.isArray(source) || !isDocJson(draft.content)) return [];
  const history: AiWritingDraftVersion[] = [];
  const seenIds = new Set<string>();
  for (const value of source) {
    if (!isJsonObject(value)
      || typeof value.id !== 'string' || !value.id.trim() || value.id.length > 128
      || typeof value.createdAt !== 'string' || !isRevisionTime(value.createdAt)
      || typeof value.title !== 'string' || value.title.length > 500
      || !isDocJson(value.content)
      || seenIds.has(value.id)) continue;
    const version: AiWritingDraftVersion = { id: value.id, createdAt: value.createdAt, title: value.title, content: value.content };
    const last = history[history.length - 1];
    if (sameWritingContent(version, draft)
      || (last && (sameWritingContent(version, last) || Date.parse(version.createdAt) < Date.parse(last.createdAt)))) continue;
    seenIds.add(version.id);
    history.push(version);
    if (history.length > MAX_WRITING_DRAFT_VERSIONS) history.shift();
  }
  let remaining = MAX_WRITING_DRAFT_CHARS - JSON.stringify(draft.content).length;
  for (let index = history.length - 1; index >= 0; index--) {
    const version = history[index];
    remaining -= version.title.length + JSON.stringify(version.content).length;
    if (remaining < 0) return history.slice(index + 1);
  }
  return history;
}

/** Append the previous draft when its title or document body changes. */
export function appendWritingDraftVersion(
  draft: AiWritingDraft,
  previous: AiWritingDraft,
  id: string,
  createdAt: string,
): AiWritingDraft {
  const history = normalizeWritingDraftHistory(draft);
  const safeId = id.trim().slice(0, 128);
  if (!safeId || !isRevisionTime(createdAt)) return { ...draft, history };
  const last = history[history.length - 1];
  const recordedAt = last && Date.parse(last.createdAt) > Date.parse(createdAt) ? last.createdAt : createdAt;
  const candidate = { id: safeId, createdAt: recordedAt, title: previous.title, content: previous.content };
  return { ...draft, history: normalizeWritingDraftHistory({ ...draft, history: [...history, candidate] }) };
}

/** Exact title and editor JSON comparison, independent of attached history. */
export function sameWritingDraft(left: AiWritingDraft, right: AiWritingDraft): boolean {
  return sameWritingContent(left, right);
}

type ContextFrame = { node: unknown; inline: boolean };

const BLOCK_NODE_TYPES = new Set([
  'doc',
  'paragraph',
  'heading',
  'blockquote',
  'bulletList',
  'orderedList',
  'listItem',
  'codeBlock',
  'table',
  'tableRow',
  'horizontalRule',
  'mathBlock',
]);

const CELL_NODE_TYPES = new Set(['tableCell', 'tableHeader']);

const ATX_HEADING_PATTERN = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const FENCE_START_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const FENCE_END_PATTERN = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

type JsonObject = Record<string, unknown>;
type Fence = { character: string; length: number };

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function emptyDoc(): DocJson {
  return { schemaVersion: 1, doc: { type: 'doc', content: [] } };
}

function headingText(line: string): string | null {
  const match = ATX_HEADING_PATTERN.exec(line);
  if (!match) return null;

  const text = (match[2] ?? '')
    .replace(/(?:^|[ \t]+)#+[ \t]*$/, '')
    .trim();

  return text.length > 0 ? text : null;
}

function openingFence(line: string): Fence | null {
  const match = FENCE_START_PATTERN.exec(line);
  if (!match) return null;

  const marker = match[1];
  if (marker[0] === '`' && match[2].includes('`')) return null;

  return { character: marker[0], length: marker.length };
}

function closesFence(line: string, fence: Fence): boolean {
  const match = FENCE_END_PATTERN.exec(line);
  return (
    match !== null &&
    match[1][0] === fence.character &&
    match[1].length >= fence.length
  );
}

export function draftTitle(markdown: string): string {
  if (typeof markdown !== 'string' || markdown.length === 0) {
    return FALLBACK_TITLE;
  }

  let fence: Fence | null = null;

  for (const line of markdown.split(/\r\n|\r|\n/)) {
    if (fence !== null) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }

    const nextFence = openingFence(line);
    if (nextFence !== null) {
      fence = nextFence;
      continue;
    }

    const title = headingText(line);
    if (title !== null) {
      return Array.from(title).slice(0, MAX_TITLE_CODE_POINTS).join('');
    }
  }

  return FALLBACK_TITLE;
}

function imageAltText(node: JsonObject): string | null {
  if (!isJsonObject(node.attrs)) return null;

  const alt = node.attrs.alt;
  if (typeof alt !== 'string') return null;

  const text = alt.trim();
  return text.length > 0 ? text : null;
}

function transformNode(value: unknown): unknown {
  if (!isJsonObject(value)) return value;

  if (value.type === 'image') {
    const alt = imageAltText(value);
    return alt === null
      ? { type: 'paragraph' }
      : { type: 'paragraph', content: [{ type: 'text', text: alt }] };
  }

  if (!Array.isArray(value.content)) return value;

  return { ...value, content: value.content.map(transformNode) };
}

export function sanitizeWritingContent(content: DocJson): DocJson {
  const source: unknown = content;
  const doc = isJsonObject(source) ? transformNode(source.doc) : undefined;

  return { schemaVersion: 1, doc: isJsonObject(doc) ? doc : emptyDoc().doc };
}

function truncateContext(text: string, limit: number): string {
  if (text.length <= limit) return text;
  if (limit <= 0) return '';

  const code = text.charCodeAt(limit - 1);
  const endsWithHighSurrogate = code >= 0xd800 && code <= 0xdbff;

  return text.slice(0, endsWithHighSurrogate ? limit - 1 : limit);
}

function appendContextText(out: string, text: string, limit: number): string {
  const remaining = limit - out.length;
  if (remaining <= 0 || text.length === 0) return out;

  return out + truncateContext(text, remaining);
}

function draftBodyText(doc: unknown, limit: number): string {
  const stack: ContextFrame[] = [{ node: doc, inline: false }];
  let out = '';
  let cellPending = false;

  while (stack.length > 0 && out.length < limit) {
    const frame = stack.pop() as ContextFrame;
    const node = frame.node;
    if (!isJsonObject(node)) continue;

    const type = typeof node.type === 'string' ? node.type : '';

    if (type === 'hardBreak') {
      cellPending = false;
      out = appendContextText(out, '\n', limit);
      continue;
    }

    if (type === 'text') {
      if (typeof node.text === 'string') {
        out = appendContextText(out, node.text, limit);
      }
      continue;
    }

    const isBlock = BLOCK_NODE_TYPES.has(type);
    const isCell = CELL_NODE_TYPES.has(type);

    if (isCell) {
      if (cellPending) out = appendContextText(out, ' | ', limit);
      cellPending = true;
    } else if (isBlock && !frame.inline) {
      cellPending = false;
      if (out.length > 0 && !out.endsWith('\n')) {
        out = appendContextText(out, '\n', limit);
      }
    }

    if (type === 'mathInline' || type === 'mathBlock') {
      const latex = isJsonObject(node.attrs) ? node.attrs.latex : undefined;
      if (typeof latex === 'string') {
        out = appendContextText(out, formatMath(latex, type === 'mathBlock'), limit);
      }
      continue;
    }

    if (!Array.isArray(node.content)) continue;

    const childInline = frame.inline || (!isBlock && !isCell);
    for (let index = node.content.length - 1; index >= 0; index -= 1) {
      stack.push({ node: node.content[index], inline: childInline });
    }
  }

  return out;
}

export function writingDraftContext(draft: AiWritingDraft, limit: number): string {
  const cap = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  if (cap === 0) return '';

  const title = typeof draft?.title === 'string' ? draft.title.trim() : '';

  let out = CONTEXT_HEADER;
  if (title.length > 0) out += `\n${title}`;

  const remaining = cap - out.length;
  if (remaining <= 0) return truncateContext(out, cap);

  const body = draftBodyText(draft?.content?.doc, remaining);
  if (body.length > 0) out += `\n${body}`;

  return truncateContext(out, cap);
}
