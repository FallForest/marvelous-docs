import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { pool } from '../core/db.js'
import { fail, parse } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'
import { requireProject, type AiProjectAccessRole } from '../domain/ai-project-guards.js'
import type { RouteDeps } from './deps.js'

/**
 * AI projects.
 *
 * A project groups conversations under a name and a set of standing
 * instructions. Visibility and write permission both come from
 * `ai_project_access`, keyed by the exact `(workspace_id, user_id)` pair, so
 * there is no administrator bypass and no lookup by project id alone. The
 * owner may rename, re-instruct, and change memory; a member with `edit` may
 * change instructions only; a `chat` member may not edit at all. A project the
 * caller cannot see is indistinguishable from one that does not exist, and
 * both answer the same generic 404.
 */

/** Whether a project's saved memory may be used for its conversations. */
export type AiProjectMemoryMode = 'off' | 'project-only' | 'default'

const PROJECT_LIMITS = {
  nameChars: 80,
  instructionsChars: 4_000,
} as const

/** Comfortably above 4000 four-byte characters plus the JSON wrapper. */
const PROJECT_BODY_LIMIT = 32 * 1024

/**
 * The only accepted create/update body. Both fields are trimmed before their
 * lengths are checked, so trailing whitespace cannot inflate a name past the
 * limit or leave a blank-looking one behind. Instructions may be empty.
 */
const projectSchema = z.object({
  name: z.string().trim().min(1).max(PROJECT_LIMITS.nameChars),
  instructions: z.string().trim().max(PROJECT_LIMITS.instructionsChars),
  memoryMode: z.enum(['off', 'project-only', 'default']).optional(),
}).strict()

const idParamsSchema = z.object({ id: z.string().uuid() }).strict()

type ProjectRecord = {
  id: string
  name: string
  instructions: string
  memoryMode: AiProjectMemoryMode
  updatedAt: Date
  pinnedAt?: Date | null
  isShared: boolean
  role: AiProjectAccessRole
}

function projectJson(project: ProjectRecord) {
  return {
    id: project.id,
    name: project.name,
    instructions: project.instructions,
    memoryMode: project.memoryMode,
    isShared: project.isShared,
    role: project.role,
    updatedAt: project.updatedAt.toISOString(),
    ...(project.pinnedAt === undefined ? {} : { pinnedAt: project.pinnedAt?.toISOString() ?? null }),
  }
}

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store')
}

export function registerAiProjectRoutes(app: FastifyInstance, deps: RouteDeps) {
  const readHandlers = [deps.authenticate.preHandler, deps.rateLimit(300, 60_000)]
  const writeHandlers = [deps.authenticate.preHandler, deps.rateLimit(120, 60_000)]

  app.get('/api/v1/ai/projects', { preHandler: readHandlers }, async (request, reply) => {
    noStore(reply)
    const auth = request as AuthRequest

    const result = await pool.query<ProjectRecord>(
      `SELECT project.id, project.name, project.instructions,
              project.memory_mode AS "memoryMode", project.updated_at AS "updatedAt",
              project.is_shared AS "isShared", project_access.role,
              pin.pinned_at AS "pinnedAt"
       FROM ai_project_access AS project_access
       JOIN ai_projects AS project ON project.id = project_access.project_id
       LEFT JOIN ai_project_pins AS pin
         ON pin.project_id = project.id AND pin.workspace_id = $1 AND pin.user_id = $2
       WHERE project_access.workspace_id = $1 AND project_access.user_id = $2
       ORDER BY project.updated_at DESC, project.id DESC`,
      [auth.user.workspaceId, auth.user.sub],
    )
    return { projects: result.rows.map(projectJson) }
  })

  app.put(
    '/api/v1/ai/projects/:id/pin',
    { preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.')
      const input = parse(z.object({ pinned: z.boolean() }).strict(), request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', 'pinned must be a boolean.')
      const auth = request as AuthRequest
      const values = [params.id, auth.user.workspaceId, auth.user.sub]
      const result = input.pinned
        ? await pool.query<{ pinnedAt: Date }>(
          `INSERT INTO ai_project_pins(workspace_id, user_id, project_id)
           SELECT $2, $3, $1
           WHERE EXISTS (
             SELECT 1 FROM ai_project_access AS access
             WHERE access.project_id = $1 AND access.workspace_id = $2 AND access.user_id = $3
           )
           ON CONFLICT (workspace_id, user_id, project_id)
           DO UPDATE SET pinned_at = ai_project_pins.pinned_at
           RETURNING pinned_at AS "pinnedAt"`, values,
        )
        : await pool.query<{ pinnedAt: Date | null }>(
          `WITH authorized AS MATERIALIZED (
             SELECT 1 FROM ai_project_access
             WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
           ), deleted AS (
             DELETE FROM ai_project_pins AS pin USING authorized
             WHERE pin.project_id = $1 AND pin.workspace_id = $2 AND pin.user_id = $3
             RETURNING pin.project_id
           )
           SELECT NULL::timestamptz AS "pinnedAt" FROM authorized`, values,
        )
      // Authorization and mutation are one statement. A missing row therefore
      // means either unknown or no longer accessible, intentionally both 404.
      if (result.rowCount === 0) return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
      return { pinnedAt: input.pinned ? result.rows[0]!.pinnedAt?.toISOString() ?? null : null }
    },
  )

  app.post(
    '/api/v1/ai/projects',
    { bodyLimit: PROJECT_BODY_LIMIT, preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const input = parse(projectSchema, request.body)
      if (!input) {
        return fail(
          reply,
          400,
          'INVALID_INPUT',
          'name must be between 1 and 80 characters and instructions at most 4000 characters.',
        )
      }
      const auth = request as AuthRequest

      const result = await pool.query<ProjectRecord>(
        `INSERT INTO ai_projects(workspace_id, user_id, name, instructions, memory_mode, is_shared)
         VALUES ($1, $2, $3, $4, $5, false)
         RETURNING id, name, instructions, memory_mode AS "memoryMode",
                   updated_at AS "updatedAt", is_shared AS "isShared", 'owner'::text AS role`,
        [
          auth.user.workspaceId,
          auth.user.sub,
          input.name,
          input.instructions,
          // A create body without memoryMode gets the new-project default.
          input.memoryMode ?? 'project-only',
        ],
      )
      return reply.code(201).send({ project: projectJson(result.rows[0]!) })
    },
  )

  app.put(
    '/api/v1/ai/projects/:id',
    { bodyLimit: PROJECT_BODY_LIMIT, preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.')
      const input = parse(projectSchema, request.body)
      if (!input) {
        return fail(
          reply,
          400,
          'INVALID_INPUT',
          'name must be between 1 and 80 characters and instructions at most 4000 characters.',
        )
      }
      const auth = request as AuthRequest

      // Resolve the caller's role first: `chat` may read the project but never
      // change it, while `edit` may change instructions only.
      const access = await requireProject(auth, reply, params.id, 'edit')
      if (!access) return

      // Shared memory is always project memory. Refuse an explicit other mode
      // instead of silently overriding it; an `edit` member cannot change
      // memory at all, so any mode they submit is ignored below.
      if (
        access.role === 'owner' &&
        access.project.isShared &&
        input.memoryMode &&
        input.memoryMode !== 'project-only'
      ) {
        return fail(reply, 400, 'INVALID_MEMORY_MODE', 'Shared projects always use project-only memory.')
      }

      // One statement decides every column from the row's own state: an editor
      // can never overwrite the name or memory, and a project that became
      // shared is forced to project-only rather than trusting the client.
      const result = await pool.query<ProjectRecord>(
        `UPDATE ai_projects AS project
         SET name = CASE WHEN project_access.role = 'owner' THEN $4 ELSE project.name END,
             instructions = $5,
             memory_mode = CASE
               WHEN project.is_shared THEN 'project-only'
               WHEN project_access.role = 'owner' THEN COALESCE($6, project.memory_mode)
               ELSE project.memory_mode
             END,
             updated_at = now()
         FROM ai_project_access AS project_access
         WHERE project.id = $1
           AND project_access.project_id = project.id
           AND project_access.workspace_id = $2
           AND project_access.user_id = $3
           AND project_access.role IN ('owner', 'edit')
         RETURNING project.id, project.name, project.instructions,
                   project.memory_mode AS "memoryMode",
                   project.updated_at AS "updatedAt",
                   project.is_shared AS "isShared", project_access.role`,
        [
          params.id,
          auth.user.workspaceId,
          auth.user.sub,
          input.name,
          input.instructions,
          // Only the owner may change memory; the editor path keeps it.
          access.role === 'owner' ? input.memoryMode ?? null : null,
        ],
      )
      if (!result.rowCount) return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
      return { project: projectJson(result.rows[0]!) }
    },
  )

  app.delete(
    '/api/v1/ai/projects/:id',
    { preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.')
      const auth = request as AuthRequest

      // The owner filter is part of the DELETE itself, so a foreign row can
      // neither be deleted nor discovered. The composite FK removes the
      // project's chats in the same statement.
      const result = await pool.query(
        `DELETE FROM ai_projects
         WHERE id = $1 AND workspace_id = $2 AND user_id = $3
         RETURNING id`,
        [params.id, auth.user.workspaceId, auth.user.sub],
      )
      if (!result.rowCount) return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
      return reply.code(204).send()
    },
  )
}
