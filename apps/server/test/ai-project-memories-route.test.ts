import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { settle, socketUrl } from './socket-url.js'

const WORKSPACE = '11111111-1111-4111-8111-111111111111'
const OWNER = '22222222-2222-4222-8222-222222222222'
const EDITOR = '33333333-3333-4333-8333-333333333333'
const CHATTER = '44444444-4444-4444-8444-444444444444'
const STRANGER = '55555555-5555-4555-8555-555555555555'
const PASSWORD = 'ai-project-memories-route-password'

let app: FastifyInstance
let db: PGlite
let server: PGLiteSocketServer
let pool: Pool
const tokens: Record<'owner' | 'editor' | 'chatter' | 'stranger', string> = {
  owner: '', editor: '', chatter: '', stranger: '',
}

test.before(async () => {
  db = new PGlite()
  const strip = (sql: string) => sql.replace(/CREATE EXTENSION[^;]+;/gi, '')
  const dir = new URL('../migrations/', import.meta.url)
  const files = [
    '001_initial.sql',
    '009_ai_chat_history.sql',
    '011_ai_personalization.sql',
    '015_ai_projects.sql',
    '017_ai_project_memory.sql',
    '018_ai_project_members.sql',
    '022_ai_personal_history.sql',
    '024_ai_automatic_memory.sql',
    '025_ai_project_memory_timeline.sql',
    '026_ai_memory_enhancements.sql',
  ]
  for (const name of files) await db.exec(strip(await readFile(new URL(name, dir), 'utf8')))

  await db.query('INSERT INTO workspaces(id,name) VALUES ($1,$2)', [WORKSPACE, 'Memory route fixture'])
  const { passwordHash } = await import('../src/core/security.js')
  const hash = await passwordHash(PASSWORD)
  const accounts: Array<[string, string, string]> = [
    [OWNER, 'mem-owner@example.test', 'Owner'],
    [EDITOR, 'mem-editor@example.test', 'Editor'],
    [CHATTER, 'mem-chatter@example.test', 'Chatter'],
    [STRANGER, 'mem-stranger@example.test', 'Stranger'],
  ]
  for (const [id, email, name] of accounts) {
    await db.query('INSERT INTO users(id,email,name,password_hash) VALUES ($1,$2,$3,$4)', [id, email, name, hash])
    await db.query("INSERT INTO memberships(workspace_id,user_id,role) VALUES ($1,$2,'member')", [WORKSPACE, id])
  }

  server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 4 })
  await server.start()
  process.env.DATABASE_URL = socketUrl(server)
  process.env.JWT_SECRET = 'ai-project-memories-route-secret-long-enough'

  const Fastify = (await import('fastify')).default
  const jwt = (await import('@fastify/jwt')).default
  const { fail } = await import('../src/core/http.js')
  const { registerAuthRoutes } = await import('../src/routes/auth.js')
  const { registerAiProjectRoutes } = await import('../src/routes/ai-projects.js')
  const { registerAiProjectMemberRoutes } = await import('../src/routes/ai-project-members.js')
  const { registerAiProjectMemoryRoutes } = await import('../src/routes/ai-project-memories.js')
  const { registerAiPersonalityRoutes } = await import('../src/routes/ai-personality.js')
  pool = (await import('../src/core/db.js')).pool

  app = Fastify({ logger: false })
  await app.register(jwt, { secret: process.env.JWT_SECRET })
  app.decorate('authenticate', async function (request, reply) {
    try { await request.jwtVerify() }
    catch { return fail(reply, 401, 'UNAUTHENTICATED', 'A valid bearer token is required.') }
  })
  const deps = {
    authenticate: { preHandler: app.authenticate },
    rateLimit: (() => async () => undefined) as never,
  }
  const fakeAiSettings = async () => ({
    baseUrl: 'https://ai.example/v1',
    apiKey: 'synthetic-key',
    chatModel: 'test-model',
    responsesModel: '',
    imageBaseUrl: '',
    imageApiKey: '',
    imageModel: '',
    imageEditEnabled: false,
    timeoutMs: 30_000,
    classifierTimeoutMs: 10_000,
  })
  registerAuthRoutes(app, deps)
  registerAiProjectRoutes(app, deps)
  registerAiProjectMemberRoutes(app, deps)
  registerAiProjectMemoryRoutes(app, deps, fakeAiSettings)
  registerAiPersonalityRoutes(app, deps, fakeAiSettings)
  await app.ready()

  const login = async (email: string) => {
    const res = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { email, password: PASSWORD } })
    assert.equal(res.statusCode, 200)
    return (res.json() as { token: string }).token
  }
  tokens.owner = await login('mem-owner@example.test')
  tokens.editor = await login('mem-editor@example.test')
  tokens.chatter = await login('mem-chatter@example.test')
  tokens.stranger = await login('mem-stranger@example.test')
})

test.after(async () => {
  await settle('close(app)', app?.close())
  await settle('pool.end', pool?.end())
  await settle('stop(server)', server?.stop())
  await settle('close(db)', db?.close())
})

const authHeader = (token: string) => ({ authorization: `Bearer ${token}` })

test('project memory routes enforce owner/edit/chat/nonmember permissions', async () => {
  const created = await app.inject({
    method: 'POST',
    url: '/api/v1/ai/projects',
    headers: authHeader(tokens.owner),
    payload: { name: 'Shared Memory Project', instructions: '' },
  })
  assert.equal(created.statusCode, 201)
  const projectId = (created.json() as { project: { id: string } }).project.id

  await db.query(
    `INSERT INTO ai_project_members(workspace_id, project_id, user_id, role)
     VALUES ($1, $2, $3, 'edit'), ($1, $2, $4, 'chat')`,
    [WORKSPACE, projectId, EDITOR, CHATTER],
  )

  // Owner creates a project memory.
  const add = await app.inject({
    method: 'POST',
    url: `/api/v1/ai/projects/${projectId}/memories`,
    headers: authHeader(tokens.owner),
    payload: { text: '接口字段统一使用驼峰命名。', pinned: true },
  })
  assert.equal(add.statusCode, 201)
  const memoryId = (add.json() as { memory: { id: string; pinned: boolean } }).memory.id
  assert.equal((add.json() as { memory: { pinned: boolean } }).memory.pinned, true)

  // Duplicate is refused with 409.
  const dup = await app.inject({
    method: 'POST',
    url: `/api/v1/ai/projects/${projectId}/memories`,
    headers: authHeader(tokens.editor),
    payload: { text: '接口字段统一使用驼峰命名。' },
  })
  assert.equal(dup.statusCode, 409)

  // Editor can update; chatter can read (writable: false) but cannot write (403); stranger gets 404.
  const patch = await app.inject({
    method: 'PATCH',
    url: `/api/v1/ai/projects/${projectId}/memories/${memoryId}`,
    headers: authHeader(tokens.editor),
    payload: { text: '接口 JSON 字段统一使用驼峰命名。', pinned: false },
  })
  assert.equal(patch.statusCode, 200)
  assert.equal((patch.json() as { memory: { pinned: boolean } }).memory.pinned, false)

  const chatterGet = await app.inject({
    method: 'GET',
    url: `/api/v1/ai/projects/${projectId}/memories`,
    headers: authHeader(tokens.chatter),
  })
  assert.equal(chatterGet.statusCode, 200, chatterGet.body)
  assert.equal((chatterGet.json() as { writable: boolean; memories: unknown[] }).writable, false)
  assert.equal((chatterGet.json() as { memories: unknown[] }).memories.length, 1)

  const chatterPost = await app.inject({
    method: 'POST',
    url: `/api/v1/ai/projects/${projectId}/memories`,
    headers: authHeader(tokens.chatter),
    payload: { text: '不允许写入' },
  })
  assert.equal(chatterPost.statusCode, 403)

  const strangerGet = await app.inject({
    method: 'GET',
    url: `/api/v1/ai/projects/${projectId}/memories`,
    headers: authHeader(tokens.stranger),
  })
  assert.equal(strangerGet.statusCode, 404)

  const del = await app.inject({
    method: 'DELETE',
    url: `/api/v1/ai/projects/${projectId}/memories/${memoryId}`,
    headers: authHeader(tokens.owner),
  })
  assert.equal(del.statusCode, 204)
})

test('account memory PATCH and bulk DELETE stay owner-scoped', async () => {
  const create = await app.inject({
    method: 'POST',
    url: '/api/v1/ai/personality/memories',
    headers: authHeader(tokens.owner),
    payload: { text: '回答时先给结论。' },
  })
  assert.equal(create.statusCode, 201, create.body)
  const memoryId = (create.json() as { memory: { id: string } }).memory.id

  // Another user cannot patch owner's memory.
  const foreignPatch = await app.inject({
    method: 'PATCH',
    url: `/api/v1/ai/personality/memories/${memoryId}`,
    headers: authHeader(tokens.stranger),
    payload: { pinned: true },
  })
  assert.equal(foreignPatch.statusCode, 404)

  const ownerPatch = await app.inject({
    method: 'PATCH',
    url: `/api/v1/ai/personality/memories/${memoryId}`,
    headers: authHeader(tokens.owner),
    payload: { text: '回答时先给结论，再列要点。', pinned: true },
  })
  assert.equal(ownerPatch.statusCode, 200)
  assert.equal((ownerPatch.json() as { memory: { pinned: boolean; text: string } }).memory.pinned, true)
  assert.equal((ownerPatch.json() as { memory: { text: string } }).memory.text, '回答时先给结论，再列要点。')

  const clear = await app.inject({
    method: 'DELETE',
    url: '/api/v1/ai/personality/memories?scope=all',
    headers: authHeader(tokens.owner),
  })
  assert.equal(clear.statusCode, 200)
  assert.equal((clear.json() as { deleted: number }).deleted, 1)
})

test('on-demand consolidate and project sync endpoints apply LLM memory ops', async (t) => {
  // Seed two overlapping account memories for consolidation.
  const m1 = await app.inject({
    method: 'POST',
    url: '/api/v1/ai/personality/memories',
    headers: authHeader(tokens.owner),
    payload: { text: '我偏好用中文回答。' },
  })
  const m2 = await app.inject({
    method: 'POST',
    url: '/api/v1/ai/personality/memories',
    headers: authHeader(tokens.owner),
    payload: { text: '回答时请使用中文并保持简洁。' },
  })
  const id1 = (m1.json() as { memory: { id: string } }).memory.id
  const id2 = (m2.json() as { memory: { id: string } }).memory.id

  t.mock.method(globalThis, 'fetch', async () =>
    new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              ops: [
                { op: 'update', targetId: id2, text: '偏好用简洁的中文回答。' },
                { op: 'delete', targetId: id1 },
              ],
            }),
          },
          finish_reason: 'stop',
        }],
      }),
      { headers: { 'Content-Type': 'application/json' } },
    ),
  )

  const consolidated = await app.inject({
    method: 'POST',
    url: '/api/v1/ai/personality/memories/consolidate',
    headers: authHeader(tokens.owner),
    payload: {},
  })
  assert.equal(consolidated.statusCode, 200, consolidated.body)
  const body = consolidated.json() as { applied: Array<{ op: string }>; memories: Array<{ id: string; text: string }> }
  assert.equal(body.applied.length, 2)
  assert.equal(body.memories.length, 1)
  assert.equal(body.memories[0]?.text, '偏好用简洁的中文回答。')
})
