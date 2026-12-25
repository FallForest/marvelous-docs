import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { settle, socketUrl } from './socket-url.js'

/**
 * The ACL and public share-link endpoints, through Fastify.
 *
 * `sharing.ts` is the only place a member can rewrite somebody else's
 * permission and the only place a document becomes readable without an account,
 * yet nothing drove it through a request. The rules it encodes are not visible
 * from the handler's shape: the guard is the shared `requireDoc(…, 'owner')`,
 * the workspace check is a JOIN over `memberships`, and "who still sees this
 * document" is `visibleDocumentsCte`. Each of those would keep compiling after
 * the wrong one was loosened, so each is asserted here against a real database.
 *
 * PostgreSQL is real (PGlite over its wire-compatible socket), so the recursive
 * CTE and the JOIN over `memberships` run unmodified. Only the files this
 * surface needs are replayed, and `CREATE EXTENSION` is stripped because the
 * engine has no pgcrypto: 001 is the document/ACL schema, 002 the share-link
 * table, 004 the title mode the create route writes, 006 the activity row a
 * grant records.
 */

const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const OTHER_WORKSPACE = '11111111-1111-4111-8111-222222222222'
const OWNER = '22222222-2222-4222-8222-222222222222'
const EDITOR = '33333333-3333-4333-8333-333333333333'
const VIEWER = '44444444-4444-4444-8444-444444444444'
const STRANGER = '55555555-5555-4555-8555-555555555555'
const PASSWORD = 'sharing-route-password'

const BODY = { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph' }] } }

let app: FastifyInstance
let db: PGlite
let server: PGLiteSocketServer
let pool: Pool
let ownerToken = ''
let editorToken = ''
let viewerToken = ''
let strangerToken = ''

test.before(async () => {
  db = new PGlite()
  const strip = (sql: string) => sql.replace(/CREATE EXTENSION[^;]+;/gi, '')
  const dir = new URL('../migrations/', import.meta.url)
  for (const name of ['001_initial.sql', '002_share_links.sql', '004_document_title_mode.sql', '006_activity_history.sql']) {
    await db.exec(strip(await readFile(new URL(name, dir), 'utf8')))
  }

  // Two workspaces, four accounts: one document owner, one editor, one viewer
  // and a user who belongs to a different workspace entirely. The roles here are
  // workspace roles; `admin` is deliberately absent, because an administrator is
  // an owner of every document and would hide the ACL rules being tested.
  await db.query('INSERT INTO workspaces(id,name) VALUES ($1,$2),($3,$4)', [WORKSPACE, 'Sharing fixture', OTHER_WORKSPACE, 'Other workspace'])
  const accounts: Array<[string, string, string]> = [
    [OWNER, 'owner@example.test', 'Document owner'],
    [EDITOR, 'editor@example.test', 'Editor'],
    [VIEWER, 'viewer@example.test', 'Viewer'],
    [STRANGER, 'stranger@example.test', 'Outsider'],
  ]
  const { passwordHash } = await import('../src/core/security.js')
  const hash = await passwordHash(PASSWORD)
  for (const [id, email, name] of accounts) {
    await db.query('INSERT INTO users(id,email,name,password_hash) VALUES ($1,$2,$3,$4)', [id, email, name, hash])
  }
  await db.query("INSERT INTO memberships(workspace_id,user_id,role) VALUES ($1,$2,'member'),($1,$3,'member'),($1,$4,'member'),($5,$6,'member')",
    [WORKSPACE, OWNER, EDITOR, VIEWER, OTHER_WORKSPACE, STRANGER])

  server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' })
  await server.start()

  // The port is assigned by the OS: a fixed one collides with the suite that ran
  // before, and a killed-but-lingering process blocks the next run with EADDRINUSE.
  process.env.DATABASE_URL = socketUrl(server)
  process.env.JWT_SECRET = 'sharing-route-secret-that-is-long-enough'
  process.env.UPLOAD_DIR = join(tmpdir(), 'mdocs-sharing-test-' + process.pid + '-' + Date.now())
  pool = (await import('../src/core/db.js')).pool

  const Fastify = (await import('fastify')).default
  const jwt = (await import('@fastify/jwt')).default
  const { UPLOAD_MIME_TYPES } = await import('../src/routes/uploads.js')
  const { registerRoutes } = await import('../src/routes/index.js')
  const { fail } = await import('../src/core/http.js')

  app = Fastify({ logger: false })
  for (const type of UPLOAD_MIME_TYPES) {
    app.addContentTypeParser(type, { parseAs: 'buffer' }, (_request, body, done) => done(null, body))
  }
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

  const login = async (email: string) => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: PASSWORD } })
    assert.equal(response.statusCode, 200, response.body)
    return response.json().token as string
  }
  ownerToken = await login('owner@example.test')
  editorToken = await login('editor@example.test')
  viewerToken = await login('viewer@example.test')
  strangerToken = await login('stranger@example.test')
})

test.after(async () => {
  await settle('close(app)', app?.close())
  await settle('pool.end', pool?.end())
  await settle('stop(server)', server?.stop())
  await settle('close(db)', db?.close())
  if (process.env.UPLOAD_DIR) await rm(process.env.UPLOAD_DIR, { recursive: true, force: true }).catch(() => {})
})

const auth = (bearer: string) => ({ authorization: 'Bearer ' + bearer })

async function createDocument(title: string, bearer = ownerToken) {
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/documents',
    headers: auth(bearer),
    payload: { title, content: BODY },
  })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().document
}

const putAcl = (id: string, payload: Record<string, unknown>, bearer = ownerToken) =>
  app.inject({ method: 'PUT', url: '/api/v1/documents/' + id + '/acl', headers: auth(bearer), payload })

const getAcl = (id: string, bearer = ownerToken) =>
  app.inject({ method: 'GET', url: '/api/v1/documents/' + id + '/acl', headers: auth(bearer) })

const openDocument = (id: string, bearer: string) =>
  app.inject({ method: 'GET', url: '/api/v1/documents/' + id, headers: auth(bearer) })

const listDocuments = (bearer: string) =>
  app.inject({ method: 'GET', url: '/api/v1/documents', headers: auth(bearer) })

test('the owner grants a workspace member and reads the grant back', async () => {
  const document = await createDocument('授权给编辑')
  const granted = await putAcl(document.id, { userId: EDITOR, role: 'editor', restricted: true })
  assert.equal(granted.statusCode, 200, granted.body)
  assert.deepEqual(granted.json(), { ok: true })

  const acl = await getAcl(document.id)
  assert.equal(acl.statusCode, 200, acl.body)
  assert.equal(acl.json().restricted, true, 'the restriction flag the grant set is reported')
  const entry = acl.json().permissions.find((row: { userId: string }) => row.userId === EDITOR)
  assert.ok(entry, 'the granted member is listed: ' + acl.body)
  assert.equal(entry.role, 'editor')
  assert.equal(entry.email, 'editor@example.test', 'the list resolves the member, not a bare id')

  // The grant is what opens a restricted document, through the inherited-access
  // path in getDocumentAccess rather than a second hand-written check.
  assert.equal((await openDocument(document.id, editorToken)).statusCode, 200)
})

test('only an owner may read or rewrite the ACL', async () => {
  const document = await createDocument('权限不能自己改')
  assert.equal((await putAcl(document.id, { userId: EDITOR, role: 'editor', restricted: true })).statusCode, 200)
  assert.equal((await putAcl(document.id, { userId: VIEWER, role: 'viewer', restricted: true })).statusCode, 200)

  // An editor can edit the document; permission is a different right.
  const asEditor = await putAcl(document.id, { userId: EDITOR, role: 'owner' }, editorToken)
  assert.equal(asEditor.statusCode, 403, asEditor.body)
  assert.equal(asEditor.json().error.code, 'FORBIDDEN')
  assert.equal((await getAcl(document.id, editorToken)).statusCode, 403, 'reading the grant list is owner-only too')

  const asViewer = await putAcl(document.id, { userId: VIEWER, role: 'owner' }, viewerToken)
  assert.equal(asViewer.statusCode, 403, asViewer.body)
  assert.equal(asViewer.json().error.code, 'FORBIDDEN')

  // A refused call must not have applied any part of itself.
  const acl = await getAcl(document.id)
  assert.equal(acl.json().permissions.find((row: { userId: string }) => row.userId === EDITOR).role, 'editor')
  assert.equal(acl.json().permissions.find((row: { userId: string }) => row.userId === VIEWER).role, 'viewer')
})

test('a userId outside the workspace is refused instead of granted', async () => {
  const document = await createDocument('跨工作区授权')
  const response = await putAcl(document.id, { userId: STRANGER, role: 'viewer' })
  assert.equal(response.statusCode, 404, response.body)
  assert.equal(response.json().error.code, 'MEMBER_NOT_FOUND')

  const rows = await pool.query('SELECT 1 FROM document_acl WHERE document_id=$1 AND user_id=$2', [document.id, STRANGER])
  assert.equal(rows.rowCount, 0, 'a rejected grant leaves no ACL row behind')
})

test('the owner cannot remove their own owner role', async () => {
  const document = await createDocument('不能放弃所有权')
  for (const role of [null, 'editor', 'viewer']) {
    const response = await putAcl(document.id, { userId: OWNER, role })
    assert.equal(response.statusCode, 400, 'role=' + role + ': ' + response.body)
    assert.equal(response.json().error.code, 'OWNER_REQUIRED')
  }

  const rows = await pool.query('SELECT role FROM document_acl WHERE document_id=$1 AND user_id=$2', [document.id, OWNER])
  assert.equal(rows.rows[0]!.role, 'owner', 'the row survived every refused call')
})

test('restricting a document hides it from members who were not granted it', async () => {
  const document = await createDocument('限制访问的文档')
  // Granting through this endpoint is also what marks the document restricted,
  // so the two halves cannot drift apart.
  assert.equal((await putAcl(document.id, { userId: EDITOR, role: 'viewer', restricted: true })).statusCode, 200)

  const titled = (body: string) => JSON.parse(body).documents.map((row: { id: string }) => row.id)

  // The editor holds a grant, so both the tree and the detail load resolve.
  assert.ok(titled((await listDocuments(editorToken)).body).includes(document.id), 'a granted viewer still sees the row')
  assert.equal((await openDocument(document.id, editorToken)).statusCode, 200)

  // The viewer never received a row, so the tree drops it while the detail load
  // resolves to `none` and answers 403. The two halves are separate rules - the
  // CTE filters the list, requireDoc scores the role - and a change to either
  // one alone shows up as one of these assertions failing.
  assert.ok(!titled((await listDocuments(viewerToken)).body).includes(document.id), 'an ungranted member must not list it')
  const hidden = await openDocument(document.id, viewerToken)
  assert.equal(hidden.statusCode, 403, hidden.body)
  assert.equal(hidden.json().error.code, 'FORBIDDEN')

  // The owner keeps both, and a user from another workspace is outside the
  // workspace join entirely.
  assert.ok(titled((await listDocuments(ownerToken)).body).includes(document.id))
  assert.equal((await openDocument(document.id, strangerToken)).statusCode, 404)

  // Lifting the restriction re-opens the workspace default without another grant.
  assert.equal((await putAcl(document.id, { userId: EDITOR, role: null, restricted: false })).statusCode, 200)
  assert.ok(titled((await listDocuments(viewerToken)).body).includes(document.id))
  assert.equal((await openDocument(document.id, viewerToken)).statusCode, 200)
})

test('a share link reads publicly until it is revoked', async () => {
  const document = await createDocument('公开分享的文档')

  // Creating a capability is an owner action, exactly like changing the ACL.
  const asEditor = await app.inject({ method: 'POST', url: '/api/v1/documents/' + document.id + '/share-link', headers: auth(editorToken), payload: {} })
  assert.equal(asEditor.statusCode, 403, asEditor.body)

  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/documents/' + document.id + '/share-link',
    headers: auth(ownerToken),
    payload: { permission: 'viewer' },
  })
  assert.equal(created.statusCode, 201, created.body)
  const link = created.json().shareLink
  assert.ok(typeof link.token === 'string' && link.token.length >= 24, 'the capability is returned once')
  assert.equal(link.permission, 'viewer')

  // The list is an inventory of links, not a bag of capabilities.
  const listed = await app.inject({ method: 'GET', url: '/api/v1/documents/' + document.id + '/share-link', headers: auth(ownerToken) })
  assert.equal(listed.statusCode, 200, listed.body)
  assert.ok(listed.json().shareLinks.some((row: { id: string }) => row.id === link.id))
  assert.ok(!listed.body.includes(link.token), 'the token must never be listed again')

  // Anonymous read: the token is the whole credential.
  const shared = await app.inject({ method: 'GET', url: '/api/v1/shared/' + link.token })
  assert.equal(shared.statusCode, 200, shared.body)
  assert.equal(shared.json().document.title, '公开分享的文档')
  assert.equal(shared.headers['cache-control'], 'no-store')
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/shared/' + 'not-a-real-token-000000000000' })).statusCode, 404)

  const revoked = await app.inject({
    method: 'DELETE',
    url: '/api/v1/documents/' + document.id + '/share-link/' + link.id,
    headers: auth(ownerToken),
  })
  assert.equal(revoked.statusCode, 200, revoked.body)

  const afterRevoke = await app.inject({ method: 'GET', url: '/api/v1/shared/' + link.token })
  assert.equal(afterRevoke.statusCode, 404, 'a revoked link stops resolving')
  assert.equal(afterRevoke.json().error.code, 'SHARE_NOT_FOUND')
})

test('every sharing route requires a session', async () => {
  const document = await createDocument('需要登录')
  const routes = [
    ['GET', '/api/v1/documents/' + document.id + '/acl'],
    ['PUT', '/api/v1/documents/' + document.id + '/acl'],
    ['GET', '/api/v1/documents/' + document.id + '/share-link'],
    ['POST', '/api/v1/documents/' + document.id + '/share-link'],
    ['DELETE', '/api/v1/documents/' + document.id + '/share-link/' + '66666666-6666-4666-8666-666666666666'],
  ] as const
  for (const [method, url] of routes) {
    const response = await app.inject({ method, url, ...(method === 'PUT' || method === 'POST' ? { payload: {} } : {}) })
    assert.equal(response.statusCode, 401, method + ' ' + url)
  }
})

test('moving a document into a restricted or trashed folder is refused', async () => {
  const folder = await createDocument('受限目标文件夹')
  await pool.query('UPDATE documents SET acl_restricted=true WHERE id=$1', [folder.id])
  const doc = await createDocument('待移动文档', editorToken)

  const moveIntoRestricted = await app.inject({
    method: 'PUT',
    url: '/api/v1/documents/' + doc.id,
    headers: auth(editorToken),
    payload: { parentId: folder.id, expectedVersion: 1 },
  })
  assert.equal(moveIntoRestricted.statusCode, 404, moveIntoRestricted.body)

  await pool.query('UPDATE documents SET acl_restricted=false, deleted_at=now() WHERE id=$1', [folder.id])
  const moveIntoTrashed = await app.inject({
    method: 'PUT',
    url: '/api/v1/documents/' + doc.id,
    headers: auth(editorToken),
    payload: { parentId: folder.id, expectedVersion: 1 },
  })
  assert.equal(moveIntoTrashed.statusCode, 404, moveIntoTrashed.body)
})

test('SVG uploads are served as sandboxed attachments rather than inline XML', async () => {
  const upload = await app.inject({
    method: 'PUT',
    url: '/api/v1/uploads',
    headers: {
      ...auth(editorToken),
      'content-type': 'application/octet-stream',
      'x-file-name': 'xss.svg',
    },
    payload: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
  })
  assert.equal(upload.statusCode, 201, upload.body)
  const url = upload.json().file.url as string

  const download = await app.inject({ method: 'GET', url })
  assert.equal(download.statusCode, 200)
  assert.equal(download.headers['content-type'], 'application/octet-stream')
  assert.equal(download.headers['content-disposition'], 'attachment')
  assert.equal(download.headers['content-security-policy'], "default-src 'none'; sandbox")
})
