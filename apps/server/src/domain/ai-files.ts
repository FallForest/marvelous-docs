import { Buffer } from 'node:buffer'
import { pool } from '../core/db.js'
import {
  AI_FILE_LIMITS,
  rasterKind,
  safeImageUrl,
  type AiFileMetadata,
  type AiFileMimeType,
  type AiOwnedImageSource,
  type AiStoredFile,
} from '../lib/ai/index.js'

/**
 * Private AI file persistence.
 *
 * Every statement filters on both the workspace and the owning user; there is
 * no administrator bypass. The pure validation helpers live in
 * `lib/ai/files.ts`, so this module is the only place that touches the table.
 */

/**
 * Persist one already-validated file for the authenticated owner.
 *
 * `db` defaults to the shared pool for the ordinary upload route, but a caller
 * that already owns a transaction (the temporary-chat import) passes its
 * client so the row commits or rolls back with the chat and its images. Only
 * metadata is returned: the bytes never travel back to the caller.
 */
export async function createAiChatFile(input: {
  workspaceId: string
  userId: string
  name: string
  mimeType: AiFileMimeType
  data: Buffer
}, db: Pick<typeof pool, 'query'> = pool): Promise<AiFileMetadata> {
  const result = await db.query<AiFileMetadata>(
    `INSERT INTO ai_chat_files(workspace_id, user_id, name, mime_type, size, data)
     VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, name, mime_type AS "mimeType", size`,
    [input.workspaceId, input.userId, input.name, input.mimeType, input.data.length, input.data],
  )
  return result.rows[0]!
}

/** List only files owned by this exact workspace/user pair. */
export async function listAiChatFiles(input: {
  workspaceId: string
  userId: string
  query: string | null
  cursor: { at: string; id: string } | null
  limit: number
}): Promise<Array<AiFileMetadata & { createdAt: Date; cursorAt: string }>> {
  const literal = input.query === null
    ? null
    : '%' + input.query.replace(/[\\%_]/g, '\\$&') + '%'
  const result = await pool.query<AiFileMetadata & { createdAt: Date; cursorAt: string }>(
    `SELECT id, name, mime_type AS "mimeType", size, created_at AS "createdAt",
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "cursorAt"
     FROM ai_chat_files
     WHERE workspace_id = $1 AND user_id = $2
       AND ($3::text IS NULL OR name ILIKE $3 ESCAPE E'\\\\')
       AND ($4::timestamptz IS NULL OR (created_at, id) < ($4::timestamptz, $5::uuid))
     ORDER BY created_at DESC, id DESC
     LIMIT $6`,
    [input.workspaceId, input.userId, literal, input.cursor?.at ?? null, input.cursor?.id ?? null, input.limit],
  )
  return result.rows
}

/**
 * Load at most four owned files for one response and enforce the aggregate
 * ceiling. Returning null lets the route answer with one uniform 400 rather
 * than revealing whether an id exists in another account.
 */
export async function loadAiChatFiles(input: {
  workspaceId: string
  userId: string
  fileIds: readonly string[]
}): Promise<AiStoredFile[] | null> {
  const ids = [...new Set(input.fileIds)]
  if (ids.length > AI_FILE_LIMITS.maxFilesPerResponse) return null
  if (!ids.length) return []
  const result = await pool.query<AiStoredFile>(
    `SELECT id, name, mime_type AS "mimeType", size, data
     FROM ai_chat_files
     WHERE workspace_id = $1 AND user_id = $2 AND id = ANY($3::uuid[])`,
    [input.workspaceId, input.userId, ids],
  )
  if (result.rowCount !== ids.length) return null

  const byId = new Map(result.rows.map((row) => [row.id, row]))
  const files: AiStoredFile[] = []
  let total = 0
  for (const id of ids) {
    const file = byId.get(id)
    if (!file) return null
    if (file.size < 1 || file.size > AI_FILE_LIMITS.maxBytes) return null
    if (!Buffer.isBuffer(file.data) || file.data.length !== file.size) return null
    total += file.size
    if (total > AI_FILE_LIMITS.maxTotalBytes) return null
    files.push(file)
  }
  return files
}

/** History only needs to prove that every referenced id belongs to the owner. */
export async function assertOwnedAiChatFiles(input: {
  workspaceId: string
  userId: string
  fileIds: readonly string[]
}): Promise<boolean> {
  const ids = [...new Set(input.fileIds)]
  if (!ids.length) return true
  const result = await pool.query<{ id: string }>(
    `SELECT id FROM ai_chat_files
     WHERE workspace_id = $1 AND user_id = $2 AND id = ANY($3::uuid[])`,
    [input.workspaceId, input.userId, ids],
  )
  return result.rowCount === ids.length
}

/** One owned image for `/ai/respond` editing. The server never fetches its URL. */
export async function loadOwnedAiChatAsset(input: {
  workspaceId: string
  userId: string
  assetId: string
}): Promise<AiOwnedImageSource | null> {
  const result = await pool.query<{ mimeType: string | null; data: Buffer | null; url: string | null }>(
    `SELECT mime_type AS "mimeType", data, url FROM ai_chat_assets
     WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
    [input.assetId, input.workspaceId, input.userId],
  )
  const asset = result.rows[0]
  if (!asset) return null
  if (asset.data && Buffer.isBuffer(asset.data)) {
    const kind = rasterKind(asset.data)
    if (!kind) return null
    return { kind: 'base64', mimeType: kind.mimeType, base64: asset.data.toString('base64') }
  }
  if (asset.url) {
    const safe = safeImageUrl(asset.url)
    if (!safe) return null
    return { kind: 'url', url: safe }
  }
  return null
}

/** One file for the download route; ownership is part of the statement. */
export async function loadAiChatFile(input: {
  workspaceId: string
  userId: string
  fileId: string
}): Promise<AiStoredFile | null> {
  const result = await pool.query<AiStoredFile>(
    `SELECT id, name, mime_type AS "mimeType", size, data
     FROM ai_chat_files
     WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
    [input.fileId, input.workspaceId, input.userId],
  )
  const file = result.rows[0]
  if (!file || !Buffer.isBuffer(file.data)) return null
  if (file.size < 1 || file.size > AI_FILE_LIMITS.maxBytes || file.data.length !== file.size) return null
  return file
}
