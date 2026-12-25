import { pool } from '../core/db.js'
import { withTransaction } from '../core/transaction.js'
import { AI_LIMITS, type AppliedMemoryChange, type MemorySyncOp } from '../lib/ai/index.js'

/**
 * Persistent, project-scoped saved memories.
 *
 * Route guards (`requireProject`) authorize the caller before reaching this
 * module; every write locks the owning `ai_projects` row `FOR UPDATE` so quota
 * and duplicate checks stay serialised per project.
 */

export type AiProjectSavedMemory = {
  id: string
  text: string
  pinned: boolean
  source: 'manual' | 'automatic'
  createdAt: Date
  updatedAt: Date
}

export type CreateProjectSavedMemoryResult =
  | { outcome: 'saved'; memory: AiProjectSavedMemory }
  | { outcome: 'limit' | 'duplicate' | 'not-found' }

export async function listAiProjectSavedMemories(input: {
  workspaceId: string
  projectId: string
}): Promise<AiProjectSavedMemory[]> {
  const result = await pool.query<AiProjectSavedMemory>(
    `SELECT id, text, pinned, source, created_at AS "createdAt", updated_at AS "updatedAt"
     FROM ai_project_memories
     WHERE workspace_id = $1 AND project_id = $2
     ORDER BY pinned DESC, updated_at DESC, id DESC
     LIMIT $3`,
    [input.workspaceId, input.projectId, AI_LIMITS.projectMemories],
  )
  return result.rows
}

export function createAiProjectSavedMemory(input: {
  workspaceId: string
  projectId: string
  userId: string
  text: string
  pinned?: boolean
}): Promise<CreateProjectSavedMemoryResult> {
  const text = input.text.trim()
  return withTransaction(async (client): Promise<CreateProjectSavedMemoryResult> => {
    const project = await client.query(
      `SELECT id FROM ai_projects WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [input.projectId, input.workspaceId],
    )
    if (!project.rowCount) return { outcome: 'not-found' }

    const duplicate = await client.query(
      `SELECT id FROM ai_project_memories
       WHERE workspace_id = $1 AND project_id = $2 AND text = $3
       LIMIT 1`,
      [input.workspaceId, input.projectId, text],
    )
    if (duplicate.rowCount) return { outcome: 'duplicate' }

    const count = await client.query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ai_project_memories
       WHERE workspace_id = $1 AND project_id = $2`,
      [input.workspaceId, input.projectId],
    )
    if ((count.rows[0]?.count ?? 0) >= AI_LIMITS.projectMemories) return { outcome: 'limit' }

    const inserted = await client.query<AiProjectSavedMemory>(
      `INSERT INTO ai_project_memories(workspace_id, project_id, text, pinned, source, created_by)
       VALUES ($1, $2, $3, $4, 'manual', $5)
       RETURNING id, text, pinned, source, created_at AS "createdAt", updated_at AS "updatedAt"`,
      [input.workspaceId, input.projectId, text, Boolean(input.pinned), input.userId],
    )
    const memory = inserted.rows[0]
    if (!memory) throw new Error('Inserting a project memory returned no row.')
    return { outcome: 'saved', memory }
  })
}

export function updateAiProjectSavedMemory(input: {
  workspaceId: string
  projectId: string
  memoryId: string
  text?: string
  pinned?: boolean
}): Promise<AiProjectSavedMemory | null> {
  const nextText = input.text !== undefined ? input.text.trim() : undefined
  if (nextText === undefined && input.pinned === undefined) return Promise.resolve(null)
  return withTransaction(async (client) => {
    const project = await client.query(
      `SELECT id FROM ai_projects WHERE id = $1 AND workspace_id = $2 FOR UPDATE`,
      [input.projectId, input.workspaceId],
    )
    if (!project.rowCount) return null

    const updated = await client.query<AiProjectSavedMemory>(
      `UPDATE ai_project_memories
       SET text = coalesce($4, text),
           pinned = coalesce($5, pinned),
           updated_at = now()
       WHERE id = $1 AND workspace_id = $2 AND project_id = $3
       RETURNING id, text, pinned, source, created_at AS "createdAt", updated_at AS "updatedAt"`,
      [input.memoryId, input.workspaceId, input.projectId, nextText ?? null, input.pinned ?? null],
    )
    return updated.rows[0] ?? null
  })
}

export async function deleteAiProjectSavedMemory(input: {
  workspaceId: string
  projectId: string
  memoryId: string
}): Promise<boolean> {
  const result = await pool.query(
    `DELETE FROM ai_project_memories
     WHERE id = $1 AND workspace_id = $2 AND project_id = $3
     RETURNING id`,
    [input.memoryId, input.workspaceId, input.projectId],
  )
  return Boolean(result.rowCount)
}

/**
 * Apply structured automatic project-memory add/update/delete ops inside one
 * transaction locked on the owning project row. Refuses writes when
 * `memory_mode = 'off'`, never modifies pinned rows, and never deletes manual rows.
 */
export function applyAiAutoSyncProjectMemories(input: {
  workspaceId: string
  projectId: string
  userId: string
  ops: readonly MemorySyncOp[]
}): Promise<AppliedMemoryChange[]> {
  if (!input.ops.length) return Promise.resolve([])
  return withTransaction(async (client) => {
    const project = await client.query<{ memoryMode: string; isShared: boolean }>(
      `SELECT project.memory_mode AS "memoryMode", project.is_shared AS "isShared"
       FROM ai_projects AS project
       JOIN ai_project_access AS access
         ON access.project_id = project.id
        AND access.workspace_id = project.workspace_id
        AND access.user_id = $3
        AND access.role IN ('owner', 'edit')
       WHERE project.id = $1 AND project.workspace_id = $2
       FOR UPDATE OF project`,
      [input.projectId, input.workspaceId, input.userId],
    )
    const row = project.rows[0]
    if (!row) return []
    const effectiveMode = !row.isShared && (row.memoryMode === 'off' || row.memoryMode === 'default')
      ? row.memoryMode
      : 'project-only'
    if (effectiveMode === 'off') return []

    const applied: AppliedMemoryChange[] = []
    for (const op of input.ops) {
      if (op.op === 'update') {
        const text = op.text.trim()
        if (!text || text.length > AI_LIMITS.memoryChars) continue
        const updated = await client.query<{ text: string }>(
          `UPDATE ai_project_memories
           SET text = $4, updated_at = now()
           WHERE id = $1 AND workspace_id = $2 AND project_id = $3 AND pinned = false AND text <> $4
           RETURNING text`,
          [op.targetId, input.workspaceId, input.projectId, text],
        )
        if (updated.rows[0]) applied.push({ op: 'updated', text: updated.rows[0].text })
        continue
      }

      if (op.op === 'delete') {
        const deleted = await client.query<{ text: string }>(
          `DELETE FROM ai_project_memories
           WHERE id = $1 AND workspace_id = $2 AND project_id = $3 AND pinned = false AND source = 'automatic'
           RETURNING text`,
          [op.targetId, input.workspaceId, input.projectId],
        )
        if (deleted.rows[0]) applied.push({ op: 'deleted', text: deleted.rows[0].text })
        continue
      }

      const text = op.text.trim()
      if (!text || text.length > AI_LIMITS.memoryChars) continue
      const duplicate = await client.query(
        `SELECT id FROM ai_project_memories
         WHERE workspace_id = $1 AND project_id = $2 AND lower(btrim(text)) = lower($3)
         LIMIT 1`,
        [input.workspaceId, input.projectId, text],
      )
      if (duplicate.rowCount) continue

      const count = await client.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM ai_project_memories
         WHERE workspace_id = $1 AND project_id = $2`,
        [input.workspaceId, input.projectId],
      )
      if ((count.rows[0]?.count ?? 0) >= AI_LIMITS.projectMemories) continue

      await client.query(
        `INSERT INTO ai_project_memories(workspace_id, project_id, text, pinned, source, created_by)
         VALUES ($1, $2, $3, false, 'automatic', $4)`,
        [input.workspaceId, input.projectId, text, input.userId],
      )
      applied.push({ op: 'added', slot: op.slot, text })
    }
    return applied
  })
}
