import type { FastifyInstance, FastifyReply } from 'fastify'
import { z } from 'zod'
import { pool } from '../core/db.js'
import { fail, parse } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'
import { requireProject } from '../domain/ai-project-guards.js'
import type { RouteDeps } from './deps.js'

/**
 * Sharing an AI project with other members of the same workspace.
 *
 * A project is owned by exactly one (workspace, user) pair. `ai_project_access`
 * is the single source of truth for who may touch it: the owner arrives from
 * `ai_projects`, and every other row from `ai_project_members`. Every query is
 * filtered on the project, the bearer's workspace, and the user, so a project
 * in another workspace is indistinguishable from one that does not exist.
 *
 * There is no directory of non-members here. Listing joins `memberships`, so a
 * member row left behind after somebody leaves the workspace is never exposed,
 * and an invitee is only accepted while they are a current workspace member.
 */

type ProjectRole = 'owner' | 'chat' | 'edit'
type MemberRole = 'chat' | 'edit'

const projectParamsSchema = z.object({ projectId: z.string().uuid() }).strict()
const memberParamsSchema = z.object({
  projectId: z.string().uuid(),
  userId: z.string().uuid(),
}).strict()

/** Both fields are required and nothing else is accepted. */
const memberSchema = z.object({ role: z.enum(['chat', 'edit']) }).strict()

type ProjectRow = {
  id: string
  userId: string
  isShared: boolean
}

type InviteeRow = {
  id: string
  name: string
  email: string
}

type MemberRow = InviteeRow & { role: ProjectRole }

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store')
}

function memberJson(row: InviteeRow, role: ProjectRole, viewerId: string) {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role,
    isSelf: row.id === viewerId,
  }
}

/**
 * The caller's role on a project, or null when they have no access at all.
 *
 * Owner before edit before chat, so a view row repeated for the same user can
 * never downgrade them into a weaker role.
 */
async function accessRole(
  client: Pick<typeof pool, 'query'>,
  input: { projectId: string; workspaceId: string; userId: string },
): Promise<ProjectRole | null> {
  const result = await client.query<{ role: ProjectRole }>(
    `SELECT role FROM ai_project_access
     WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
     ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'edit' THEN 1 ELSE 2 END
     LIMIT 1`,
    [input.projectId, input.workspaceId, input.userId],
  )
  return result.rows[0]?.role ?? null
}

/**
 * Lock the project row for the whole membership change.
 *
 * The lock serialises concurrent invites and removals for one project, so the
 * "is this a first invite" read and the `is_shared` write that follows cannot
 * be raced.
 */
async function lockProject(
  client: Pick<typeof pool, 'query'>,
  projectId: string,
  workspaceId: string,
): Promise<ProjectRow | null> {
  const result = await client.query<ProjectRow>(
    `SELECT id, user_id AS "userId", is_shared AS "isShared"
     FROM ai_projects
     WHERE id = $1 AND workspace_id = $2
     FOR UPDATE`,
    [projectId, workspaceId],
  )
  return result.rows[0] ?? null
}

export function registerAiProjectMemberRoutes(app: FastifyInstance, deps: RouteDeps) {
  const readHandlers = [deps.authenticate.preHandler, deps.rateLimit(300, 60_000)]
  const writeHandlers = [deps.authenticate.preHandler, deps.rateLimit(120, 60_000)]

  app.get(
    '/api/v1/ai/projects/:projectId/members',
    { preHandler: readHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(projectParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Project id must be a UUID.')
      const auth = request as AuthRequest

      // Any role on the project may read the member list; a project in another
      // workspace, or one the caller cannot see, answers the same 404.
      if (!await requireProject(auth, reply, params.projectId)) return

      // `memberships` is joined on the same workspace, so rows whose user has
      // left the workspace disappear instead of leaking a stale directory.
      const result = await pool.query<MemberRow>(
        `SELECT u.id, u.name, u.email, a.role
         FROM ai_project_access a
         JOIN users u ON u.id = a.user_id
         JOIN memberships m ON m.workspace_id = a.workspace_id AND m.user_id = a.user_id
         WHERE a.project_id = $1 AND a.workspace_id = $2
         ORDER BY CASE a.role WHEN 'owner' THEN 0 WHEN 'edit' THEN 1 ELSE 2 END,
                  u.name, u.id`,
        [params.projectId, auth.user.workspaceId],
      )

      // A repeated view row must not duplicate a member in the list.
      const seen = new Set<string>()
      const members: ReturnType<typeof memberJson>[] = []
      for (const row of result.rows) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        members.push(memberJson(row, row.role, auth.user.sub))
      }
      return { members }
    },
  )

  app.put(
    '/api/v1/ai/projects/:projectId/members/:userId',
    { preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(memberParamsSchema, request.params)
      if (!params) {
        return fail(reply, 400, 'INVALID_ID', 'Project and user ids must be UUIDs.')
      }
      const input = parse(memberSchema, request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', "role must be 'chat' or 'edit'.")
      const auth = request as AuthRequest
      const workspaceId = auth.user.workspaceId

      const client = await pool.connect()
      try {
        await client.query('BEGIN')

        const project = await lockProject(client, params.projectId, workspaceId)
        if (!project) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
        }

        const access = await accessRole(client, {
          projectId: params.projectId,
          workspaceId,
          userId: auth.user.sub,
        })
        if (!access) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
        }

        // A chat member can read the project but never share it.
        if (access === 'chat') {
          await client.query('ROLLBACK')
          return fail(reply, 403, 'FORBIDDEN', 'You do not have permission for this operation.')
        }

        // The owner already has full access and cannot be added as a member,
        // and nobody can invite themselves.
        if (params.userId === project.userId || params.userId === auth.user.sub) {
          await client.query('ROLLBACK')
          return fail(reply, 400, 'INVALID_MEMBER', 'The project owner cannot be invited, and you cannot invite yourself.')
        }

        // The invitee must be a current member of the caller's workspace. A
        // user from another workspace, or one who never existed, is the same
        // generic 404.
        const inviteeResult = await client.query<InviteeRow>(
          `SELECT u.id, u.name, u.email
           FROM users u
           JOIN memberships m ON m.user_id = u.id
           WHERE u.id = $1 AND m.workspace_id = $2`,
          [params.userId, workspaceId],
        )
        const invitee = inviteeResult.rows[0]
        if (!invitee) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'MEMBER_NOT_FOUND', 'User is not a member of this workspace.')
        }

        const existingResult = await client.query<{ role: MemberRole }>(
          `SELECT role FROM ai_project_members
           WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3`,
          [params.projectId, workspaceId, params.userId],
        )
        const existing = existingResult.rows[0]

        if (existing) {
          // Only the owner may change a role that already exists. An edit
          // member may retry the same role, but may not promote or demote.
          if (access !== 'owner' && existing.role !== input.role) {
            await client.query('ROLLBACK')
            return fail(reply, 403, 'FORBIDDEN', 'You do not have permission for this operation.')
          }
          if (existing.role !== input.role) {
            await client.query(
              `UPDATE ai_project_members SET role = $4
               WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3`,
              [params.projectId, workspaceId, params.userId, input.role],
            )
          }
        } else {
          await client.query(
            `INSERT INTO ai_project_members(project_id, workspace_id, user_id, role)
             VALUES ($1, $2, $3, $4)`,
            [params.projectId, workspaceId, params.userId, input.role],
          )
        }

        // The first successful invite turns the project into a shared one and
        // switches it to project-scoped memory in the same transaction. Every
        // later invite leaves both values alone, so an owner who changes the
        // memory mode afterwards keeps that choice.
        if (!project.isShared) {
          await client.query(
            `UPDATE ai_projects
             SET is_shared = true, memory_mode = 'project-only'
             WHERE id = $1 AND workspace_id = $2`,
            [params.projectId, workspaceId],
          )
        }

        await client.query('COMMIT')
        return { member: memberJson(invitee, input.role, auth.user.sub) }
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        throw error
      } finally {
        client.release()
      }
    },
  )

  app.delete(
    '/api/v1/ai/projects/:projectId/members/:userId',
    { preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(memberParamsSchema, request.params)
      if (!params) {
        return fail(reply, 400, 'INVALID_ID', 'Project and user ids must be UUIDs.')
      }
      const auth = request as AuthRequest
      const workspaceId = auth.user.workspaceId

      const client = await pool.connect()
      try {
        await client.query('BEGIN')

        const project = await lockProject(client, params.projectId, workspaceId)
        if (!project) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
        }

        const access = await accessRole(client, {
          projectId: params.projectId,
          workspaceId,
          userId: auth.user.sub,
        })
        if (!access) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
        }

        // The owner may remove anybody; every other member may only remove
        // themselves (leave the project).
        if (access !== 'owner' && params.userId !== auth.user.sub) {
          await client.query('ROLLBACK')
          return fail(reply, 403, 'FORBIDDEN', 'You do not have permission for this operation.')
        }

        // The owner is not a row in the member table, so there is nothing to
        // remove and nothing to reveal.
        if (params.userId === project.userId) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'MEMBER_NOT_FOUND', 'Member was not found.')
        }

        const deleted = await client.query(
          `DELETE FROM ai_project_members
           WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3
           RETURNING user_id`,
          [params.projectId, workspaceId, params.userId],
        )
        if (!deleted.rowCount) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'MEMBER_NOT_FOUND', 'Member was not found.')
        }

        await client.query('COMMIT')
        return reply.code(204).send()
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        throw error
      } finally {
        client.release()
      }
    },
  )
}