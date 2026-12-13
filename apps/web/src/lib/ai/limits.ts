/**
 * The attachment ceilings one AI turn is measured against.
 *
 * These three numbers are one decision, not three: the composer that accepts a
 * file, the follow-up context the hook rebuilds from stored metadata, and the
 * project source picker all answer the same question, may this turn carry this
 * file? The server re-checks the identical ceilings (`AI_FILE_LIMITS` in
 * apps/server/src/lib/ai/files.ts) and refuses the whole request when a client
 * disagrees, so any drift between the copies only moves the failure later —
 * after the bytes were already read and sent. When the dialog had its own copy
 * that produced the confusing version of the bug: a picker that accepts a file
 * the next surface rejects.
 *
 * Only ceilings the server will re-check belong here. A budget that answers to
 * nobody but its own feature — how many bytes a preview is willing to decode,
 * how much a draft may hold in RAM — stays with the code that owns it, because
 * it is a separate limit that merely happens to share a magnitude today.
 */

/** One attachment. Mirrors `AI_FILE_LIMITS.maxBytes`. */
export const MAX_ATTACHMENT_BYTES = 8 * 1024 * 1024

/** Attachments per turn. Mirrors `AI_FILE_LIMITS.maxFilesPerResponse`. */
export const MAX_ATTACHMENT_FILES = 4

/** Every attachment in one turn, summed. Mirrors `AI_FILE_LIMITS.maxTotalBytes`. */
export const MAX_ATTACHMENT_TOTAL_BYTES = 16 * 1024 * 1024

/** Workspace documents that may be referenced in one assistant turn. */
export const MAX_AI_DOCUMENT_REFS = 4
export const MAX_AI_DOCUMENT_CITATIONS_PER_SOURCE = 6

/** Maximum UTF-16 code units in one assistant reply quote. */
export const MAX_AI_REPLY_QUOTE_CHARS = 3600

/** Normalize a selected assistant reply into bounded, storable reference data. */
export function normalizeAiReplyQuote(value: unknown): { messageId: string; text: string } | undefined {
  if (!value || typeof value !== 'object') return undefined
  const quote = value as { messageId?: unknown; text?: unknown }
  if (typeof quote.messageId !== 'string' || !quote.messageId.trim() || typeof quote.text !== 'string') return undefined
  const text = quote.text.trim().slice(0, MAX_AI_REPLY_QUOTE_CHARS)
  if (!text) return undefined
  return { messageId: quote.messageId, text }
}

/** Normalize request-only workspace document references to the shared ceiling. */
export function normalizeAiDocumentIds(value: readonly string[] | undefined): string[] {
  if (!Array.isArray(value)) return []
  const ids: string[] = []
  for (const id of value) {
    if (typeof id !== 'string' || !id.trim() || ids.includes(id)) continue
    ids.push(id)
    if (ids.length >= MAX_AI_DOCUMENT_REFS) break
  }
  return ids
}

/**
 * One image embedded in a document. Mirrors `MAX_UPLOAD_BYTES` in
 * `apps/server/src/routes/uploads.ts` and nginx's `client_max_body_size`; the
 * assistant's document loader, the editor's paste/drop path and the upload
 * client all measure against this one number.
 */
export const MAX_DOCUMENT_IMAGE_BYTES = 20 * 1024 * 1024
