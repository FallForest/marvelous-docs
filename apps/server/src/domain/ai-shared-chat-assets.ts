import { Buffer } from 'node:buffer'
import { pool } from '../core/db.js'
import type { AiStoredFile } from '../lib/ai/files.js'

/**
 * Read-only access to attachments shared through an ongoing project chat.
 *
 * A route always tries its owner-scoped loader first. These helpers are the
 * fallback for an id owned by somebody else, and they return a row only when:
 *
 * - the attachment row itself is in the caller's workspace;
 * - an ongoing (not archived) chat in that workspace, authored by the
 *   attachment's owner, references this exact id in its live messages or one of
 *   its retained versions; and
 * - that chat belongs to a project the caller can currently access through
 *   `ai_project_access`.
 *
 * Unassigned chats, archived chats, orphaned rows, another author's chat and a
 * chat in a project the caller cannot access all miss, so a forbidden id and a
 * missing id are indistinguishable. Nothing here writes, and the upload, edit,
 * delete and public-share paths never call these helpers.
 */
export type SharedChatImage = {
  mimeType: string | null
  data: Buffer | null
  url: string | null
}

/**
 * The JSON references are compared as case-insensitive text against the UUID
 * text. Comparing to `asset.id::text` avoids casting untrusted JSON to `uuid`
 * (a malformed value must be skipped, not abort the statement), while the
 * lowercase form still matches ids stored with different case.
 */
const SHARED_IMAGE_SQL = `
  SELECT asset.mime_type AS "mimeType", asset.data, asset.url
  FROM ai_chat_assets AS asset
  WHERE asset.workspace_id = $1
    AND asset.id = $3
    AND EXISTS (
      SELECT 1
      FROM ai_chats AS chat
      WHERE chat.workspace_id = asset.workspace_id
        AND chat.user_id = asset.user_id
        AND chat.project_id IS NOT NULL
        AND NOT chat.archived
        AND EXISTS (
          SELECT 1
          FROM ai_project_access AS access
          WHERE access.project_id = chat.project_id
            AND access.workspace_id = chat.workspace_id
            AND access.user_id = $2
        )
        AND (
          EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(chat.messages) = 'array' THEN chat.messages ELSE '[]'::jsonb END
            ) AS message(value)
            WHERE lower(message.value->'image'->>'assetId') = lower(asset.id::text)
          )
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(chat.versions) = 'array' THEN chat.versions ELSE '[]'::jsonb END
            ) AS version(value)
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(version.value->'messages') = 'array' THEN version.value->'messages' ELSE '[]'::jsonb END
            ) AS message(value)
            WHERE lower(message.value->'image'->>'assetId') = lower(asset.id::text)
          )
        )
    )
`

const SHARED_FILE_SQL = `
  SELECT asset.id, asset.name, asset.mime_type AS "mimeType", asset.size, asset.data
  FROM ai_chat_files AS asset
  WHERE asset.workspace_id = $1
    AND asset.id = $3
    AND EXISTS (
      SELECT 1
      FROM ai_chats AS chat
      WHERE chat.workspace_id = asset.workspace_id
        AND chat.user_id = asset.user_id
        AND chat.project_id IS NOT NULL
        AND NOT chat.archived
        AND EXISTS (
          SELECT 1
          FROM ai_project_access AS access
          WHERE access.project_id = chat.project_id
            AND access.workspace_id = chat.workspace_id
            AND access.user_id = $2
        )
        AND (
          EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(chat.messages) = 'array' THEN chat.messages ELSE '[]'::jsonb END
            ) AS message(value)
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(message.value->'files') = 'array' THEN message.value->'files' ELSE '[]'::jsonb END
            ) AS file(value)
            WHERE lower(file.value->>'id') = lower(asset.id::text)
          )
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              CASE WHEN jsonb_typeof(chat.versions) = 'array' THEN chat.versions ELSE '[]'::jsonb END
            ) AS version(value)
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(version.value->'messages') = 'array' THEN version.value->'messages' ELSE '[]'::jsonb END
            ) AS message(value)
            CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(message.value->'files') = 'array' THEN message.value->'files' ELSE '[]'::jsonb END
            ) AS file(value)
            WHERE lower(file.value->>'id') = lower(asset.id::text)
          )
        )
    )
`

/** One image shared by an ongoing chat in a project the caller can access. */
export async function loadSharedChatImage(input: {
  workspaceId: string
  userId: string
  id: string
}): Promise<SharedChatImage | null> {
  const result = await pool.query<SharedChatImage>(SHARED_IMAGE_SQL, [
    input.workspaceId,
    input.userId,
    input.id,
  ])
  const asset = result.rows[0]
  if (!asset) return null
  if (asset.data && Buffer.isBuffer(asset.data) && asset.mimeType) {
    return { mimeType: asset.mimeType, data: asset.data, url: null }
  }
  if (asset.url) return { mimeType: asset.mimeType, data: null, url: asset.url }
  return null
}

/** One input file shared by an ongoing chat in a project the caller can access. */
export async function loadSharedChatFile(input: {
  workspaceId: string
  userId: string
  id: string
}): Promise<AiStoredFile | null> {
  const result = await pool.query<AiStoredFile>(SHARED_FILE_SQL, [
    input.workspaceId,
    input.userId,
    input.id,
  ])
  const file = result.rows[0]
  if (!file || !Buffer.isBuffer(file.data) || file.data.length !== file.size) return null
  return file
}