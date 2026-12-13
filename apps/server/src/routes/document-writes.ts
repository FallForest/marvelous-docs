import { z } from 'zod'
import type * as Y from 'yjs'
import type { FastifyInstance } from 'fastify'
import { pool } from '../core/db.js'
import { withTransaction } from '../core/transaction.js'
import { fail, parse } from '../core/http.js'
import { documentJson, recordActivity } from '../domain/access.js'
import { assertFolderParent, insertDocument } from '../domain/documents.js'
import { createYDoc, yState } from '../collaboration/ydoc.js'
import { applyPreparedRoomContent, prepareRoomContent, scheduleDocumentHistory, withRoomMutation } from '../collaboration/rooms.js'
import { noteHistoryEdit } from '../domain/history.js'
import { requireNode } from '../domain/guards.js'
import { readLiveDocument } from '../domain/live-document-read.js'
import { firstHeadingTitle, markdownToTiptap } from '../lib/markdown/index.js'
import { getTemplate } from '../lib/templates.js'
import { automaticDocumentTitle, savedDocumentTitle, UNTITLED_DOCUMENT } from '../lib/document-title.js'
import { contentSchema, idParams, uuidSchema } from './schemas.js'
import type { AuthRequest, DocumentRow } from '../core/types.js'
import type { RouteDeps } from './deps.js'

const MAX_IMPORT_CHARS = 2 * 1024 * 1024

/**
 * Document writes: create, import, update, duplicate, and the favorite toggle.
 *
 * Every content write validates against the server schema first, because the
 * stored JSON must stay renderable by the editor and the exporters.
 */
export function registerDocumentWriteRoutes(app: FastifyInstance, deps: RouteDeps) {
  app.post('/api/v1/documents', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    const input = parse(z.object({
      title: z.string().trim().min(1).max(500).optional(),
      titleMode: z.enum(['auto', 'manual']).optional(),
      kind: z.enum(['document', 'folder']).default('document'),
      parentId: uuidSchema.optional().nullable(),
      content: contentSchema.optional(),
      templateId: z.string().trim().min(1).max(64).optional(),
    }), request.body)
    if (!input) return fail(reply, 400, 'INVALID_INPUT', 'Provide valid document fields and either content or templateId.')

    const kind = input.kind ?? 'document'
    if (kind === 'folder' && !input.title) return fail(reply, 400, 'INVALID_INPUT', 'Folders require a title.')
    if (kind === 'folder' && input.titleMode === 'auto') return fail(reply, 400, 'INVALID_INPUT', 'Folders require a manual title.')
    if (kind === 'folder' && (input.content || input.templateId)) return fail(reply, 400, 'INVALID_INPUT', 'Folder content is managed by the server and must not be supplied.')
    if (kind === 'document' && !input.content && !input.templateId) return fail(reply, 400, 'INVALID_INPUT', 'Documents require schemaVersion 1 content or a templateId.')
    if (input.content && input.templateId) return fail(reply, 400, 'INVALID_INPUT', 'Provide either content or templateId, not both.')

    let content: unknown = input.content
    let title = input.title
    if (input.templateId) {
      const template = getTemplate(input.templateId)
      if (!template) return fail(reply, 400, 'INVALID_INPUT', 'Unknown templateId.')
      content = template.content
      title = title ?? template.name
    }
    const titleMode = kind === 'folder' ? 'manual' : input.titleMode ?? (input.title !== undefined || input.templateId ? 'manual' : 'auto')
    title = titleMode === 'auto' ? automaticDocumentTitle(content) : title ?? UNTITLED_DOCUMENT
    if (kind === 'folder') content = { schemaVersion: 1, doc: { type: 'doc', content: [] } }

    let initialDoc: Y.Doc | null = null
    if (kind === 'document') {
      try { initialDoc = createYDoc((content as { doc: unknown }).doc, { validateNative: true }) }
      catch { return fail(reply, 400, 'INVALID_CONTENT', 'Document content does not match the supported Tiptap schema.') }
    }
    if (!await assertFolderParent(auth, input.parentId ?? null, reply)) { initialDoc?.destroy(); return }

    const row = await insertDocument(auth, title, kind, input.parentId ?? null, content, initialDoc, titleMode)
    initialDoc?.destroy()
    return reply.code(201).send({ document: documentJson(row) })
  })

  app.post('/api/v1/documents/import', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    const input = parse(z.object({
      format: z.literal('markdown').default('markdown'),
      title: z.string().trim().min(1).max(500).optional(),
      parentId: uuidSchema.optional().nullable(),
      markdown: z.string().max(MAX_IMPORT_CHARS),
    }), request.body)
    if (!input) return fail(reply, 400, 'INVALID_INPUT', 'Provide format "markdown", the markdown source, and an optional title and parentId.')
    if (!input.markdown.trim()) return fail(reply, 400, 'INVALID_INPUT', 'markdown must not be empty.')
    if (Buffer.byteLength(input.markdown, 'utf8') > MAX_IMPORT_CHARS) return fail(reply, 400, 'INVALID_INPUT', 'Markdown imports are limited to 2 MB.')

    const document = markdownToTiptap(input.markdown)
    let initialDoc: Y.Doc
    try { initialDoc = createYDoc(document) }
    catch { return fail(reply, 400, 'INVALID_CONTENT', 'Imported Markdown cannot be represented with the server editor schema.') }
    if (!await assertFolderParent(auth, input.parentId ?? null, reply)) { initialDoc.destroy(); return }

    const title = (input.title ?? firstHeadingTitle(document) ?? 'Imported document').slice(0, 500).trim() || 'Imported document'
    const row = await insertDocument(auth, title, 'document', input.parentId ?? null, { schemaVersion: 1, doc: document }, initialDoc)
    initialDoc.destroy()
    return reply.code(201).send({ document: documentJson(row) })
  })

  /*
   * Throttled because it is the one endpoint that can be driven in a loop: a
   * scripted client holding a valid token could otherwise rewrite a document
   * thousands of times a minute, and every write bumps the version, appends a
   * history row and rebuilds the search index. 120/min is far above what the
   * editor produces (its autosave debounce is 700ms and it stops when idle) and
   * far below what a runaway loop looks like.
   */
  app.put('/api/v1/documents/:id', { preHandler: [deps.authenticate.preHandler, deps.rateLimit(120, 60 * 1000)] }, async (request, reply) => {
    const auth = request as AuthRequest
    const params = parse(idParams, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Document id must be a UUID.')

    /*
     * Authorise before queueing, not inside the mutation.
     *
     * `withRoomMutation` serialises every write for one document behind a single
     * promise. Doing the access check inside it put a database round trip between
     * taking the lock and using it - and a caller that reacts to that query (a
     * client retrying, a test observing the read) would queue a second write behind
     * the one waiting on it. One request could deadlock the document.
     *
     * The check itself is still authoritative: `requireNode` reads the row, and the
     * mutation re-reads it with `FOR UPDATE` before using `expectedVersion`, so a
     * permission revoked in between is caught by the version comparison rather than
     * by stale state.
     */
    const access = await requireNode(auth, reply, params.id, 'editor')
    if (!access) return

    return withRoomMutation(params.id, async (room) => {
    const input = parse(z.object({
      title: z.string().trim().min(1).max(500).optional(),
      parentId: uuidSchema.nullable().optional(),
      content: contentSchema.optional(),
      expectedVersion: z.number().int().positive(),
    }), request.body)
    if (!input || (input.title === undefined && input.parentId === undefined && input.content === undefined)) {
      return fail(reply, 400, 'INVALID_INPUT', 'At least one document field and expectedVersion are required.')
    }
    if (access.row.kind === 'folder' && input.content) return fail(reply, 400, 'INVALID_CONTENT', 'Folders do not store document content.')

    let replacementState: Buffer | null = null
    if (input.content) {
      try {
        const replacement = createYDoc(input.content.doc, { validateNative: true })
        replacementState = yState(replacement)
        replacement.destroy()
      } catch {
        return fail(reply, 400, 'INVALID_CONTENT', 'Document content does not match the supported Tiptap schema.')
      }
    }

    if (input.expectedVersion !== access.row.version) {
      return fail(reply, 409, 'VERSION_CONFLICT', `Document is at version ${access.row.version}; reload and retry.`)
    }
    if (input.parentId) {
      if (input.parentId === params.id) return fail(reply, 400, 'INVALID_PARENT', 'A folder cannot be moved into itself.')
      const parent = await pool.query('SELECT id,kind FROM documents WHERE id=$1 AND workspace_id=$2 AND id<>$3', [input.parentId, auth.user.workspaceId, params.id])
      if (!parent.rowCount || parent.rows[0]!.kind !== 'folder') return fail(reply, 400, 'INVALID_PARENT', 'Parent must be a folder in this workspace.')
      if (access.row.kind === 'folder') {
        const cycle = await pool.query(`WITH RECURSIVE subtree AS (
          SELECT id FROM documents WHERE parent_id=$1
          UNION ALL SELECT d.id FROM documents d JOIN subtree s ON d.parent_id=s.id
        ) SELECT 1 FROM subtree WHERE id=$2`, [params.id, input.parentId])
        if (cycle.rowCount) return fail(reply, 400, 'INVALID_PARENT', 'A folder cannot be moved inside one of its descendants.')
      }
    }

    const result = await withTransaction(async (client) => {
      const current = await client.query<DocumentRow>('SELECT * FROM documents WHERE id=$1 AND workspace_id=$2 FOR UPDATE', [params.id, auth.user.workspaceId])
      if (!current.rowCount) return { failure: 'missing' as const }
      const old = current.rows[0]!
      // Re-check inside the row lock: another writer may have won the race.
      if (old.version !== input.expectedVersion) {
        return { failure: 'version' as const, version: old.version }
      }
      const naming = savedDocumentTitle(old.title, old.title_mode, input.content ?? old.content, input.title)
      const prepared = room && input.content ? prepareRoomContent(room, input.content.doc) : undefined
      const updated = await client.query<DocumentRow>(`UPDATE documents SET title=COALESCE($2,title), parent_id=CASE WHEN $3 THEN $4 ELSE parent_id END,
        content=COALESCE($5,content), yjs_state=COALESCE($7,yjs_state), title_mode=$8, version=version+1, updated_by=$6, updated_at=now() WHERE id=$1 RETURNING *`,
        [params.id, naming.title, input.parentId !== undefined, input.parentId ?? null, input.content ?? null, auth.user.sub, prepared?.state ?? replacementState, naming.titleMode])
      const changed = await noteHistoryEdit(client, old, updated.rows[0]!)
      return { failure: null, old, updated: updated.rows[0]!, changed, prepared }
    })

    if (result.failure === 'missing') return fail(reply, 404, 'NOT_FOUND', 'Document was not found.')
    if (result.failure === 'version') return fail(reply, 409, 'VERSION_CONFLICT', `Document is at version ${result.version}; reload and retry.`)

    // withTransaction releases its client after COMMIT; post-commit work below
    // may use pool.query and must remain possible when the pool has one client.
    if (room && result.prepared) applyPreparedRoomContent(room, result.prepared)
    void scheduleDocumentHistory(params.id)
    if (input.title !== undefined && result.old.title !== result.updated.title) await recordActivity(params.id, auth.user.sub, 'rename', app.log, { beforeTitle: result.old.title, afterTitle: result.updated.title })
    if (result.old.parent_id !== result.updated.parent_id) await recordActivity(params.id, auth.user.sub, 'move', app.log, { fromParentId: result.old.parent_id, toParentId: result.updated.parent_id })
    if (input.content && result.changed) await recordActivity(params.id, auth.user.sub, 'edit', app.log)
    return { document: documentJson(result.updated) }
    })
  })

  app.post('/api/v1/documents/:id/duplicate', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    const params = parse(idParams, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Document id must be a UUID.')
    const input = parse(z.object({
      title: z.string().trim().min(1).max(500).optional(),
      parentId: uuidSchema.nullable().optional(),
    }), request.body ?? {})
    if (!input) return fail(reply, 400, 'INVALID_INPUT', 'Optional title and parentId must be valid when supplied.')

    // Editing rights, not viewing: the copy is created with the caller as owner,
    // so letting a viewer duplicate a restricted document would let them grant
    // themselves access and re-share it.
    const access = await readLiveDocument(params.id, () => requireNode(auth, reply, params.id, 'editor'))
    if (!access) return
    if (access.role === 'none') return fail(reply, 403, 'FORBIDDEN', 'You do not have permission for this operation.')
    if (access.row.kind !== 'document') return fail(reply, 400, 'NOT_A_DOCUMENT', 'Folders cannot be duplicated.')

    const parentId = input.parentId !== undefined ? input.parentId : access.row.parent_id
    if (!await assertFolderParent(auth, parentId, reply)) return

    const title = (input.title ?? `${access.row.title} (copy)`).slice(0, 500)
    let initialDoc: Y.Doc
    try { initialDoc = createYDoc((access.row.content as { doc: unknown }).doc) }
    catch { return fail(reply, 409, 'INVALID_STORED_CONTENT', 'The source document cannot be copied with the current editor schema.') }

    const row = await insertDocument(auth, title, 'document', parentId, access.row.content, initialDoc)
    initialDoc.destroy()
    return reply.code(201).send({ document: documentJson(row) })
  })

  app.put('/api/v1/documents/:id/favorite', deps.authenticate, async (request, reply) => {
    const auth = request as AuthRequest
    const params = parse(idParams, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Document id must be a UUID.')
    if (!await requireNode(auth, reply, params.id)) return

    const input = parse(z.object({ favorite: z.boolean() }), request.body)
    if (!input) return fail(reply, 400, 'INVALID_INPUT', 'favorite must be boolean.')
    if (input.favorite) {
      await pool.query('INSERT INTO document_favorites(document_id,user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [params.id, auth.user.sub])
    } else {
      await pool.query('DELETE FROM document_favorites WHERE document_id=$1 AND user_id=$2', [params.id, auth.user.sub])
    }
    return { favorite: input.favorite }
  })
}
