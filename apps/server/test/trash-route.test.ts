import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { settle, socketUrl } from './socket-url.js'

/**
 * The trash endpoints, through Fastify.
 *
 * `trash.test.ts` proves the statement; this proves the surface around it: the
 * list carries a deadline, emptying the bin respects visibility, and a member
 * cannot sweep the whole workspace. PostgreSQL is real (PGlite over its
 * wire-compatible socket), so the API's own pool and migrations run unmodified.
 */

let app: import('fastify').FastifyInstance
let db: PGlite
let server: PGLiteSocketServer
let pool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>; end: () => Promise<void> }
let adminToken = ''
let memberToken = ''

test.before(async () => {
  db = new PGlite()
  const strip = (sql: string) => sql.replace(/CREATE EXTENSION[^;]+;/gi, '')
  const dir = new URL('../migrations/', import.meta.url)
  for (const name of ['001_initial.sql', '002_share_links.sql', '003_full_text_search.sql']) {
    await db.exec(strip(await readFile(new URL(name, dir), 'utf8')))
  }

  server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' })
  await server.start()

  // The port is assigned by the OS: a fixed one collides with the suite that ran
  // before, and a killed-but-lingering process blocks the next run with EADDRINUSE.
  process.env.DATABASE_URL = socketUrl(server)
  process.env.JWT_SECRET = 'trash-route-secret-that-is-long-enough'
  process.env.BOOTSTRAP_ADMIN_EMAIL = 'admin@example.com'
  process.env.BOOTSTRAP_ADMIN_PASSWORD = 'correct horse battery staple'
  process.env.BOOTSTRAP_ADMIN_NAME = 'Admin'
  process.env.TRASH_RETENTION_DAYS = '7'

  const dbModule = await import('../src/core/db.js')
  pool = dbModule.pool as unknown as typeof pool
  const rawQuery = pool.query.bind(pool)
  pool.query = ((sql: unknown, params?: unknown[]) =>
    rawQuery(typeof sql === 'string' ? strip(sql) : sql, params)) as typeof pool.query
  await dbModule.initializeWorkspace({ info: () => undefined }, { prepare: strip })

  const Fastify = (await import('fastify')).default
  const jwt = (await import('@fastify/jwt')).default
  const { registerRoutes } = await import('../src/routes/index.js')
  const { fail } = await import('../src/core/http.js')

  app = Fastify({ logger: false })
  await app.register(jwt, { secret: process.env.JWT_SECRET })
  app.decorate('authenticate', async function (request, reply) {
    try { await request.jwtVerify() }
    catch { return fail(reply, 401, 'UNAUTHENTICATED', 'A valid bearer token is required.') }
  })
  registerRoutes(app, {
    authenticate: { preHandler: app.authenticate },
    rateLimit: (() => async () => undefined) as never,
  })
  await app.ready()

  const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'admin@example.com', password: 'correct horse battery staple' } })
  assert.equal(login.statusCode, 200, login.body)
  adminToken = login.json().token

  const { passwordHash } = await import('../src/core/security.js')
  const ws = await pool.query('SELECT id FROM workspaces LIMIT 1')
  const member = await pool.query<{ id: string }>(
    'INSERT INTO users(email,name,password_hash) VALUES ($1,$2,$3) RETURNING id',
    ['member@example.com', 'Member', await passwordHash('correct horse battery staple')])
  await pool.query("INSERT INTO memberships(workspace_id,user_id,role) VALUES ($1,$2,'member')", [ws.rows[0]!.id, member.rows[0]!.id])
  const memberLogin = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email: 'member@example.com', password: 'correct horse battery staple' } })
  assert.equal(memberLogin.statusCode, 200, memberLogin.body)
  memberToken = memberLogin.json().token
})

test.after(async () => {
  await settle('close(app)', app?.close())
  await settle('pool.end', pool?.end())
  await settle('stop(server)', server?.stop())
  await settle('close(db)', db?.close())
})

const auth = (bearer: string) => ({ authorization: 'Bearer ' + bearer })

async function createDocument(title: string, restricted = false, bearer = adminToken) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/documents',
    headers: auth(bearer),
    payload: { title, content: { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph' }] } } },
  })
  assert.equal(response.statusCode, 201, response.body)
  const document = response.json().document
  if (restricted) await pool.query('UPDATE documents SET acl_restricted=true WHERE id=$1', [document.id])
  return document
}

async function trashIt(id: string) {
  const response = await app.inject({ method: 'DELETE', url: '/api/v1/documents/' + id, headers: auth(adminToken) })
  assert.equal(response.statusCode, 200, response.body)
}

/** The member's user id, for assertions that need to name a grant. */
async function memberId(): Promise<string> {
  const row = await pool.query('SELECT id FROM users WHERE email=$1', ['member@example.com'])
  return row.rows[0]!.id as string
}

const listTrash = (bearer = adminToken) =>
  app.inject({ method: 'GET', url: '/api/v1/documents/trash', headers: auth(bearer) })

test('the list states the retention window and each row\'s deadline', async () => {
  const doc = await createDocument('过期测试')
  await trashIt(doc.id)

  const response = await listTrash()
  assert.equal(response.statusCode, 200)
  assert.equal(response.json().retentionDays, 7, 'the configured window reaches the client')
  const row = response.json().documents.find((entry: { id: string }) => entry.id === doc.id)
  assert.ok(row, 'the trashed row is listed')
  assert.ok(row.expiresAt, 'each row carries its own deadline')
  const days = (Date.parse(row.expiresAt) - Date.now()) / 86_400_000
  assert.ok(days > 6.9 && days <= 7, 'the deadline is the delete time plus the window, got ' + days)
})

test('an id looks different from the literal /documents/trash route', async () => {
  // Neither path may be answered by the other: the empty call must not be
  // parsed as "delete document whose id is 'trash'".
  const bad = await app.inject({ method: 'DELETE', url: '/api/v1/documents/trash', headers: auth('not-a-real-token') })
  assert.equal(bad.statusCode, 401)
  assert.equal(bad.json().error.code, 'UNAUTHENTICATED')
})

test('emptying the bin removes only what the caller can see', async () => {
  const visible = await createDocument('可见')
  const hidden = await createDocument('受限', true)
  await trashIt(visible.id)
  await trashIt(hidden.id)

  const before = (await listTrash(adminToken)).json().documents.map((row: { id: string }) => row.id)
  assert.ok(before.includes(hidden.id) && before.includes(visible.id))

  // A member cannot see the restricted row, so emptying must not take it —
  // while every row they can see (including ones from earlier cases) goes.
  const asMember = await app.inject({ method: 'DELETE', url: '/api/v1/documents/trash', headers: auth(memberToken) })
  assert.equal(asMember.statusCode, 200, asMember.body)

  const after = (await listTrash(adminToken)).json().documents.map((row: { id: string }) => row.id)
  assert.ok(after.includes(hidden.id), 'the restricted row survives a member\'s empty')
  assert.ok(!after.includes(visible.id), 'the visible row went')
  assert.equal(asMember.json().removed, before.length - after.length)
})

test('an admin empties everything', async () => {
  await createDocument('清理一')
  await createDocument('清理二').then((doc) => trashIt(doc.id))
  await createDocument('清理三').then((doc) => trashIt(doc.id))

  const response = await app.inject({ method: 'DELETE', url: '/api/v1/documents/trash', headers: auth(adminToken) })
  assert.equal(response.statusCode, 200, response.body)
  assert.ok(response.json().removed >= 2, 'both rows were removed, got ' + response.json().removed)
  assert.deepEqual((await listTrash()).json().documents, [])
})

test('emptying an empty bin is a no-op, not an error', async () => {
  const response = await app.inject({ method: 'DELETE', url: '/api/v1/documents/trash', headers: auth(adminToken) })
  assert.equal(response.statusCode, 200)
  assert.equal(response.json().removed, 0)
})

test('the on-demand sweep is admin-only', async () => {
  const asMember = await app.inject({ method: 'POST', url: '/api/v1/documents/trash/sweep', headers: auth(memberToken) })
  assert.equal(asMember.statusCode, 403)
  assert.equal(asMember.json().error.code, 'ADMIN_REQUIRED')

  const asAdmin = await app.inject({ method: 'POST', url: '/api/v1/documents/trash/sweep', headers: auth(adminToken) })
  assert.equal(asAdmin.statusCode, 200, asAdmin.body)
  assert.equal(asAdmin.json().removed, 0, 'nothing is past the window yet')
  assert.equal(asAdmin.json().retentionDays, 7)
})

test('the sweep removes a row that is past the window', async () => {
  const doc = await createDocument('已过期')
  await trashIt(doc.id)
  // Backdate the delete, the one thing the API never does for you.
  await pool.query("UPDATE documents SET deleted_at=now() - interval '8 days' WHERE id=$1", [doc.id])

  const sweep = await app.inject({ method: 'POST', url: '/api/v1/documents/trash/sweep', headers: auth(adminToken) })
  assert.equal(sweep.statusCode, 200)
  assert.equal(sweep.json().removed, 1)

  const rows = await listTrash()
  assert.ok(!rows.json().documents.some((row: { id: string }) => row.id === doc.id))
})

/*
 * Purge used to answer 404 from an empty DELETE, so "no such row" and "not
 * allowed to touch it" were the same answer for the wrong reason. The owner test
 * now runs through the shared resolver, which reports a row the caller cannot
 * reach as 403 - the same verdict `requireNode` gives every other restricted
 * route. The important half is the second assertion in each case: the row is
 * still there afterwards.
 */
test('a permanent delete is refused for a row the caller cannot reach', async () => {
  const doc = await createDocument('受限且已删除', true)
  await trashIt(doc.id)

  const asMember = await app.inject({ method: 'DELETE', url: '/api/v1/documents/' + doc.id + '/permanent', headers: auth(memberToken) })
  assert.equal(asMember.statusCode, 403, 'a restricted row is not something a member may purge')
  assert.equal(asMember.json().error.code, 'FORBIDDEN')

  const stillThere = await pool.query('SELECT id FROM documents WHERE id=$1', [doc.id])
  assert.equal(stillThere.rows.length, 1, 'the row survives a member\'s attempt')
})

test('authorship alone is not enough: the grant is what decides', async () => {
  // The old query short-circuited on `d.created_by = $2`, so a document stayed
  // purgeable by its author even after that author's permission was taken away.
  // Permission in this codebase is the ACL row, not the fact that you typed it
  // first, so dropping the row drops the right to purge with it.
  const authored = await createDocument('我写的但权限已撤销', false, memberToken)
  await pool.query('DELETE FROM document_acl WHERE document_id=$1 AND user_id=$2', [authored.id, (await memberId())])
  await trashIt(authored.id)

  const asAuthor = await app.inject({ method: 'DELETE', url: '/api/v1/documents/' + authored.id + '/permanent', headers: auth(memberToken) })
  assert.equal(asAuthor.statusCode, 403, 'the author kept no grant, so they kept no right to purge')

  const stillThere = await pool.query('SELECT id FROM documents WHERE id=$1', [authored.id])
  assert.equal(stillThere.rows.length, 1)
})

test('an editor grant is not enough to destroy a document for good', async () => {
  // Trashing already needs `owner`; purging is irreversible and must never be
  // the easier operation.
  const doc = await createDocument('只有编辑权限')
  await pool.query("INSERT INTO document_acl(document_id,user_id,role) VALUES ($1,$2,'editor') ON CONFLICT (document_id,user_id) DO UPDATE SET role='editor'", [doc.id, await memberId()])
  await trashIt(doc.id)

  const asEditor = await app.inject({ method: 'DELETE', url: '/api/v1/documents/' + doc.id + '/permanent', headers: auth(memberToken) })
  assert.equal(asEditor.statusCode, 403)
  assert.equal((await pool.query('SELECT id FROM documents WHERE id=$1', [doc.id])).rows.length, 1)
})

test('an owner grant on a folder reaches the trashed rows inside it', async () => {
  // Inherited ownership is the rule everywhere else; purge now follows it too,
  // where the old query required a row on the document itself.
  const folder = await createDocument('共享文件夹', false, memberToken)
  const inside = await createDocument('文件夹子项')
  await pool.query('UPDATE documents SET parent_id=$2 WHERE id=$1', [inside.id, folder.id])
  await trashIt(inside.id)

  const asFolderOwner = await app.inject({ method: 'DELETE', url: '/api/v1/documents/' + inside.id + '/permanent', headers: auth(memberToken) })
  assert.equal(asFolderOwner.statusCode, 200, asFolderOwner.body)
  assert.equal((await pool.query('SELECT id FROM documents WHERE id=$1', [inside.id])).rows.length, 0)
})

test('a permanent delete of a restricted descendant is refused even when the document itself looks reachable', async () => {
  // The hand-written query looked only at this document's own ACL row and at
  // `created_by`, so a restriction set on the folder above it was never consulted.
  const folder = await createDocument('受限文件夹', true)
  const inside = await createDocument('文件夹里的文档')
  await pool.query('UPDATE documents SET parent_id=$2 WHERE id=$1', [inside.id, folder.id])
  await trashIt(inside.id)

  const asMember = await app.inject({ method: 'DELETE', url: '/api/v1/documents/' + inside.id + '/permanent', headers: auth(memberToken) })
  assert.equal(asMember.statusCode, 403)

  const stillThere = await pool.query('SELECT id FROM documents WHERE id=$1', [inside.id])
  assert.equal(stillThere.rows.length, 1)
})

test('the owner may purge a row that is already in the bin', async () => {
  // Created by the member, so the member holds the creator's ACL row.
  const doc = await createDocument('可以彻底删除', false, memberToken)
  await trashIt(doc.id)

  const response = await app.inject({ method: 'DELETE', url: '/api/v1/documents/' + doc.id + '/permanent', headers: auth(memberToken) })
  assert.equal(response.statusCode, 200, response.body)

  const gone = await pool.query('SELECT id FROM documents WHERE id=$1', [doc.id])
  assert.equal(gone.rows.length, 0)
})

test('a live document cannot be purged out from under its open tab', async () => {
  const doc = await createDocument('还活着')
  const response = await app.inject({ method: 'DELETE', url: '/api/v1/documents/' + doc.id + '/permanent', headers: auth(adminToken) })
  assert.equal(response.statusCode, 404, 'purge is only for rows already in the bin')
  assert.equal(response.json().error.code, 'NOT_FOUND')

  const alive = await pool.query('SELECT deleted_at FROM documents WHERE id=$1', [doc.id])
  assert.equal(alive.rows[0]!.deleted_at, null)
})

test('every trash route requires a session', async () => {
  for (const [method, url] of [['GET', '/api/v1/documents/trash'], ['DELETE', '/api/v1/documents/trash'], ['POST', '/api/v1/documents/trash/sweep']] as const) {
    const response = await app.inject({ method, url })
    assert.equal(response.statusCode, 401, method + ' ' + url)
  }
})

test('restoring a child inside a trashed restricted folder keeps it hidden and preserves protection after purge', async () => {
  const folder = await createDocument('受限回收站文件夹', true)
  const child = await createDocument('机密子节点')
  await pool.query('UPDATE documents SET parent_id=$2 WHERE id=$1', [child.id, folder.id])
  await trashIt(folder.id)

  const restore = await app.inject({ method: 'POST', url: '/api/v1/documents/' + child.id + '/restore', headers: auth(adminToken) })
  assert.equal(restore.statusCode, 200, restore.body)

  const listed = await app.inject({ method: 'GET', url: '/api/v1/documents', headers: auth(memberToken) })
  assert.equal(listed.statusCode, 200)
  assert.ok(!listed.json().documents.some((row: { id: string }) => row.id === child.id))

  const purged = await app.inject({ method: 'DELETE', url: '/api/v1/documents/' + folder.id + '/permanent', headers: auth(adminToken) })
  assert.equal(purged.statusCode, 200)

  const afterPurge = await app.inject({ method: 'GET', url: '/api/v1/documents/' + child.id, headers: auth(memberToken) })
  assert.equal(afterPurge.statusCode, 403, 'materialized restriction survives folder purge')
})

test('emptying the bin skips hidden restricted children and refuses viewer-only grants', async () => {
  const folder = await createDocument('公开回收站文件夹')
  const hiddenChild = await createDocument('隐藏受限子文档', true)
  await pool.query('UPDATE documents SET parent_id=$2 WHERE id=$1', [hiddenChild.id, folder.id])
  await trashIt(folder.id)

  const viewerDoc = await createDocument('仅可查看受限文档', true)
  await pool.query("INSERT INTO document_acl(document_id,user_id,role) VALUES ($1,$2,'viewer')", [viewerDoc.id, await memberId()])
  await trashIt(viewerDoc.id)

  const asMember = await app.inject({ method: 'DELETE', url: '/api/v1/documents/trash', headers: auth(memberToken) })
  assert.equal(asMember.statusCode, 200, asMember.body)

  const surviving = await pool.query<{ id: string }>('SELECT id FROM documents WHERE id = ANY($1::uuid[])', [[hiddenChild.id, viewerDoc.id]])
  assert.equal(surviving.rows.length, 2, 'both hidden restricted child and viewer-only restricted doc survive')
})
