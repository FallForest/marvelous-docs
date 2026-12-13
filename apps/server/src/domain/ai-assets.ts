import { Buffer } from 'node:buffer'
import { pool } from '../core/db.js'
import { AI_LIMITS, rasterKind, safeImageUrl, type AiImageResult } from '../lib/ai/index.js'

/** The same ceiling `generateImage` applies before a result reaches the client. */
export const AI_ASSET_LIMITS = {
  maxBytes: 15 * 1024 * 1024,
  maxUrlChars: 4_096,
} as const

export function decodeAiImageBytes(value: string): Buffer | null {
  const normalised = value.trim().replace(/\s+/g, '')
  if (!normalised || normalised.length > AI_LIMITS.imageBase64Chars) return null
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalised)) return null
  const data = Buffer.from(normalised, 'base64')
  if (!data.length || data.length > AI_ASSET_LIMITS.maxBytes) return null
  return data
}

/**
 * Persist one generated image for the authenticated owner.
 *
 * Bytes are re-sniffed rather than trusting the provider's MIME label, and a
 * provider URL is re-checked before it is stored. The transcript only ever
 * receives the returned asset id, never the base64 payload.
 *
 * Assets are immutable and are shared freely by message and version branches,
 * so deleting a chat does not delete its assets: another branch, or a version
 * snapshot, may still reference one. Rows left with no reference therefore
 * have the lifetime of their owner/workspace (the foreign keys cascade) and are
 * deliberately not swept automatically; a future maintenance job can remove
 * rows older than a grace period once nothing references them in any chat's
 * `messages` or `versions`.
 */
export async function persistAiImageAsset(input: {
  workspaceId: string
  userId: string
  image: AiImageResult
}, db: Pick<typeof pool, 'query'> = pool): Promise<string | null> {
  let data: Buffer | null = null
  let mimeType: string | null = null
  let url: string | null = null

  if (input.image.base64) {
    const decoded = decodeAiImageBytes(input.image.base64)
    if (!decoded) return null
    const kind = rasterKind(decoded)
    if (!kind) return null
    data = decoded
    mimeType = kind.mimeType
  } else if (input.image.url) {
    const safe = safeImageUrl(input.image.url)
    if (!safe || safe.length > AI_ASSET_LIMITS.maxUrlChars) return null
    url = safe
  } else {
    return null
  }

  const result = await db.query<{ id: string }>(
    `INSERT INTO ai_chat_assets(workspace_id, user_id, mime_type, data, url)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id`,
    [input.workspaceId, input.userId, mimeType, data, url],
  )
  return result.rows[0]?.id ?? null
}

/**
 * True only when every id names an asset owned by this exact user and
 * workspace. A transcript may link any number of branches to one asset, but it
 * may never link somebody else's asset.
 */
export async function assertOwnedAiAssets(input: {
  workspaceId: string
  userId: string
  assetIds: readonly string[]
}): Promise<boolean> {
  const ids = [...new Set(input.assetIds)]
  if (!ids.length) return true
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM ai_chat_assets
     WHERE workspace_id = $1 AND user_id = $2 AND id = ANY($3::uuid[])`,
    [input.workspaceId, input.userId, ids],
  )
  return result.rowCount === ids.length
}

/**
 * One gallery tile: an owned asset, the current turn that first produced it,
 * and the prompt that turn carried.
 */
export type AiImageGalleryItem = {
  image: {
    assetId: string
    mimeType?: string
    url?: string
  }
  chatId: string
  chatTitle: string
  messageId: string
  prompt: string
  createdAt: Date
}

/** One page of the gallery, newest asset first. */
export type AiImageGalleryPage = {
  items: AiImageGalleryItem[]
  nextCursor: string | null
}

/** Tiles returned per request; the query fetches one extra to prove a next page. */
const AI_IMAGE_GALLERY_PAGE_SIZE = 12
const AI_IMAGE_GALLERY_FETCH = AI_IMAGE_GALLERY_PAGE_SIZE + 1
/** A generated image whose turn lost its prompt still needs a label in the grid. */
const AI_IMAGE_GALLERY_FALLBACK_PROMPT = 'AI 插图'

type AiImageGalleryRow = {
  assetId: string
  mimeType: string | null
  url: string | null
  chatId: string
  chatTitle: string
  messageId: string
  prompt: string | null
  createdAt: Date
}

/**
 * The gallery is built from the live transcript only.
 *
 * Assets are shared by messages and every saved version, so a version snapshot
 * can name an asset whose originating turn was later replaced. Scanning
 * `ai_chats.versions` would therefore produce tiles that link to a message no
 * longer present in the chat; the client would open a chat at a message it can
 * never scroll to. Only `messages` is walked, which keeps every returned
 * `messageId` reachable.
 *
 * `jsonb_array_elements` is guarded with `jsonb_typeof` because a legacy row may
 * hold a non-array `messages` document, and the asset link is compared as text
 * so a malformed `image` value (a string, a number, an object without
 * `assetId`) is simply skipped instead of failing the whole page.
 *
 * Deduplication picks the *oldest* originating chat for each asset: an asset
 * imported into one chat and later carried into another still reads as the
 * picture of the turn that produced it. Ties break on chat id and message
 * ordinal so the chosen tile is deterministic.
 */
const AI_IMAGE_GALLERY_SQL = `
  WITH page_anchor AS (
    -- Exactly one row when the caller's cursor is an asset this owner can see;
    -- its timestamp comes from the row itself, never from parsing a string in JS.
    SELECT created_at
    FROM ai_chat_assets
    WHERE $3::uuid IS NOT NULL
      AND id = $3::uuid
      AND workspace_id = $1
      AND user_id = $2
  ),
  gallery AS (
    SELECT DISTINCT ON (asset.id)
      asset.id AS asset_id,
      asset.mime_type,
      asset.url,
      asset.created_at,
      chat.id AS chat_id,
      chat.title AS chat_title,
      message.value->>'id' AS message_id,
      message.value->>'imagePrompt' AS prompt
    FROM ai_chats AS chat
    CROSS JOIN LATERAL jsonb_array_elements(
      CASE WHEN jsonb_typeof(chat.messages) = 'array' THEN chat.messages ELSE '[]'::jsonb END
    ) WITH ORDINALITY AS message(value, ordinal)
    JOIN ai_chat_assets AS asset
      ON asset.id::text = message.value->'image'->>'assetId'
     AND asset.workspace_id = chat.workspace_id
     AND asset.user_id = chat.user_id
    LEFT JOIN page_anchor AS anchor ON TRUE
    WHERE chat.workspace_id = $1
      AND chat.user_id = $2
      AND message.value->>'role' = 'assistant'
      AND message.value->'image'->>'assetId' IS NOT NULL
      AND message.value->>'id' IS NOT NULL
      AND (message.value->>'status' IS NULL OR message.value->>'status' = 'complete')
      AND (asset.gallery_hidden_at IS NOT NULL) = $4::boolean
      AND ($3::uuid IS NULL
        OR (asset.created_at, asset.id) < (anchor.created_at, $3::uuid))
    ORDER BY asset.id, chat.created_at ASC, chat.id ASC, message.ordinal ASC
  )
  SELECT asset_id AS "assetId", mime_type AS "mimeType", url,
         chat_id AS "chatId", chat_title AS "chatTitle",
         message_id AS "messageId", prompt, created_at AS "createdAt"
  FROM gallery
  ORDER BY created_at DESC, asset_id DESC
  LIMIT ${AI_IMAGE_GALLERY_FETCH}
`

/**
 * Newest-first page of every image asset the owner can reach from a live chat.
 *
 * `cursor` is the asset id of the last tile of the previous page. The database
 * resolves it to that owned row's exact `created_at`, so pagination uses the same
 * `(created_at, id)` tuple as the ordering with no loss of precision. A cursor
 * naming a missing or foreign asset yields no anchor row, and the tuple
 * comparison then matches nothing — the caller gets an empty page rather than a
 * peek at somebody else's gallery. `null` means the first page.
 *
 * Only asset metadata leaves this function: MIME label and stored URL, never the
 * stored bytes. That is what lets the list route stay cheap while the asset
 * route streams or thumbnails the pixels on demand.
 *
 * `hidden` selects which side of the visibility switch to read: `false` (the
 * default) lists visible tiles, `true` lists tiles the owner hid from the
 * gallery. The filter is applied to the gallery rows only, never to
 * `page_anchor`, so a cursor minted before an asset was hidden still resolves
 * and the rest of the page keeps working.
 */
export async function listAiImageGallery(input: {
  workspaceId: string
  userId: string
  cursor?: string
  hidden?: boolean
}): Promise<AiImageGalleryPage> {
  const result = await pool.query<AiImageGalleryRow>(AI_IMAGE_GALLERY_SQL, [
    input.workspaceId,
    input.userId,
    input.cursor ?? null,
    input.hidden ?? false,
  ])

  const page = result.rows.slice(0, AI_IMAGE_GALLERY_PAGE_SIZE)
  const items = page.map((row): AiImageGalleryItem => {
    const image: AiImageGalleryItem['image'] = { assetId: row.assetId }
    if (row.mimeType) image.mimeType = row.mimeType
    // Re-check the stored URL here as well: a row written before this rule
    // existed must not turn a redirect into a credential leak.
    const url = row.url ? safeImageUrl(row.url) : null
    if (url) image.url = url
    return {
      image,
      chatId: row.chatId,
      chatTitle: row.chatTitle,
      messageId: row.messageId,
      prompt: row.prompt && row.prompt.trim().length > 0 ? row.prompt : AI_IMAGE_GALLERY_FALLBACK_PROMPT,
      createdAt: row.createdAt,
    }
  })

  // The 13th row only proves there is more; the cursor is the last tile actually
  // returned, so the next page resumes exactly after it.
  const nextCursor = result.rows.length > AI_IMAGE_GALLERY_PAGE_SIZE && page.length > 0
    ? page[page.length - 1]!.assetId
    : null

  return { items, nextCursor }
}

/**
 * Show or hide one owned asset in the gallery.
 *
 * The update matches id, workspace and user together, so an asset belonging to
 * another owner is a miss and never a modification. Hiding stamps
 * `gallery_hidden_at` once — an already hidden asset keeps its original
 * timestamp — while restoring clears it, so both directions are idempotent.
 * Only that column changes: the bytes, the row and every transcript or version
 * that references the asset are untouched.
 *
 * Returns whether a row matched, which lets the route answer a missing or
 * foreign asset with the same 404.
 */
export async function setAiImageGalleryHidden(input: {
  workspaceId: string
  userId: string
  assetId: string
  hidden: boolean
}): Promise<boolean> {
  const result = await pool.query(
    `UPDATE ai_chat_assets
     SET gallery_hidden_at = CASE
       WHEN $4::boolean THEN COALESCE(gallery_hidden_at, now())
       ELSE NULL
     END
     WHERE workspace_id = $1 AND user_id = $2 AND id = $3`,
    [input.workspaceId, input.userId, input.assetId, input.hidden],
  )
  return (result.rowCount ?? 0) > 0
}
