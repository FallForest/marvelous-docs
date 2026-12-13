import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { Pool } from 'pg'

import { settle, socketUrl } from './socket-url.js'

const MIGRATION_FILES = [
  '001_initial.sql',
  '009_ai_chat_history.sql',
  '015_ai_projects.sql',
  '017_ai_project_memory.sql',
  '018_ai_project_members.sql'
]

const WORKSPACE_ID = randomUUID()
const OWNER_ID = randomUUID()
const MEMBER_ID = randomUUID()
const OUTSIDER_ID = randomUUID()
const PROJECT_ID = randomUUID()

type Caller = 'owner' | 'member' | 'outsider'
const CALLERS: Record<Caller, string> = { owner: OWNER_ID, member: MEMBER_ID, outsider: OUTSIDER_ID }

async function loadMigration(fileName: string): Promise<string> {
  const sql = await readFile(new URL(`../migrations/${fileName}`, import.meta.url), 'utf8')
  return fileName === '001_initial.sql' ? sql.replace(/CREATE EXTENSION[^;]+;/gi, '') : sql
}

test('project membership ACL: outsider hidden, chat read-only, edit shares but cannot evict, members can leave', async () => {
  const db = new PGlite()
  let app: FastifyInstance | undefined
  let server: PGLiteSocketServer | undefined
  let pool: Pool | undefined

  try {
    for (const fileName of MIGRATION_FILES) await db.exec(await loadMigration(fileName))

    const memberIds = [OWNER_ID, MEMBER_ID, OUTSIDER_ID]
    await db.query('INSERT INTO workspaces (id, name) VALUES ($1, $2)', [WORKSPACE_ID, 'Members Fixture'])
    // Three current workspace members: the owner, an invitee, and a user with
    // no access to the project at all.
    await db.query(
      `INSERT INTO users (id, email, name, password_hash)
       SELECT id, id || '@example.test', 'Fixture ' || left(id::text, 8), 'fixture-hash' FROM unnest($1::uuid[]) AS id`,
      [memberIds])
    await db.query(
      `INSERT INTO memberships (workspace_id, user_id, role)
       SELECT $1, id, 'member' FROM unnest($2::uuid[]) AS id`, [WORKSPACE_ID, memberIds])
    // Private project on ordinary default memory: the first invite must flip
    // both is_shared and the memory mode, later invites must not.
    await db.query(
      `INSERT INTO ai_projects (id, workspace_id, user_id, name, is_shared, memory_mode)
       VALUES ($1, $2, $3, 'Member Fixture Project', false, 'default')`, [PROJECT_ID, WORKSPACE_ID, OWNER_ID])

    server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 4 })
    await server.start()
    process.env.DATABASE_URL = socketUrl(server)
    pool = (await import('../src/core/db.js')).pool
    pool.options.max = 1
    const Fastify = (await import('fastify')).default
    const { registerAiProjectMemberRoutes } = await import('../src/routes/ai-project-members.js')

    app = Fastify({ logger: false })
    registerAiProjectMemberRoutes(app, {
      authenticate: {
        preHandler: async (request: FastifyRequest, reply) => {
          const caller = (request.headers.authorization ?? '').replace(/^Bearer /, '') as Caller
          const sub = CALLERS[caller]
          if (!sub) return reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: 'Bearer required.' } })
          Object.assign(request, { user: { sub, email: `${caller}@example.test`, workspaceId: WORKSPACE_ID } })
        }
      },
      rateLimit: (() => async () => undefined) as never
    })
    await app.ready()

    const base = `/api/v1/ai/projects/${PROJECT_ID}/members`
    const call = (caller: Caller, method: 'GET' | 'PUT' | 'DELETE', suffix = '', payload?: unknown) =>
      app!.inject({ method, url: base + suffix, headers: { authorization: `Bearer ${caller}` }, ...(payload === undefined ? {} : { payload }) })
    const state = async () =>
      (await pool!.query('SELECT is_shared, memory_mode FROM ai_projects WHERE id = $1', [PROJECT_ID])).rows[0]
    const ids = (response: { json: () => { members: { id: string }[] } }) => response.json().members.map((entry) => entry.id)

    // Same-workspace non-member: the project is indistinguishable from missing.
    const outsiderRead = await call('outsider', 'GET')
    assert.equal(outsiderRead.statusCode, 404, outsiderRead.body)
    assert.equal(outsiderRead.json().error.code, 'PROJECT_NOT_FOUND')

    // The owner invites the workspace member at chat level.
    const invited = await call('owner', 'PUT', `/${MEMBER_ID}`, { role: 'chat' })
    assert.equal(invited.statusCode, 200, invited.body)
    assert.equal(invited.json().member.role, 'chat')
    assert.equal(invited.json().member.isSelf, false)
    assert.deepEqual(await state(), { is_shared: true, memory_mode: 'project-only' })

    const ownerList = await call('owner', 'GET')
    assert.equal(ownerList.statusCode, 200, ownerList.body)
    assert.deepEqual(ids(ownerList), [OWNER_ID, MEMBER_ID])
    assert.equal(ownerList.json().members[1].role, 'chat')

    // A chat member can read the project but can never share it.
    assert.equal((await call('member', 'GET')).statusCode, 200)
    const chatInvite = await call('member', 'PUT', `/${OUTSIDER_ID}`, { role: 'chat' })
    assert.equal(chatInvite.statusCode, 403, chatInvite.body)
    assert.equal((await call('outsider', 'GET')).statusCode, 404, 'a forbidden invite must not grant access')

    // The owner promotes the member to edit.
    const promoted = await call('owner', 'PUT', `/${MEMBER_ID}`, { role: 'edit' })
    assert.equal(promoted.statusCode, 200, promoted.body)
    assert.equal(promoted.json().member.role, 'edit')

    // Edit may invite another workspace member without resetting sharing.
    const secondInvite = await call('member', 'PUT', `/${OUTSIDER_ID}`, { role: 'chat' })
    assert.equal(secondInvite.statusCode, 200, secondInvite.body)
    assert.equal((await call('outsider', 'GET')).statusCode, 200)
    assert.deepEqual(await state(), { is_shared: true, memory_mode: 'project-only' })

    // Edit may remove themselves, never another member.
    const evict = await call('member', 'DELETE', `/${OUTSIDER_ID}`)
    assert.equal(evict.statusCode, 403, evict.body)

    // The member leaves; their access is gone while the owner's remains.
    assert.equal((await call('member', 'DELETE', `/${MEMBER_ID}`)).statusCode, 204)
    assert.equal((await call('member', 'GET')).statusCode, 404, 'a departed member loses read access')
    const finalOwnerList = await call('owner', 'GET')
    assert.equal(finalOwnerList.statusCode, 200, 'the owner keeps access')
    assert.deepEqual(ids(finalOwnerList), [OWNER_ID, OUTSIDER_ID])
  } finally {
    await settle('app.close', app?.close())
    await settle('pool.end', pool?.end())
    await settle('server.stop', server?.stop())
    await settle('db.close', db.close())
  }
})