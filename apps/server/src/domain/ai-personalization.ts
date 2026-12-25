import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { pool } from '../core/db.js'
import { withTransaction } from '../core/transaction.js'
import {
  AI_LIMITS,
  SINGLE_VALUE_ACCOUNT_SLOTS,
  type AppliedMemoryChange,
  type MemorySyncOp,
} from '../lib/ai/index.js'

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
  pinned: boolean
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
      `SELECT id, text, pinned, created_at AS "createdAt",
              automatic_slot AS "automaticSlot",
              automatic_observed_at AS "automaticObservedAt"
       FROM ai_personalization_memories
       WHERE workspace_id = $1 AND user_id = $2
       ORDER BY pinned DESC, coalesce(automatic_observed_at, created_at) DESC, id DESC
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

/** Read only the memory/auto-memory opt-in flags without touching saved memory text. */
export async function loadAiAutoMemoryOptIn(input: {
  workspaceId: string
  userId: string
}): Promise<{ memoryEnabled: boolean; autoMemoryEnabled: boolean }> {
  const result = await pool.query<{ memoryEnabled: boolean; autoMemoryEnabled: boolean }>(
    `SELECT memory_enabled AS "memoryEnabled",
            automatic_memory_enabled AS "autoMemoryEnabled"
     FROM ai_personalization
     WHERE workspace_id = $1 AND user_id = $2`,
    [input.workspaceId, input.userId],
  )
  const row = result.rows[0]
  return {
    memoryEnabled: row?.memoryEnabled ?? false,
    autoMemoryEnabled: row?.autoMemoryEnabled ?? false,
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
       RETURNING id, text, pinned, created_at AS "createdAt"`,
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

/** Owner-scoped update: edit text and/or pin state while fencing stale extractions. */
export async function updateAiMemory(input: {
  workspaceId: string
  userId: string
  memoryId: string
  text?: string
  pinned?: boolean
}): Promise<AiMemory | null> {
  const nextText = input.text !== undefined ? input.text.trim() : undefined
  if (nextText === undefined && input.pinned === undefined) return null
  return withTransaction(async (client) => {
    if (!await lockMemoryOwner(client, input)) return null
    const existing = await client.query<AiMemory>(
      `SELECT id, text, pinned, created_at AS "createdAt",
              automatic_slot AS "automaticSlot",
              automatic_observed_at AS "automaticObservedAt"
       FROM ai_personalization_memories
       WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
      [input.memoryId, input.workspaceId, input.userId],
    )
    const row = existing.rows[0]
    if (!row) return null
    const textChanged = nextText !== undefined && nextText !== row.text
    const updated = await client.query<AiMemory>(
      `UPDATE ai_personalization_memories
       SET text = coalesce($4, text),
           pinned = coalesce($5, pinned),
           automatic_observed_at = CASE
             WHEN $6::boolean AND automatic_slot IS NOT NULL THEN now()
             ELSE automatic_observed_at
           END
       WHERE id = $1 AND workspace_id = $2 AND user_id = $3
       RETURNING id, text, pinned, created_at AS "createdAt",
                 automatic_slot AS "automaticSlot",
                 automatic_observed_at AS "automaticObservedAt"`,
      [input.memoryId, input.workspaceId, input.userId, nextText ?? null, input.pinned ?? null, textChanged],
    )
    const memory = updated.rows[0]
    if (!memory) return null
    await client.query(
      `UPDATE ai_personalization SET updated_at = now() WHERE workspace_id = $1 AND user_id = $2`,
      [input.workspaceId, input.userId],
    )
    return memory
  })
}

/** Owner-scoped bulk delete of all or automatic-only memories. */
export async function clearAiMemories(input: {
  workspaceId: string
  userId: string
  scope: 'all' | 'automatic'
}): Promise<number> {
  return withTransaction(async (client) => {
    if (!await lockMemoryOwner(client, input)) return 0
    const result = await client.query(
      input.scope === 'automatic'
        ? `DELETE FROM ai_personalization_memories
           WHERE workspace_id = $1 AND user_id = $2 AND automatic_slot IS NOT NULL`
        : `DELETE FROM ai_personalization_memories
           WHERE workspace_id = $1 AND user_id = $2`,
      [input.workspaceId, input.userId],
    )
    const deleted = result.rowCount ?? 0
    if (deleted > 0) {
      await client.query(
        `UPDATE ai_personalization SET updated_at = now() WHERE workspace_id = $1 AND user_id = $2`,
        [input.workspaceId, input.userId],
      )
    }
    return deleted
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

/** Apply an extraction only if its owner opt-in and source revision are current, returning changed items. */
export async function applyAiAutomaticMemoriesDetailed(input: {
  workspaceId: string
  userId: string
  memoryRevision: string
  observedAt: Date
  changes: readonly { slot: string; text: string }[]
}): Promise<Array<{ slot: string; text: string }>> {
  if (!Number.isFinite(input.observedAt.getTime())) return []
  const unique = new Set<string>()
  const changes = input.changes.filter(change => {
    const valid = /^[a-z0-9][a-z0-9:_-]{0,63}$/.test(change.slot) &&
      change.text.trim().length > 0 && change.text.trim().length <= AI_LIMITS.memoryChars && !unique.has(change.slot)
    if (valid) unique.add(change.slot)
    return valid
  })
  if (!changes.length) return []
  return withTransaction(async (client) => {
    const settings = await lockMemoryOwner(client, input)
    if (!settings?.memoryEnabled || !settings.autoMemoryEnabled || settings.memoryRevision !== input.memoryRevision) return []
    const applied: Array<{ slot: string; text: string }> = []
    for (const item of changes) {
      const trimmed = item.text.trim()
      const current = await client.query<{ text: string; pinned: boolean; automaticObservedAt: Date | null }>(
        `SELECT text, pinned, automatic_observed_at AS "automaticObservedAt"
         FROM ai_personalization_memories
         WHERE workspace_id = $1 AND user_id = $2 AND automatic_slot = $3`,
        [input.workspaceId, input.userId, item.slot],
      )
      const prior = current.rows[0]
      if (prior?.pinned) continue
      if (prior?.automaticObservedAt && prior.automaticObservedAt.getTime() >= input.observedAt.getTime()) continue
      if (prior) {
        if (prior.text.trim() !== trimmed) applied.push({ slot: item.slot, text: trimmed })
        await client.query(
          `UPDATE ai_personalization_memories SET text = $4, automatic_observed_at = $5
           WHERE workspace_id = $1 AND user_id = $2 AND automatic_slot = $3`,
          [input.workspaceId, input.userId, item.slot, trimmed, input.observedAt],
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
        [input.workspaceId, input.userId, trimmed, item.slot, input.observedAt],
      )
      applied.push({ slot: item.slot, text: trimmed })
    }
    return applied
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
  return (await applyAiAutomaticMemoriesDetailed(input)).length
}

/**
 * Apply structured add/update/delete automatic-memory operations inside one
 * revision-fenced transaction. Pinned memories are never overwritten or deleted.
 */
export async function applyAiAutoSyncAccountMemories(input: {
  workspaceId: string
  userId: string
  memoryRevision: string
  observedAt: Date
  ops: readonly MemorySyncOp[]
}): Promise<AppliedMemoryChange[]> {
  if (!Number.isFinite(input.observedAt.getTime()) || !input.ops.length) return []
  return withTransaction(async (client) => {
    const settings = await lockMemoryOwner(client, input)
    if (!settings?.memoryEnabled || !settings.autoMemoryEnabled || settings.memoryRevision !== input.memoryRevision) {
      return []
    }
    const applied: AppliedMemoryChange[] = []
    for (const op of input.ops) {
      if (op.op === 'update') {
        const text = op.text.trim()
        if (!text || text.length > AI_LIMITS.memoryChars) continue
        const updated = await client.query<{ text: string; automaticSlot: string | null }>(
          `UPDATE ai_personalization_memories
           SET text = $4,
               automatic_observed_at = CASE
                 WHEN automatic_slot IS NOT NULL THEN $5
                 ELSE automatic_observed_at
               END
           WHERE id = $1 AND workspace_id = $2 AND user_id = $3 AND pinned = false AND text <> $4
           RETURNING text, automatic_slot AS "automaticSlot"`,
          [op.targetId, input.workspaceId, input.userId, text, input.observedAt],
        )
        const row = updated.rows[0]
        if (row) {
          applied.push({
            op: 'updated',
            text: row.text,
            ...(row.automaticSlot ? { slot: row.automaticSlot } : {}),
          })
        }
        continue
      }

      if (op.op === 'delete') {
        const deleted = await client.query<{ text: string; automaticSlot: string | null }>(
          `DELETE FROM ai_personalization_memories
           WHERE id = $1 AND workspace_id = $2 AND user_id = $3 AND pinned = false AND automatic_slot IS NOT NULL
           RETURNING text, automatic_slot AS "automaticSlot"`,
          [op.targetId, input.workspaceId, input.userId],
        )
        const row = deleted.rows[0]
        if (row) {
          applied.push({
            op: 'deleted',
            text: row.text,
            ...(row.automaticSlot ? { slot: row.automaticSlot } : {}),
          })
        }
        continue
      }

      // op === 'add'
      const text = op.text.trim()
      if (!text || text.length > AI_LIMITS.memoryChars) continue
      const isSingleSlot = SINGLE_VALUE_ACCOUNT_SLOTS.has(op.slot)

      if (isSingleSlot) {
        const current = await client.query<{ text: string; pinned: boolean; automaticObservedAt: Date | null }>(
          `SELECT text, pinned, automatic_observed_at AS "automaticObservedAt"
           FROM ai_personalization_memories
           WHERE workspace_id = $1 AND user_id = $2 AND automatic_slot = $3`,
          [input.workspaceId, input.userId, op.slot],
        )
        const prior = current.rows[0]
        if (prior) {
          if (prior.pinned) continue
          if (prior.automaticObservedAt && prior.automaticObservedAt.getTime() >= input.observedAt.getTime()) continue
          if (prior.text.trim() === text) continue
          await client.query(
            `UPDATE ai_personalization_memories
             SET text = $4, automatic_observed_at = $5
             WHERE workspace_id = $1 AND user_id = $2 AND automatic_slot = $3`,
            [input.workspaceId, input.userId, op.slot, text, input.observedAt],
          )
          applied.push({ op: 'updated', slot: op.slot, text })
          continue
        }
      } else {
        const dup = await client.query(
          `SELECT id FROM ai_personalization_memories
           WHERE workspace_id = $1 AND user_id = $2 AND lower(btrim(text)) = lower($3)
           LIMIT 1`,
          [input.workspaceId, input.userId, text],
        )
        if (dup.rowCount) continue
      }

      const count = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ai_personalization_memories
         WHERE workspace_id = $1 AND user_id = $2`,
        [input.workspaceId, input.userId],
      )
      if ((count.rows[0]?.count ?? 0) >= AI_LIMITS.memories) continue

      const slotKey = isSingleSlot ? op.slot : `${op.slot}:${randomUUID().slice(0, 8)}`
      await client.query(
        `INSERT INTO ai_personalization_memories
         (workspace_id, user_id, text, automatic_slot, automatic_observed_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [input.workspaceId, input.userId, text, slotKey, input.observedAt],
      )
      applied.push({ op: 'added', slot: slotKey, text })
    }

    if (applied.length > 0) {
      await client.query(
        `UPDATE ai_personalization SET updated_at = now() WHERE workspace_id = $1 AND user_id = $2`,
        [input.workspaceId, input.userId],
      )
    }
    return applied
  })
}

/**
 * User-triggered consolidation of redundant/overlapping unpinned memories.
 * Unlike background auto-sync, this does not require `autoMemoryEnabled` and
 * may merge unpinned manual duplicates as well.
 */
export async function applyAiMemoryConsolidation(input: {
  workspaceId: string
  userId: string
  memoryRevision: string
  ops: readonly MemorySyncOp[]
}): Promise<AppliedMemoryChange[]> {
  if (!input.ops.length) return []
  return withTransaction(async (client) => {
    const settings = await lockMemoryOwner(client, input)
    if (!settings || settings.memoryRevision !== input.memoryRevision) return []
    const applied: AppliedMemoryChange[] = []
    for (const op of input.ops) {
      if (op.op === 'update') {
        const text = op.text.trim()
        if (!text || text.length > AI_LIMITS.memoryChars) continue
        const updated = await client.query<{ text: string; automaticSlot: string | null }>(
          `UPDATE ai_personalization_memories
           SET text = $4,
               automatic_observed_at = CASE
                 WHEN automatic_slot IS NOT NULL THEN now()
                 ELSE automatic_observed_at
               END
           WHERE id = $1 AND workspace_id = $2 AND user_id = $3 AND pinned = false AND text <> $4
           RETURNING text, automatic_slot AS "automaticSlot"`,
          [op.targetId, input.workspaceId, input.userId, text],
        )
        const row = updated.rows[0]
        if (row) {
          applied.push({
            op: 'updated',
            text: row.text,
            ...(row.automaticSlot ? { slot: row.automaticSlot } : {}),
          })
        }
      } else if (op.op === 'delete') {
        const deleted = await client.query<{ text: string; automaticSlot: string | null }>(
          `DELETE FROM ai_personalization_memories
           WHERE id = $1 AND workspace_id = $2 AND user_id = $3 AND pinned = false
           RETURNING text, automatic_slot AS "automaticSlot"`,
          [op.targetId, input.workspaceId, input.userId],
        )
        const row = deleted.rows[0]
        if (row) {
          applied.push({
            op: 'deleted',
            text: row.text,
            ...(row.automaticSlot ? { slot: row.automaticSlot } : {}),
          })
        }
      }
    }
    if (applied.length > 0) {
      await client.query(
        `UPDATE ai_personalization SET updated_at = now() WHERE workspace_id = $1 AND user_id = $2`,
        [input.workspaceId, input.userId],
      )
    }
    return applied
  })
}
