import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { settle, socketUrl } from './socket-url.js'

/**
 * The AI project endpoints, through Fastify.
 *
 * `ai-projects.ts` decides visibility and write permission with its own
 * lookup over the `ai_project_access` view, so the rules are not spelled out
 * anywhere else: the service is not owner-only for reads, is owner-only for
 * delete, and downgrades an `edit` member to instructions on update. A test
 * that only asserted 200 would pass with the wrong branch of the single UPDATE
 * statement in place, which is why each role's reach is asserted separately.
 * `ai-shares.ts` is covered only through the chat-in-a-shared-project refusal,
 * because that is the part of it a project can change.
 *
 * PostgreSQL is real (PGlite over its wire-compatible socket): the composite
 * foreign key that removes a project's chats, the access view, and the single
 * statement the update uses all run unmodified. Only the files this surface
 * needs are replayed, in dependency order; `CREATE EXTENSION` is stripped
 * because the engine has no pgcrypto.
 */

const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const OTHER_WORKSPACE = '11111111-1111-4111-8111-222222222222'
const OWNER = '22222222-2222-4222-8222-222222222222'
const EDITOR = '33333333-3333-4333-8333-333333333333'
const CHATTER = '44444444-4444-4444-8444-444444444444'
const STRANGER = '55555555-5555-4555-8555-555555555555'
const OUTSIDE = '66666666-6666-4666-8666-666666666666'
const PASSWORD = 'ai-projects-route-password'

let app: FastifyInstance
let db: PGlite
let server: PGLiteSocketServer
let pool: Pool
const tokens: Record<'owner' | 'editor' | 'chatter' | 'stranger' | 'outside', string> = {
  owner: '', editor: '', chatter: '', stranger: '', outside: '',
}

test.before(async () => {
  db = new PGlite()
  const strip = (sql: string) => sql.replace(/CREATE EXTENSION[^;]+;/gi, '')
  const dir = new URL('../migrations/', import.meta.url)
  const files = [
    // The workspace/user schema every other file references.
    '001_initial.sql',
    '009_ai_chat_history.sql',
    '014_ai_chat_pins.sql',
    '015_ai_projects.sql',
    '016_ai_project_sources.sql',
    '021_ai_project_document_sources.sql',
    '017_ai_project_memory.sql',
    '018_ai_project_members.sql',
    '019_ai_study_mode.sql',
    '023_ai_project_pins.sql',
    // The chat-scoped share table used by the shared-project refusal.
    '012_ai_chat_shares.sql',
  ]
  for (const name of files) await db.exec(strip(await readFile(new URL(name, dir), 'utf8')))

  await db.query('INSERT INTO workspaces(id,name) VALUES ($1,$2),($3,$4)', [WORKSPACE, 'AI projects fixture', OTHER_WORKSPACE, 'Other workspace'])
  const accounts: Array<[string, string, string]> = [
    [OWNER, 'ai-owner@example.test', 'Project owner'],
    [EDITOR, 'ai-editor@example.test', 'Project editor'],
    [CHATTER, 'ai-chatter@example.test', 'Project chatter'],
    [STRANGER, 'ai-stranger@example.test', 'Unrelated member'],
    [OUTSIDE, 'ai-outside@example.test', 'Other workspace member'],
  ]
  const { passwordHash } = await import('../src/core/security.js')
  const hash = await passwordHash(PASSWORD)
  for (const [id, email, name] of accounts) {
    await db.query('INSERT INTO users(id,email,name,password_hash) VALUES ($1,$2,$3,$4)', [id, email, name, hash])
  }
  await db.query("INSERT INTO memberships(workspace_id,user_id,role) VALUES ($1,$2,'member'),($1,$3,'member'),($1,$4,'member'),($1,$5,'member'),($6,$7,'member')",
    [WORKSPACE, OWNER, EDITOR, CHATTER, STRANGER, OTHER_WORKSPACE, OUTSIDE])

  server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' })
  await server.start()

  // The port is assigned by the OS: a fixed one collides with the suite that ran
  // before, and a killed-but-lingering process blocks the next run with EADDRINUSE.
  process.env.DATABASE_URL = socketUrl(server)
  process.env.JWT_SECRET = 'ai-projects-route-secret-that-is-long-enough'
  pool = (await import('../src/core/db.js')).pool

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

  const login = async (email: string) => {
    const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: PASSWORD } })
    assert.equal(response.statusCode, 200, response.body)
    return response.json().token as string
  }
  tokens.owner = await login('ai-owner@example.test')
  tokens.editor = await login('ai-editor@example.test')
  tokens.chatter = await login('ai-chatter@example.test')
  tokens.stranger = await login('ai-stranger@example.test')
  tokens.outside = await login('ai-outside@example.test')
})

test.after(async () => {
  await settle('close(app)', app?.close())
  await settle('pool.end', pool?.end())
  await settle('stop(server)', server?.stop())
  await settle('close(db)', db?.close())
})

const auth = (bearer: string) => ({ authorization: 'Bearer ' + bearer })
const as = (who: keyof typeof tokens) => auth(tokens[who])

const createProject = (payload: Record<string, unknown>, who: keyof typeof tokens = 'owner') =>
  app.inject({ method: 'POST', url: '/api/v1/ai/projects', headers: as(who), payload })

const listProjects = (who: keyof typeof tokens) =>
  app.inject({ method: 'GET', url: '/api/v1/ai/projects', headers: as(who) })

const updateProject = (id: string, payload: Record<string, unknown>, who: keyof typeof tokens) =>
  app.inject({ method: 'PUT', url: '/api/v1/ai/projects/' + id, headers: as(who), payload })

const deleteProject = (id: string, who: keyof typeof tokens) =>
  app.inject({ method: 'DELETE', url: '/api/v1/ai/projects/' + id, headers: as(who) })

const listIds = (response: { body: string }) =>
  JSON.parse(response.body).projects.map((project: { id: string }) => project.id)

/** Shares a project at the given role, the way the member routes do. */
async function share(projectId: string, userId: string, role: 'chat' | 'edit') {
  await pool.query('INSERT INTO ai_project_members(project_id,workspace_id,user_id,role) VALUES ($1,$2,$3,$4)', [projectId, WORKSPACE, userId, role])
  await pool.query('UPDATE ai_projects SET is_shared=true WHERE id=$1', [projectId])
}

test('a project is created under its owner and appears only in that owner\'s list', async () => {
  const created = await createProject({ name: '  调研资料  ', instructions: '  用中文回答  ' })
  assert.equal(created.statusCode, 201, created.body)
  const project = created.json().project
  assert.equal(project.name, '调研资料', 'the name is stored trimmed')
  assert.equal(project.instructions, '用中文回答')
  assert.equal(project.role, 'owner')
  assert.equal(project.isShared, false)
  assert.equal(project.memoryMode, 'project-only', 'a create body without memoryMode gets the new-project default')
  assert.equal(created.headers['cache-control'], 'no-store')

  assert.ok(listIds(await listProjects('owner')).includes(project.id))
  // A same-workspace member without a project row cannot see it, so the list is
  // empty for them rather than merely filtered by id.
  assert.deepEqual(listIds(await listProjects('stranger')), [])
  assert.deepEqual(listIds(await listProjects('outside')), [])

  const invalid = await createProject({ name: '', instructions: '' })
  assert.equal(invalid.statusCode, 400, invalid.body)
  assert.equal(invalid.json().error.code, 'INVALID_INPUT')
})

test('the creator may rename, re-instruct and delete, and nobody else can touch it', async () => {
  const project = (await createProject({ name: '可以被改的项目', instructions: '初始说明' })).json().project

  const renamed = await updateProject(project.id, { name: '改过的名字', instructions: '新的说明', memoryMode: 'default' }, 'owner')
  assert.equal(renamed.statusCode, 200, renamed.body)
  assert.equal(renamed.json().project.name, '改过的名字')
  assert.equal(renamed.json().project.instructions, '新的说明')
  assert.equal(renamed.json().project.memoryMode, 'default', 'only the owner chooses the memory mode')

  // An unrelated member and a member of another workspace get the same generic
  // 404: the row must be undiscoverable, not merely forbidden.
  for (const who of ['stranger', 'outside'] as const) {
    const denied = await updateProject(project.id, { name: '不该成功的名字', instructions: '' }, who)
    assert.equal(denied.statusCode, 404, who + ': ' + denied.body)
    assert.equal(denied.json().error.code, 'PROJECT_NOT_FOUND')
    const deleted = await deleteProject(project.id, who)
    assert.equal(deleted.statusCode, 404, who + ': ' + deleted.body)
    assert.equal(deleted.json().error.code, 'PROJECT_NOT_FOUND')
  }

  // The refused writes left the row exactly as the owner last set it.
  const stored = await pool.query('SELECT name, instructions, memory_mode FROM ai_projects WHERE id=$1', [project.id])
  assert.deepEqual(stored.rows[0], { name: '改过的名字', instructions: '新的说明', memory_mode: 'default' })

  const removed = await deleteProject(project.id, 'owner')
  assert.equal(removed.statusCode, 204, removed.body)
  assert.equal(removed.body, '')
  assert.ok(!listIds(await listProjects('owner')).includes(project.id))
  assert.equal((await deleteProject(project.id, 'owner')).statusCode, 404, 'deleting twice reports the second as missing')
})

test('a chat member reads the project but every write is refused', async () => {
  const project = (await createProject({ name: '只读共享项目', instructions: '共享说明' })).json().project
  await share(project.id, CHATTER, 'chat')

  // The access view is what the list reads, so a chat member sees the project.
  assert.ok(listIds(await listProjects('chatter')).includes(project.id), 'a chat member is granted visibility')

  const blocked = await updateProject(project.id, { name: '越权改名', instructions: '越权说明' }, 'chatter')
  assert.equal(blocked.statusCode, 403, blocked.body)
  assert.equal(blocked.json().error.code, 'FORBIDDEN')

  // A chat member may not delete either: delete is owner-only, so the row stays.
  const deleted = await deleteProject(project.id, 'chatter')
  assert.equal(deleted.statusCode, 404, deleted.body)
  const stored = await pool.query('SELECT name, instructions FROM ai_projects WHERE id=$1', [project.id])
  assert.deepEqual(stored.rows[0], { name: '只读共享项目', instructions: '共享说明' })
})

test('project pins are personal, idempotent, and do not update the project', async () => {
  const project = (await createProject({ name: '个人项目钉选', instructions: '' })).json().project
  await share(project.id, CHATTER, 'chat')
  const before = await pool.query<{ updatedAt: Date }>('SELECT updated_at AS "updatedAt" FROM ai_projects WHERE id=$1', [project.id])
  const endpoint = `/api/v1/ai/projects/${project.id}/pin`
  const pin = async (who: 'owner' | 'chatter', pinned: boolean) => app.inject({ method: 'PUT', url: endpoint, headers: as(who), payload: { pinned } })

  const ownerPin = await pin('owner', true)
  assert.equal(ownerPin.statusCode, 200, ownerPin.body)
  assert.match(ownerPin.json().pinnedAt, /^\d{4}-\d\d-\d\dT/)
  const repeated = await pin('owner', true)
  assert.equal(repeated.json().pinnedAt, ownerPin.json().pinnedAt, 'pinning twice preserves the original timestamp')
  assert.equal((await listProjects('owner')).json().projects.find((p: { id: string }) => p.id === project.id).pinnedAt, ownerPin.json().pinnedAt)
  assert.equal((await listProjects('chatter')).json().projects.find((p: { id: string }) => p.id === project.id).pinnedAt, null)

  const memberPin = await pin('chatter', true)
  assert.equal(memberPin.statusCode, 200, memberPin.body)
  assert.notEqual(memberPin.json().pinnedAt, ownerPin.json().pinnedAt)
  assert.equal((await listProjects('chatter')).json().projects.find((p: { id: string }) => p.id === project.id).pinnedAt, memberPin.json().pinnedAt)
  assert.equal((await pool.query<{ updatedAt: Date }>('SELECT updated_at AS "updatedAt" FROM ai_projects WHERE id=$1', [project.id])).rows[0]!.updatedAt.toISOString(), before.rows[0]!.updatedAt.toISOString())

  assert.equal((await pin('chatter', false)).json().pinnedAt, null)
  const inaccessible = await app.inject({ method: 'PUT', url: `/api/v1/ai/projects/${randomUUID()}/pin`, headers: as('chatter'), payload: { pinned: true } })
  assert.equal(inaccessible.statusCode, 404)
  const deniedUnpin = await app.inject({ method: 'PUT', url: `/api/v1/ai/projects/${project.id}/pin`, headers: as('stranger'), payload: { pinned: false } })
  assert.equal(deniedUnpin.statusCode, 404, 'an inaccessible project is hidden for both pin and unpin')
})

test('workspace pinned chat view includes only the caller own accessible pins', async () => {
  const project = (await createProject({ name: '共享对话置顶', instructions: '' })).json().project
  await share(project.id, CHATTER, 'chat')
  const ownerChat = (await pool.query<{ id: string }>(
    "INSERT INTO ai_chats(workspace_id,user_id,title,project_id) VALUES ($1,$2,'Owner shared pin',$3) RETURNING id",
    [WORKSPACE, OWNER, project.id],
  )).rows[0]!.id
  const memberChat = (await pool.query<{ id: string }>(
    "INSERT INTO ai_chats(workspace_id,user_id,title,project_id) VALUES ($1,$2,'Member shared pin',$3) RETURNING id",
    [WORKSPACE, CHATTER, project.id],
  )).rows[0]!.id
  const unassignedChat = (await pool.query<{ id: string }>(
    "INSERT INTO ai_chats(workspace_id,user_id,title) VALUES ($1,$2,'Member unassigned pin') RETURNING id",
    [WORKSPACE, CHATTER],
  )).rows[0]!.id
  const pinChat = (id: string, who: 'owner' | 'chatter') => app.inject({ method: 'PUT', url: `/api/v1/ai/chats/${id}/pin`, headers: as(who), payload: { pinned: true } })
  await pinChat(ownerChat, 'owner')
  await pinChat(memberChat, 'chatter')
  await pinChat(unassignedChat, 'chatter')

  const memberAll = await app.inject({ method: 'GET', url: '/api/v1/ai/chats?projectId=' + project.id, headers: as('chatter') })
  assert.equal(memberAll.statusCode, 200, memberAll.body)
  const ownerSummary = memberAll.json().chats.find((chat: { id: string }) => chat.id === ownerChat)
  assert.equal(ownerSummary.pinnedAt, null, 'a shared listing does not expose another author pin timestamp')
  const ownerDetail = await app.inject({ method: 'GET', url: '/api/v1/ai/chats/' + ownerChat, headers: as('chatter') })
  assert.equal(ownerDetail.statusCode, 200, ownerDetail.body)
  assert.equal(ownerDetail.json().chat.pinnedAt, null, 'opening another author chat keeps their pin private')
  const memberPinned = await app.inject({ method: 'GET', url: '/api/v1/ai/chats?pinned=true', headers: as('chatter') })
  assert.equal(memberPinned.statusCode, 200, memberPinned.body)
  assert.deepEqual(new Set(memberPinned.json().chats.map((chat: { id: string }) => chat.id)), new Set([memberChat, unassignedChat]))
  assert.ok(memberPinned.json().chats.every((chat: { owned: boolean; pinnedAt: string | null }) => chat.owned && chat.pinnedAt))
  const ownerPinned = await app.inject({ method: 'GET', url: '/api/v1/ai/chats?pinned=true', headers: as('owner') })
  assert.deepEqual(ownerPinned.json().chats.map((chat: { id: string }) => chat.id), [ownerChat])

  await pool.query('DELETE FROM ai_project_members WHERE project_id=$1 AND user_id=$2', [project.id, CHATTER])
  const revoked = await app.inject({ method: 'GET', url: '/api/v1/ai/chats?pinned=true', headers: as('chatter') })
  assert.deepEqual(revoked.json().chats.map((chat: { id: string }) => chat.id), [unassignedChat], 'revoking project access removes project pins from workspace view')
})

test('an edit member may change instructions but never the name or the memory mode', async () => {
  const project = (await createProject({ name: '可协作项目', instructions: '原来的说明' })).json().project
  await share(project.id, EDITOR, 'edit')

  const updated = await updateProject(project.id, { name: '编辑者想改的名字', instructions: '编辑者补充的说明', memoryMode: 'default' }, 'editor')
  assert.equal(updated.statusCode, 200, updated.body)
  const result = updated.json().project
  assert.equal(result.instructions, '编辑者补充的说明', 'instructions are the one field an editor may change')
  assert.equal(result.name, '可协作项目', 'the name is owner-only')
  assert.equal(result.memoryMode, 'project-only', 'a shared project is always project-only, whatever the editor sends')
  assert.equal(result.role, 'edit')

  // The shared row is still owned by its creator.
  assert.equal((await deleteProject(project.id, 'editor')).statusCode, 404)
})

test('deleting a project takes its conversations with it', async () => {
  const project = (await createProject({ name: '带对话的项目', instructions: '' })).json().project
  const chat = await pool.query<{ id: string }>(
    "INSERT INTO ai_chats(workspace_id,user_id,title,project_id) VALUES ($1,$2,'项目里的对话',$3) RETURNING id",
    [WORKSPACE, OWNER, project.id],
  )
  const chatId = chat.rows[0]!.id
  const before = await pool.query('SELECT 1 FROM ai_chats WHERE id=$1', [chatId])
  assert.equal(before.rowCount, 1)

  // The deletion itself writes the row, so the cascade has to come from the
  // composite foreign key rather than from a second statement in the handler.
  assert.equal((await deleteProject(project.id, 'owner')).statusCode, 204)
  const after = await pool.query('SELECT 1 FROM ai_chats WHERE id=$1', [chatId])
  assert.equal(after.rowCount, 0, 'the project\'s chats were removed by the foreign key')
})

test('a chat in a shared project can never become a public link', async () => {
  const project = (await createProject({ name: '共享且不可公开', instructions: '' })).json().project
  const chat = await pool.query<{ id: string }>(
    "INSERT INTO ai_chats(workspace_id,user_id,title,project_id) VALUES ($1,$2,'共享项目里的对话',$3) RETURNING id",
    [WORKSPACE, OWNER, project.id],
  )

  // Private first: the same chat is shareable while the project stays private.
  const privateShare = await app.inject({ method: 'POST', url: '/api/v1/ai/chats/' + chat.rows[0]!.id + '/shares', headers: as('owner') })
  assert.equal(privateShare.statusCode, 201, privateShare.body)

  await share(project.id, EDITOR, 'edit')
  const sharedChat = await pool.query<{ id: string }>(
    "INSERT INTO ai_chats(workspace_id,user_id,title,project_id) VALUES ($1,$2,'共享后的对话',$3) RETURNING id",
    [WORKSPACE, OWNER, project.id],
  )
  const refused = await app.inject({ method: 'POST', url: '/api/v1/ai/chats/' + sharedChat.rows[0]!.id + '/shares', headers: as('owner') })
  assert.equal(refused.statusCode, 409, refused.body)
  assert.equal(refused.json().error.code, 'PROJECT_SHARED')
})

test('account share listing paginates only the authenticated owner and bulk revoke preserves other links', async () => {
  await pool.query('DELETE FROM ai_chat_shares')
  const chatsBefore = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM ai_chats')
  const rows: Array<{ id: string; chatId: string; token: string; creator: string; workspace: string; at: string; title: string }> = []
  const makeShare = async (creator: string, workspace: string, title: string, at: string, shareId = randomUUID()) => {
    const chatId = randomUUID()
    const id = shareId
    const token = randomUUID().replaceAll('-', '').slice(0, 32)
    await pool.query(
      `INSERT INTO ai_chats(id,workspace_id,user_id,title,messages) VALUES ($1,$2,$3,$4,'[]'::jsonb)`,
      [chatId, workspace, creator, title],
    )
    await pool.query(
      `INSERT INTO ai_chat_shares(id,chat_id,workspace_id,user_id,token_hash,snapshot,created_at)
       VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
      [id, chatId, workspace, creator, createHash('sha256').update(token).digest('hex'), JSON.stringify({ title, messages: [] }), at],
    )
    rows.push({ id, chatId, token, creator, workspace, at, title })
  }

  await makeShare(OWNER, WORKSPACE, 'Owner older', '2025-01-01T00:00:00.000101Z')
  await makeShare(OWNER, WORKSPACE, 'Owner newer', '2025-01-01T00:00:00.000202Z', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2')
  await makeShare(OWNER, WORKSPACE, 'Owner newest', '2025-01-01T00:00:00.000202Z', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3')
  await makeShare(EDITOR, WORKSPACE, 'Editor private link', '2025-01-01T00:00:00.000303Z')
  await makeShare(OUTSIDE, OTHER_WORKSPACE, 'Other workspace link', '2025-01-01T00:00:00.000404Z')

  const first = await app.inject({ method: 'GET', url: '/api/v1/ai/chat-shares?limit=2', headers: as('owner') })
  assert.equal(first.statusCode, 200, first.body)
  assert.equal(first.headers['cache-control'], 'private, no-store, max-age=0')
  assert.deepEqual(first.json().shares.map((share: any) => share.title), ['Owner newest', 'Owner newer'])
  assert.ok(first.json().nextCursor)
  assert.deepEqual(Object.keys(first.json().shares[0]).sort(), ['chatId', 'createdAt', 'id', 'title'])

  const second = await app.inject({
    method: 'GET',
    url: '/api/v1/ai/chat-shares?limit=2&cursor=' + encodeURIComponent(first.json().nextCursor),
    headers: as('owner'),
  })
  assert.deepEqual(second.json().shares.map((share: any) => share.title), ['Owner older'])
  assert.equal(second.json().nextCursor, null)
  const invalid = await app.inject({ method: 'GET', url: '/api/v1/ai/chat-shares?cursor=bad', headers: as('owner') })
  assert.equal(invalid.statusCode, 400)
  const unauthenticated = await app.inject({ method: 'GET', url: '/api/v1/ai/chat-shares' })
  assert.equal(unauthenticated.statusCode, 401)

  const revoked = await app.inject({ method: 'DELETE', url: '/api/v1/ai/chat-shares', headers: as('owner') })
  assert.equal(revoked.statusCode, 200, revoked.body)
  assert.deepEqual(revoked.json(), { revoked: 3 })
  const ownerList = await app.inject({ method: 'GET', url: '/api/v1/ai/chat-shares', headers: as('owner') })
  assert.deepEqual(ownerList.json().shares, [])
  for (const other of rows.filter((row) => row.creator !== OWNER)) {
    const stillPublic = await app.inject({ method: 'GET', url: '/api/v1/shared/ai/' + other.token })
    assert.equal(stillPublic.statusCode, 200, other.title)
  }
  const ownerPublic = await app.inject({ method: 'GET', url: '/api/v1/shared/ai/' + rows[0]!.token })
  assert.equal(ownerPublic.statusCode, 404)
  const chatCount = await pool.query<{ count: number }>('SELECT count(*)::int AS count FROM ai_chats')
  assert.equal(chatCount.rows[0]!.count, chatsBefore.rows[0]!.count + 5, 'revoking links keeps the original conversations')
})

test('document sources require viewer access and update one explicit snapshot per document', async () => {
  const project = (await createProject({ name: '文档快照项目', instructions: '' })).json().project
  await share(project.id, EDITOR, 'edit')
  const document = await pool.query<{ id: string }>(
    `INSERT INTO documents(workspace_id,title,kind,content,acl_restricted,created_by,updated_by)
     VALUES ($1,'标题 A','document',$2::jsonb,true,$3,$3) RETURNING id`,
    [WORKSPACE, JSON.stringify({ type: 'doc', content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '标题段落' }] },
      { type: 'paragraph', content: [{ type: 'text', text: '正文内容' }] },
    ] }), OWNER],
  )
  const documentId = document.rows[0]!.id
  await pool.query("INSERT INTO document_acl(document_id,user_id,role) VALUES ($1,$2,'owner')", [documentId, OWNER])

  const endpoint = '/api/v1/ai/projects/' + project.id + '/sources'
  const payload = { kind: 'document', documentId }
  const denied = await app.inject({ method: 'POST', url: endpoint, headers: as('editor'), payload })
  assert.equal(denied.statusCode, 403, denied.body)
  assert.equal(denied.json().error.code, 'FORBIDDEN')

  const added = await app.inject({ method: 'POST', url: endpoint, headers: as('owner'), payload })
  assert.equal(added.statusCode, 201, added.body)
  const first = added.json().source
  assert.equal(first.kind, 'document')
  assert.equal(first.documentId, documentId)
  const downloaded = await app.inject({ method: 'GET', url: endpoint + '/' + first.id, headers: as('owner') })
  assert.equal(downloaded.body, '标题段落\n\n正文内容')

  const retry = await app.inject({ method: 'POST', url: endpoint, headers: as('owner'), payload })
  assert.equal(retry.statusCode, 200, retry.body)
  assert.equal(retry.json().source.id, first.id)

  await pool.query("UPDATE documents SET title='标题 B', content=$2::jsonb WHERE id=$1", [documentId,
    JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '更新正文' }] }] })])
  const refreshed = await app.inject({ method: 'POST', url: endpoint, headers: as('owner'), payload })
  assert.equal(refreshed.statusCode, 200, refreshed.body)
  assert.equal(refreshed.json().source.id, first.id)
  assert.equal(refreshed.json().source.name, '标题 B')
  assert.equal((await pool.query("SELECT count(*)::int AS count FROM ai_project_sources WHERE project_id=$1 AND kind='document'", [project.id])).rows[0]!.count, 1)
})

test('every AI project route requires a session', async () => {
  const project = (await createProject({ name: '需要登录', instructions: '' })).json().project
  const routes = [
    ['GET', '/api/v1/ai/projects'],
    ['POST', '/api/v1/ai/projects'],
    ['PUT', '/api/v1/ai/projects/' + project.id],
    ['DELETE', '/api/v1/ai/projects/' + project.id],
  ] as const
  for (const [method, url] of routes) {
    const response = await app.inject({ method, url, ...(method === 'PUT' || method === 'POST' ? { payload: {} } : {}) })
    assert.equal(response.statusCode, 401, method + ' ' + url)
  }
})
