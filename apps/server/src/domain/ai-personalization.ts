import type { PoolClient } from 'pg'
import { pool } from '../core/db.js'
import { withTransaction } from '../core/transaction.js'
import { AI_LIMITS } from '../lib/ai/index.js'

/**
 * Private AI personalization storage.
 *
 * Every statement filters on both the workspace and the owning user; there is
 * no administrator bypass. The route layer owns validation, while this module
 * is the only place that reads or writes the personalization tables.
 */

export type AiMemory = {
  id: string
  text: string
  createdAt: Date
  automaticSlot?: string | null
  automaticObservedAt?: Date | null
}

export type AiPersonalizationState = {
  instructions: string
  memoryEnabled: boolean
  historyEnabled: boolean
  autoMemoryEnabled: boolean
  /** Internal generation fence; never serialize this from the route. */
  memoryRevision: string
  memories: AiMemory[]
}

export type AiPersonalizationPreferences = Pick<AiPersonalizationState, 'memoryEnabled' | 'historyEnabled'>

type SettingsRow = {
  instructions: string
  memoryEnabled: boolean
  historyEnabled: boolean
  autoMemoryEnabled: boolean
  memoryRevision: string
}

/** The owner's complete state. Missing rows mean the documented defaults. */
export async function loadAiPersonalization(input: {
  workspaceId: string
  userId: string
}): Promise<AiPersonalizationState> {
  const [settings, memories] = await Promise.all([
    pool.query<SettingsRow>(
      `SELECT instructions, memory_enabled AS "memoryEnabled",
              history_enabled AS "historyEnabled",
              automatic_memory_enabled AS "autoMemoryEnabled",
              updated_at::text AS "memoryRevision"
       FROM ai_personalization
       WHERE workspace_id = $1 AND user_id = $2`,
      [input.workspaceId, input.userId],
    ),
    pool.query<AiMemory>(
      `SELECT id, text, created_at AS "createdAt",
              automatic_slot AS "automaticSlot",
              automatic_observed_at AS "automaticObservedAt"
       FROM ai_personalization_memories
       WHERE workspace_id = $1 AND user_id = $2
       ORDER BY coalesce(automatic_observed_at, created_at) DESC, id DESC
       LIMIT $3`,
      [input.workspaceId, input.userId, AI_LIMITS.memories],
    ),
  ])
  const row = settings.rows[0]
  return {
    instructions: row?.instructions ?? '',
    memoryEnabled: row?.memoryEnabled ?? false,
    historyEnabled: row?.historyEnabled ?? false,
    autoMemoryEnabled: row?.autoMemoryEnabled ?? false,
    memoryRevision: row?.memoryRevision ?? '',
    memories: memories.rows,
  }
}

/** Read only the opt-in flags when a scope must never inspect saved memory text. */
export async function loadAiPersonalizationPreferences(input: {
  workspaceId: string
  userId: string
}): Promise<AiPersonalizationPreferences> {
  const result = await pool.query<AiPersonalizationPreferences>(
    `SELECT memory_enabled AS "memoryEnabled",
            history_enabled AS "historyEnabled"
     FROM ai_personalization
     WHERE workspace_id = $1 AND user_id = $2`,
    [input.workspaceId, input.userId],
  )
  const row = result.rows[0]
  return {
    memoryEnabled: row?.memoryEnabled ?? false,
    historyEnabled: row?.historyEnabled ?? false,
  }
}

/** Upsert the settings row, then return the same shape as GET. */
export async function saveAiPersonalization(input: {
  workspaceId: string
  userId: string
  instructions: string
  memoryEnabled: boolean
  historyEnabled?: boolean
  autoMemoryEnabled?: boolean
}): Promise<AiPersonalizationState> {
  await pool.query(
    `INSERT INTO ai_personalization(workspace_id, user_id, instructions, memory_enabled, history_enabled, automatic_memory_enabled)
     VALUES ($1, $2, $3, $4,
       CASE WHEN $4 THEN coalesce($5::boolean, false) ELSE false END,
       CASE WHEN $4 THEN coalesce($6::boolean, false) ELSE false END)
     ON CONFLICT (workspace_id, user_id) DO UPDATE
       SET instructions = EXCLUDED.instructions,
           memory_enabled = EXCLUDED.memory_enabled,
           history_enabled = CASE WHEN EXCLUDED.memory_enabled
             THEN coalesce($5::boolean, ai_personalization.history_enabled)
             ELSE false END,
           automatic_memory_enabled = CASE WHEN EXCLUDED.memory_enabled
             THEN coalesce($6::boolean, ai_personalization.automatic_memory_enabled)
             ELSE false END,
           updated_at = now()`,
    [input.workspaceId, input.userId, input.instructions, input.memoryEnabled,
      input.historyEnabled ?? null, input.autoMemoryEnabled ?? null],
  )
  return loadAiPersonalization(input)
}

type MemoryOwner = { workspaceId: string; userId: string }
type MemoryInput = MemoryOwner & { text: string }

type MemorySave =
  | { outcome: 'saved'; memory: AiMemory }
  | { outcome: 'already-saved' | 'disabled' | 'limit' }

async function lockMemoryOwner(client: PoolClient, input: MemoryOwner) {
  const result = await client.query<Pick<SettingsRow, 'memoryEnabled' | 'autoMemoryEnabled' | 'memoryRevision'>>(
    `SELECT memory_enabled AS "memoryEnabled", automatic_memory_enabled AS "autoMemoryEnabled",
            updated_at::text AS "memoryRevision" FROM ai_personalization
     WHERE workspace_id = $1 AND user_id = $2
     FOR UPDATE`,
    [input.workspaceId, input.userId],
  )
  return result.rows[0]
}

/** Serialize memory additions per account, including the quota and opt-in checks. */
function saveMemory(input: MemoryInput, source: 'settings' | 'conversation'): Promise<MemorySave> {
  const owner = [input.workspaceId, input.userId]
  return withTransaction(async (client): Promise<MemorySave> => {
    if (source === 'settings') {
      await client.query(
        `INSERT INTO ai_personalization(workspace_id, user_id)
         VALUES ($1, $2) ON CONFLICT (workspace_id, user_id) DO NOTHING`,
        owner,
      )
    }
    const settings = await lockMemoryOwner(client, input)
    if (source === 'conversation') {
      if (!settings?.memoryEnabled) return { outcome: 'disabled' }
      const existing = await client.query(
        `SELECT id FROM ai_personalization_memories
         WHERE workspace_id = $1 AND user_id = $2 AND text = $3 LIMIT 1`,
        [...owner, input.text],
      )
      if (existing.rowCount) return { outcome: 'already-saved' }
    }

    const count = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ai_personalization_memories
       WHERE workspace_id = $1 AND user_id = $2`,
      owner,
    )
    if ((count.rows[0]?.count ?? 0) >= AI_LIMITS.memories) return { outcome: 'limit' }

    const inserted = await client.query<AiMemory>(
      `INSERT INTO ai_personalization_memories(workspace_id, user_id, text)
       VALUES ($1, $2, $3)
       RETURNING id, text, created_at AS "createdAt"`,
      [...owner, input.text],
    )
    const memory = inserted.rows[0]
    if (!memory) throw new Error('Inserting a saved memory returned no row.')
    await client.query(
      `UPDATE ai_personalization SET updated_at = now() WHERE workspace_id = $1 AND user_id = $2`,
      owner,
    )
    return { outcome: 'saved', memory }
  })
}

export async function createAiMemory(input: MemoryInput): Promise<AiMemory | null> {
  const result = await saveMemory(input, 'settings')
  return result.outcome === 'saved' ? result.memory : null
}

export async function rememberAiMemory(input: MemoryInput): Promise<MemorySave['outcome']> {
  return (await saveMemory(input, 'conversation')).outcome
}

/** Delete identical copies of one fact, scoped to the account that requested it. */
export function forgetAiMemory(input: MemoryInput): Promise<boolean> {
  return withTransaction(async (client) => {
    if (!await lockMemoryOwner(client, input)) return false
    const result = await client.query(
      `DELETE FROM ai_personalization_memories
       WHERE workspace_id = $1 AND user_id = $2 AND text = $3
       RETURNING id`,
      [input.workspaceId, input.userId, input.text],
    )
    if (result.rowCount) await client.query(
      `UPDATE ai_personalization SET updated_at = now() WHERE workspace_id = $1 AND user_id = $2`,
      [input.workspaceId, input.userId],
    )
    return Boolean(result.rowCount)
  })
}

/** Owner-scoped delete: a foreign id is indistinguishable from a missing id. */
export async function deleteAiMemory(input: {
  workspaceId: string
  userId: string
  memoryId: string
}): Promise<boolean> {
  return withTransaction(async (client) => {
    if (!await lockMemoryOwner(client, input)) return false
    const result = await client.query(
      `DELETE FROM ai_personalization_memories
       WHERE id = $1 AND workspace_id = $2 AND user_id = $3
       RETURNING id`,
      [input.memoryId, input.workspaceId, input.userId],
    )
    if (result.rowCount) await client.query(
      `UPDATE ai_personalization SET updated_at = now() WHERE workspace_id = $1 AND user_id = $2`,
      [input.workspaceId, input.userId],
    )
    return Boolean(result.rowCount)
  })
}

/** Apply an extraction only if its owner opt-in and source revision are current. */
export async function applyAiAutomaticMemories(input: {
  workspaceId: string
  userId: string
  memoryRevision: string
  observedAt: Date
  changes: readonly { slot: string; text: string }[]
}): Promise<number> {
  if (!Number.isFinite(input.observedAt.getTime())) return 0
  const unique = new Set<string>()
  const changes = input.changes.filter(change => {
    const valid = /^[a-z0-9][a-z0-9:_-]{0,63}$/.test(change.slot) &&
      change.text.trim().length > 0 && change.text.trim().length <= AI_LIMITS.memoryChars && !unique.has(change.slot)
    if (valid) unique.add(change.slot)
    return valid
  })
  if (!changes.length) return 0
  return withTransaction(async (client) => {
    const settings = await lockMemoryOwner(client, input)
    if (!settings?.memoryEnabled || !settings.autoMemoryEnabled || settings.memoryRevision !== input.memoryRevision) return 0
    let changed = 0
    for (const item of changes) {
      const current = await client.query<{ text: string; automaticObservedAt: Date | null }>(
        `SELECT text, automatic_observed_at AS "automaticObservedAt"
         FROM ai_personalization_memories
         WHERE workspace_id = $1 AND user_id = $2 AND automatic_slot = $3`,
        [input.workspaceId, input.userId, item.slot],
      )
      const prior = current.rows[0]
      if (prior?.automaticObservedAt && prior.automaticObservedAt.getTime() >= input.observedAt.getTime()) continue
      if (prior) {
        if (prior.text.trim() !== item.text.trim()) changed++
        await client.query(
          `UPDATE ai_personalization_memories SET text = $4, automatic_observed_at = $5
           WHERE workspace_id = $1 AND user_id = $2 AND automatic_slot = $3`,
          [input.workspaceId, input.userId, item.slot, item.text.trim(), input.observedAt],
        )
        continue
      }
      const count = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ai_personalization_memories WHERE workspace_id = $1 AND user_id = $2`,
        [input.workspaceId, input.userId],
      )
      if ((count.rows[0]?.count ?? 0) >= AI_LIMITS.memories) continue
      await client.query(
        `INSERT INTO ai_personalization_memories
         (workspace_id, user_id, text, automatic_slot, automatic_observed_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.workspaceId, input.userId, item.text.trim(), item.slot, input.observedAt],
      )
      changed++
    }
    return changed
  })
}
