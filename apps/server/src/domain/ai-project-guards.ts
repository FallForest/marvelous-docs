import type { FastifyReply } from 'fastify'
import { z } from 'zod'
import { pool } from '../core/db.js'
import { fail, parse } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'

const uuidSchema = z.string().uuid()

/** What the caller may do with an AI project, as reported by the access view. */
export type AiProjectAccessRole = 'owner' | 'chat' | 'edit'

/** Owner outranks edit outranks chat; there is no role below `chat`. */
export const PROJECT_ROLE_LEVEL: Record<AiProjectAccessRole, number> = { chat: 0, edit: 1, owner: 2 }

/**
 * AI project route guards.
 *
 * The counterpart of `guards.ts` for `ai_project_access`: validate the id,
 * resolve the caller's role from the access view, and enforce the minimum.
 * Returning `null` means the reply has already been sent, so handlers just
 * `return`.
 *
 * The view is keyed by the exact project/workspace/user triple, so there is no
 * administrator bypass: a project the caller cannot see and one that does not
 * exist answer the same generic 404, which is the convention the project routes
 * state at their top.
 *
 * Only a pre-flight read belongs here. A query that puts the role predicate
 * inside the statement which then writes stays as it is: making that a read
 * followed by a write would race the membership change it is meant to catch.
 *
 * The read goes through `pool`, so it belongs before a handler opens its
 * transaction: a pool configured with `max: 1` would deadlock borrowing a
 * second connection while the handler holds the only one.
 */
export async function requireProject(
  request: AuthRequest,
  reply: FastifyReply,
  projectIdValue: unknown,
  minimum: 'chat' | 'edit' | 'owner' = 'chat',
) {
  const projectId = parse(uuidSchema, projectIdValue)
  if (!projectId) { fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.'); return null }
  const result = await pool.query<{
    id: string
    name: string
    isShared: boolean
    role: AiProjectAccessRole
  }>(
    `SELECT project.id, project.name, project.is_shared AS "isShared", access.role
     FROM ai_project_access AS access
     JOIN ai_projects AS project
       ON project.id = access.project_id
      AND project.workspace_id = access.workspace_id
     WHERE access.project_id = $1
       AND access.workspace_id = $2
       AND access.user_id = $3`,
    [projectId, request.user.workspaceId, request.user.sub],
  )
  const row = result.rows[0]
  if (!row) { fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.'); return null }
  if (PROJECT_ROLE_LEVEL[row.role] < PROJECT_ROLE_LEVEL[minimum]) {
    fail(reply, 403, 'FORBIDDEN', 'You do not have permission for this operation.')
    return null
  }
  return { project: { id: row.id, name: row.name, isShared: row.isShared }, role: row.role }
}
