export type AiOutlineEntry = {
  messageIndex: number;
  label: string;
};

type Role = 'user' | 'assistant';
type Status = 'streaming' | 'complete' | 'error' | 'stopped';

type OutlineMessage = {
  role: Role;
  content: string;
  status?: Status;
  image?: unknown;
  imagePrompt?: string;
  files?: readonly { name: string }[];
};

const MIN_USABLE_REPLIES = 6;
const MAX_NORMALIZE_CHARS = 400;
const MAX_LABEL_CODE_POINTS = 64;
const ELLIPSIS = '…';
const FALLBACK_IMAGE_LABEL = '生成的插图';

/** Trim, strip control chars, and collapse internal whitespace. Bounded to the first 400 chars. */
function normalize(raw: string): string {
  const text = typeof raw === 'string' ? raw : '';
  const head = text.length > MAX_NORMALIZE_CHARS ? text.slice(0, MAX_NORMALIZE_CHARS) : text;
  return head
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** First meaningful (non-empty after normalization) line of a block of text. */
function firstMeaningfulLine(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return '';
  const head = raw.length > MAX_NORMALIZE_CHARS ? raw.slice(0, MAX_NORMALIZE_CHARS) : raw;
  for (const line of head.split(/\r\n|[\r\n\u2028\u2029]/)) {
    const normalized = normalize(line);
    if (normalized) return normalized;
  }
  return '';
}

/** Crop to ~64 Unicode code points, appending an ellipsis when cropped. */
function cropLabel(value: string): string {
  const codePoints = Array.from(value);
  if (codePoints.length <= MAX_LABEL_CODE_POINTS) return value;
  const kept = codePoints.slice(0, MAX_LABEL_CODE_POINTS - 1).join('').trimEnd();
  return `${kept}${ELLIPSIS}`;
}

/** True when the whole text contains a non-whitespace character (not just the first 400). */
function hasText(content: string): boolean {
  const text = typeof content === 'string' ? content : '';
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim().length > 0;
}

function hasImage(message: OutlineMessage): boolean {
  return message.image != null;
}

function firstAttachmentName(message: OutlineMessage): string {
  const files = message.files;
  if (!files) return '';
  for (const file of files) {
    const name = normalize(String(file?.name ?? ''));
    if (name) return name;
  }
  return '';
}

/** A usable answer: assistant, not still streaming, and not an empty shell. */
function isUsableReply(message: OutlineMessage): boolean {
  return (
    message.role === 'assistant' &&
    message.status !== 'streaming' &&
    message.status !== 'error' &&
    (hasText(message.content) || hasImage(message))
  );
}

function labelFor(message: OutlineMessage, index: number, prompt: string): string {
  if (prompt) return cropLabel(prompt);
  if (hasImage(message)) {
    const imagePrompt = normalize(String(message.imagePrompt ?? ''));
    return cropLabel(imagePrompt || FALLBACK_IMAGE_LABEL);
  }
  const assistantLine = firstMeaningfulLine(message.content);
  if (assistantLine) return cropLabel(assistantLine);
  return `第 ${index} 条回复`;
}

export function buildConversationOutline(messages: readonly OutlineMessage[]): AiOutlineEntry[] {
  const entries: AiOutlineEntry[] = [];
  let latestPrompt = '';
  let ordinal = 0;

  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message) continue;
    if (message.role === 'user') {
      latestPrompt = firstMeaningfulLine(message.content) || firstAttachmentName(message);
      continue;
    }
    if (!isUsableReply(message)) continue;
    ordinal += 1;
    entries.push({ messageIndex: index, label: labelFor(message, ordinal, latestPrompt) });
  }

  return entries.length < MIN_USABLE_REPLIES ? [] : entries;
}
