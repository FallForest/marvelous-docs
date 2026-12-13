import { Buffer } from 'node:buffer'
import type { AiToolAttachment } from './responses.js'

/**
 * Pure validation and protocol helpers for private AI input files.
 *
 * Database access lives in `domain/ai-files.ts`; this module stays runnable
 * without a pool so the extension/magic-byte rules can be tested directly.
 */

export const AI_FILE_LIMITS = {
  maxBytes: 8 * 1024 * 1024,
  /** Sum of all files attached to one response. */
  maxTotalBytes: 16 * 1024 * 1024,
  maxFilesPerResponse: 4,
  maxNameChars: 255,
  /** 8 MiB of bytes plus base64 expansion, with a little JSON overhead. */
  uploadBodyLimit: 11 * 1024 * 1024,
  maxBase64Chars: Math.ceil((8 * 1024 * 1024) / 3) * 4,
  /** Text files are sent as prompt text, so they get a tighter read ceiling. */
  textContentChars: 60_000,
  textTotalChars: 120_000,
} as const

export const AI_FILE_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'application/pdf',
  'text/plain',
  'text/markdown',
  'text/csv',
  'application/json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
] as const

export type AiFileMimeType = (typeof AI_FILE_MIME_TYPES)[number]

type FileKind = 'png' | 'jpeg' | 'webp' | 'pdf' | 'zip' | 'text'

type FileSpec = { mimeType: AiFileMimeType; kind: FileKind }

const FILE_SPECS: Record<string, FileSpec> = {
  png: { mimeType: 'image/png', kind: 'png' },
  jpg: { mimeType: 'image/jpeg', kind: 'jpeg' },
  jpeg: { mimeType: 'image/jpeg', kind: 'jpeg' },
  webp: { mimeType: 'image/webp', kind: 'webp' },
  pdf: { mimeType: 'application/pdf', kind: 'pdf' },
  txt: { mimeType: 'text/plain', kind: 'text' },
  md: { mimeType: 'text/markdown', kind: 'text' },
  markdown: { mimeType: 'text/markdown', kind: 'text' },
  csv: { mimeType: 'text/csv', kind: 'text' },
  json: { mimeType: 'application/json', kind: 'text' },
  docx: { mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'zip' },
  pptx: { mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'zip' },
  xlsx: { mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'zip' },
}

export type AiStoredFile = {
  id: string
  name: string
  mimeType: AiFileMimeType
  size: number
  data: Buffer
}

export type AiFileMetadata = Omit<AiStoredFile, 'data'>

export type AiOwnedImageSource =
  | { kind: 'base64'; mimeType: string; base64: string }
  | { kind: 'url'; url: string }

function looksLikePng(data: Buffer): boolean {
  return data.length >= 8
    && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47
    && data[4] === 0x0d && data[5] === 0x0a && data[6] === 0x1a && data[7] === 0x0a
}

function looksLikeJpeg(data: Buffer): boolean {
  return data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff
}

function looksLikeWebp(data: Buffer): boolean {
  return data.length >= 12
    && data.subarray(0, 4).toString('ascii') === 'RIFF'
    && data.subarray(8, 12).toString('ascii') === 'WEBP'
}

function looksLikePdf(data: Buffer): boolean {
  return data.length >= 5 && data.subarray(0, 5).toString('ascii') === '%PDF-'
}

/** DOCX/PPTX/XLSX are ZIP containers. The bytes are never unzipped or executed. */
function looksLikeZip(data: Buffer): boolean {
  return data.length >= 4 && data[0] === 0x50 && data[1] === 0x4b && data[2] === 0x03 && data[3] === 0x04
}

function isUtf8Text(data: Buffer): boolean {
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data)
    return true
  } catch {
    return false
  }
}

/** Strip path components and control characters; the database stores a name only. */
export function safeAiFileName(value: string): string | null {
  const base = value.trim().replace(/\\/g, '/').split('/').pop() ?? ''
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '')
    .trim()
  if (!cleaned || cleaned === '.' || cleaned === '..') return null
  return cleaned.slice(0, AI_FILE_LIMITS.maxNameChars)
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * Identify a file by approved extension plus content, never by a client MIME
 * label. Text must be valid UTF-8; every other type must carry its real magic
 * bytes. Office documents are passed through as opaque ZIP bytes.
 */
export function detectAiFileType(name: string, data: Buffer): AiFileMimeType | null {
  const spec: FileSpec | undefined = FILE_SPECS[extensionOf(name)]
  if (!spec || !spec.mimeType || !spec.kind || !data.length || data.length > AI_FILE_LIMITS.maxBytes) return null
  if (spec.kind === 'png' && !looksLikePng(data)) return null
  if (spec.kind === 'jpeg' && !looksLikeJpeg(data)) return null
  if (spec.kind === 'webp' && !looksLikeWebp(data)) return null
  if (spec.kind === 'pdf' && !looksLikePdf(data)) return null
  if (spec.kind === 'zip' && !looksLikeZip(data)) return null
  if (spec.kind === 'text' && !isUtf8Text(data)) return null
  return spec.mimeType
}

/**
 * Decode strict base64. A `data:` wrapper is tolerated for browser convenience,
 * but it is only ever decoded locally; no remote URL is accepted here.
 */
export function decodeAiFileBase64(value: string): Buffer | null {
  const trimmed = value.trim()
  const comma = trimmed.indexOf(',')
  const wrapped = trimmed.startsWith('data:')
  if (wrapped && (comma < 0 || !trimmed.slice(0, comma).toLowerCase().includes(';base64'))) return null
  const payload = wrapped && comma >= 0 ? trimmed.slice(comma + 1) : trimmed
  const normalised = payload.replace(/\s+/g, '')
  if (!normalised || normalised.length > AI_FILE_LIMITS.maxBase64Chars) return null
  if (normalised.length % 4 === 1) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalised)) return null
  const data = Buffer.from(normalised, 'base64')
  if (!data.length || data.length > AI_FILE_LIMITS.maxBytes) return null
  // Reject non-canonical encodings that Buffer.from silently truncated.
  if (data.toString('base64').replace(/=+$/, '') !== normalised.replace(/=+$/, '')) return null
  return data
}

/**
 * Turn one request-carried (`{ id, name, base64 }`) attachment into the same
 * shape a stored file has.
 *
 * Private browser-memory attachments never get an upload row, so their bytes
 * arrive inline and have to be validated by exactly the same rules as an
 * upload: sanitised filename, strict base64, and a type derived from the
 * extension plus real magic bytes (a client MIME label is never consulted).
 * The decoded length is recorded as `size` so an aggregate ceiling can be
 * enforced without decoding twice. Returning null lets every caller answer
 * with one uniform 400 instead of revealing which part of the envelope was
 * wrong. Nothing here touches the database or the network.
 */
export function parseAiInlineFile(input: { id: string; name: string; base64: string }): AiStoredFile | null {
  const name = safeAiFileName(input.name)
  if (!name) return null
  const data = decodeAiFileBase64(input.base64)
  if (!data) return null
  const mimeType = detectAiFileType(name, data)
  if (!mimeType) return null
  return { id: input.id, name, mimeType, size: data.length, data }
}

/**
 * Validate a whole request envelope of inline files in one pass.
 *
 * Each item goes through {@link parseAiInlineFile}, so the single-file rules
 * are never reimplemented here. On top of that the envelope has to fit the
 * response-wide ceilings: at most `maxFilesPerResponse` items, unique ids, and
 * a summed decoded size within `maxTotalBytes`. `size` is the decoded length
 * recorded by the single parser, so nothing is decoded twice and no persistence
 * happens at all. Returning null again collapses every failure mode into one
 * uniform 400 for the caller.
 */
export function parseAiInlineFiles(
  inputs: readonly { id: string; name: string; base64: string }[],
): AiStoredFile[] | null {
  if (inputs.length === 0) return []
  if (inputs.length > AI_FILE_LIMITS.maxFilesPerResponse) return null
  const seenIds = new Set<string>()
  const parsed: AiStoredFile[] = []
  let totalSize = 0
  for (const input of inputs) {
    if (seenIds.has(input.id)) return null
    seenIds.add(input.id)
    const file = parseAiInlineFile(input)
    if (!file) return null
    totalSize += file.size
    if (totalSize > AI_FILE_LIMITS.maxTotalBytes) return null
    parsed.push(file)
  }
  return parsed
}

function isTextMime(mimeType: string): boolean {
  return mimeType.startsWith('text/') || mimeType === 'application/json'
}

/**
 * Convert stored bytes into Responses input parts. Image -> input_image,
 * PDF/office -> input_file, text -> bounded prompt text. No extraction runs.
 */
export function fileToolAttachments(files: readonly AiStoredFile[]): AiToolAttachment[] {
  let textBudget = AI_FILE_LIMITS.textTotalChars
  return files.map((file) => {
    if (file.mimeType.startsWith('image/')) {
      return { kind: 'image', name: file.name, mimeType: file.mimeType, base64: file.data.toString('base64') }
    }
    if (isTextMime(file.mimeType)) {
      const raw = file.data.toString('utf8')
      const allowed = Math.max(0, Math.min(AI_FILE_LIMITS.textContentChars, textBudget))
      const text = raw.slice(0, allowed)
      textBudget -= text.length
      return {
        kind: 'text',
        name: file.name,
        text: '文件名：' + file.name + '\n\n' + text + (raw.length > text.length ? '\n\n[文件内容已截断]' : ''),
      }
    }
    return { kind: 'file', name: file.name, mimeType: file.mimeType, base64: file.data.toString('base64') }
  })
}
