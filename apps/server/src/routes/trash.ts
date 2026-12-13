import type { FastifyInstance } from 'fastify'
import { pool } from '../core/db.js'
import { fail, parse } from '../core/http.js'
import { getDocumentAccess, recordActivity, ROLE_LEVEL, visibleDocumentsCte } from '../domain/access.js'
import { requireNode } from '../domain/guards.js'
import { idParams } from './schemas.js'
import { config } from '../core/config.js'
import { purgeExpiredTrash } from '../lib/trash.js'
import { evictRoom, withRoomMutation } from '../collaboration/rooms.js'
import type { AuthRequest } from '../core/types.js'
import type { RouteDeps } from './deps.js'

const TRASH_SAVE_WAIT_MS = 5000

/**
 * Trash lifecycle: soft delete (with descendants), restore, permanent delete,
 * and the bulk empty.
 *
 * Deletes cascade through the subtree so a folder never leaves orphans behind.
 *
 * Retention is a backstop, not the only exit: a row that outlives
 * `TRASH_RETENTION_DAYS` is swept automatically (see `lib/trash.ts` and the
 * timer in `index.ts`), so the bin cannot fill up with things nobody remembers
 * deleting. The empty endpoint exists because the common case is not one
 * mistaken delete — it is forty untitled scratch documents nobody wants.
 */
export function registerTrashRoutes(app: FastifyInstance, deps: RouteDeps) {
  /*
   * `DELETE /documents/trash` clears the whole bin. The path is the same one the
   * list uses, so it reads as "empty the trash" rather than "delete a document
   * named trash"; Fastify resolves the literal segment before `:id`, so the two
   * never collide.
   *
   * Admins clear the whole workspace bin; a member clears only the rows they
   * may see (unrestricted, or explicitly granted), which is the same visibility
   * rule the trash list uses.
   */
  app.delete('/api/v1/documents/trash', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    const member = await pool.query<{ role: string }>(
      'SELECT role FROM memberships WHERE workspace_id=$1 AND user_id=$2', [auth.user.workspaceId, auth.user.sub])
    if (!member.rowCount) return fail(reply, 403, 'FORBIDDEN', 'You do not have permission for this operation.')

    const visibleOnly = member.rows[0]!.role !== 'admin'
    // The bin's visibility rule is the same one the list uses; only the scope
    // differs ('any' because the rows here are all deleted).
    const result = await pool.query<{ id: string }>(
      `WITH RECURSIVE ${visibleDocumentsCte('any')}, subtree AS (
          SELECT d.id FROM documents d WHERE d.workspace_id=$2 AND d.deleted_at IS NOT NULL
             AND ($3::boolean = false OR d.id IN (SELECT id FROM visible_documents))
          UNION ALL
          SELECT child.id FROM documents child JOIN subtree s ON child.parent_id = s.id
           WHERE child.deleted_at IS NOT NULL
        )
        DELETE FROM documents WHERE id IN (SELECT id FROM subtree) RETURNING id`,
      [auth.user.sub, auth.user.workspaceId, visibleOnly])
    // Same reason as the sweep: a stale tab must not keep writing to a row that
    // is gone, and a room's debounced save would do exactly that.
    for (const row of result.rows) evictRoom(row.id)
    return { ok: true, removed: result.rowCount ?? 0 }
  })

  app.delete('/api/v1/documents/:id', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    const params = parse(idParams, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Document id must be a UUID.')
    if (!await requireNode(auth, reply, params.id, 'owner')) return

    // Soft deletion is recoverable. Save edits the collaboration room has
    // received, then change visibility and evict it in the same per-doc queue.
    // Bound only the new pre-delete wait: an expired callback must not trash
    // the document later. Do not time out once the DELETE operation has begun.
    let expired = false
    let trashStarted = false
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<null>(resolve => {
      timer = setTimeout(() => { expired = true; resolve(null) }, TRASH_SAVE_WAIT_MS)
    })
    const change = withRoomMutation(params.id, async () => {
      if (expired) return null
      trashStarted = true
      clearTimeout(timer)
      const result = await pool.query(`WITH RECURSIVE subtree AS (
          SELECT id FROM documents WHERE id=$1 AND workspace_id=$3
          UNION ALL SELECT d.id FROM documents d JOIN subtree s ON d.parent_id=s.id
        ) UPDATE documents SET deleted_at=now(),updated_at=now(),updated_by=$2
          WHERE id IN (SELECT id FROM subtree) AND deleted_at IS NULL`, [params.id, auth.user.sub, auth.user.workspaceId])
      evictRoom(params.id)
      return result
    })
    let removed: Awaited<typeof change>
    try { removed = await Promise.race([change, deadline]) }
    catch (error) {
      if (trashStarted) throw error
      app.log.warn({ err: error, documentId: params.id }, 'Could not save pending edits before trash')
      removed = null
    } finally { clearTimeout(timer) }
    if (!removed) return fail(reply, 503, 'SAVE_NOT_READY', 'The latest edits could not be saved in time. The document was not moved to trash. Wait and try again.')
    if (removed.rowCount) await recordActivity(params.id, auth.user.sub, 'trash', app.log, { affectedCount: removed.rowCount })
    return { ok: true }
  })

  app.post('/api/v1/documents/:id/restore', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    const params = parse(idParams, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Document id must be a UUID.')

    // Trashed rows are invisible to requireNode, so the decision is made here.
    // It used to be a second implementation (`accessRoleFor` on a hand-written
    // query) that ignored the ancestor chain, so a member denied on a restricted
    // folder could still restore a document inside it. `getDocumentAccess` now
    // takes an `includeDeleted` flag instead of being bypassed.
    const access = await getDocumentAccess(auth.user, params.id, { includeDeleted: true })
    if (!access || !access.row.deleted_at) return fail(reply, 404, 'NOT_FOUND', 'Document was not found.')
    if (ROLE_LEVEL[access.role]! < ROLE_LEVEL.editor!) {
      return fail(reply, 403, 'FORBIDDEN', 'You do not have permission for this operation.')
    }
    const restored = await pool.query(`WITH RECURSIVE subtree AS (
        SELECT id FROM documents WHERE id=$1
        UNION ALL SELECT d.id FROM documents d JOIN subtree s ON d.parent_id=s.id
      ) UPDATE documents SET deleted_at=NULL,updated_at=now(),updated_by=$2
        WHERE id IN (SELECT id FROM subtree) AND deleted_at IS NOT NULL`, [params.id, auth.user.sub])
    if (restored.rowCount) await recordActivity(params.id, auth.user.sub, 'trash_restore', app.log, { affectedCount: restored.rowCount })
    return { ok: true, retentionDays: config.trashRetentionDays }
  })

  app.delete('/api/v1/documents/:id/permanent', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    const params = parse(idParams, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Document id must be a UUID.')

    /*
     * Purge is the one irreversible document operation, so its authorization runs
     * through the same resolver as every other route. It used to be a hand-written
     * query over `created_by` and one direct `document_acl` row, which never
     * consulted the ancestor chain: a member kept out of a restricted folder could
     * still destroy a document inside it, and a second definition of "owner" had
     * to be kept in step by hand.
     *
     * The ceiling is `owner`, matching the delete-to-bin route above: purging is
     * strictly more destructive than trashing, so it can never need less. What
     * purge must not do is answer the request before it knows the row exists and
     * the caller may reach it — and it now cannot, because a 404 is decided from
     * the access row rather than from an empty DELETE.
     *
     * `includeDeleted` because a trashed row is invisible to the default read.
     */
    const access = await getDocumentAccess(auth.user, params.id, { includeDeleted: true })
    if (!access || !access.row.deleted_at) return fail(reply, 404, 'NOT_FOUND', 'Document was not found.')
    if (ROLE_LEVEL[access.role]! < ROLE_LEVEL.owner!) {
      return fail(reply, 403, 'FORBIDDEN', 'You do not have permission for this operation.')
    }

    const removed = await pool.query<{ id: string }>(`WITH RECURSIVE subtree AS (
        SELECT id FROM documents WHERE id=$1
        UNION ALL SELECT d.id FROM documents d JOIN subtree s ON d.parent_id=s.id
      ) DELETE FROM documents WHERE id IN (SELECT id FROM subtree) AND deleted_at IS NOT NULL RETURNING id`, [params.id])
    for (const row of removed.rows) evictRoom(row.id)
    return { ok: true }
  })

  /*
   * The sweep, on demand. The timer already runs it on a schedule, but an admin
   * who has just changed the retention window should not have to wait a quarter
   * hour to see the effect, and the operation is one statement.
   */
  app.post('/api/v1/documents/trash/sweep', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    const admin = await pool.query("SELECT 1 FROM memberships WHERE workspace_id=$1 AND user_id=$2 AND role='admin'",
      [auth.user.workspaceId, auth.user.sub])
    if (!admin.rowCount) return fail(reply, 403, 'ADMIN_REQUIRED', 'Workspace administrator role is required.')
    try {
      const removed = await purgeExpiredTrash(pool, config.trashRetentionDays)
      for (const id of removed) evictRoom(id)
      return { ok: true, removed: removed.length, retentionDays: config.trashRetentionDays }
    } catch (error) {
      app.log.error(error, 'Trash sweep failed')
      return fail(reply, 500, 'SWEEP_FAILED', 'The trash could not be swept.')
    }
  })
}
