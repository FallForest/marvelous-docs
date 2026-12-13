import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import Fastify from 'fastify'
import type { AuthRequest } from '../src/core/types.js'
import { socketUrl } from './socket-url.js'

test('the file library returns only owned metadata and pages without losing timestamp ties', async () => {
  const database = new PGlite()
  const socket = new PGLiteSocketServer({ db: database, host: '127.0.0.1', port: 0 })
  const app = Fastify()
  let socketStarted = false
  let closePool: (() => Promise<void>) | undefined
  try {
    const migration = (file: string) => readFile(new URL('../migrations/' + file, import.meta.url), 'utf8')
    await database.exec((await migration('001_initial.sql')).replace(/CREATE EXTENSION[^;]+;/gi, ''))
    await database.exec(await migration('010_ai_chat_files.sql'))
    const workspace = randomUUID()
    const anotherWorkspace = randomUUID()
    const owner = randomUUID()
    const teammate = randomUUID()
    await database.query("INSERT INTO workspaces(id, name) VALUES ($1, 'one'), ($2, 'two')", [workspace, anotherWorkspace])
    await database.query(
      "INSERT INTO users(id, email, name, password_hash) VALUES ($1, 'owner@example.test', 'owner', 'unused'), ($2, 'member@example.test', 'member', 'unused')",
      [owner, teammate],
    )
    const put = (id: string, workspaceId: string, userId: string, name: string, at: string) => database.query(
      "INSERT INTO ai_chat_files(id, workspace_id, user_id, name, mime_type, size, data, created_at) VALUES ($1, $2, $3, $4, 'text/plain', 2, decode('6162', 'hex'), $5)",
      [id, workspaceId, userId, name, at],
    )
    const at = '2026-12-07T01:00:00.000001Z'
    const ids = Array.from({ length: 23 }, (_, index) => '11111111-1111-4111-8111-' + String(index + 1).padStart(12, '0'))
    for (const [index, id] of ids.entries()) {
      const name = index === 0 ? 'Keep %_notes.txt' : index === 1 ? 'Keep ABnotes.txt' : 'report ' + index + '.txt'
      // The page boundary falls among tied timestamps, within the same millisecond.
      await put(id, workspace, owner, name, index < 6 ? at : '2026-12-07T01:00:00.000002Z')
    }
    const teammateFile = randomUUID()
    await put(teammateFile, workspace, teammate, 'Keep %_member.txt', at)
    await put(randomUUID(), anotherWorkspace, owner, 'Keep %_elsewhere.txt', at)
    await socket.start()
    socketStarted = true
    process.env.DATABASE_URL = socketUrl(socket)
    const { pool } = await import('../src/core/db.js')
    closePool = () => pool.end()
    const { registerAiFileRoutes } = await import('../src/routes/ai-files.js')
    registerAiFileRoutes(app, {
      authenticate: {
        preHandler: async (request, reply) => {
          const auth = request.headers.authorization
          if (auth !== 'Bearer owner' && auth !== 'Bearer member') {
            return reply.code(401).send({ error: { code: 'UNAUTHENTICATED' } })
          }
          ;(request as AuthRequest).user = { sub: auth === 'Bearer owner' ? owner : teammate, workspaceId: workspace, role: 'admin' }
        },
      },
      rateLimit: () => async () => undefined,
    })

    const list = (query = '', authorization = 'Bearer owner') => app.inject({
      method: 'GET', url: '/api/v1/ai/files' + query, headers: { authorization },
    })
    const first = await list()
    assert.equal(first.statusCode, 200, first.body)
    assert.match(first.headers['cache-control'] ?? '', /private, no-store/)
    const firstPage = first.json()
    assert.equal(firstPage.files.length, 20)
    assert.ok(firstPage.nextCursor)
    assert.deepEqual(Object.keys(firstPage.files[0]).sort(), ['createdAt', 'id', 'mimeType', 'name', 'size'])
    const second = await list('?cursor=' + encodeURIComponent(firstPage.nextCursor))
    assert.equal(second.statusCode, 200, second.body)
    const secondPage = second.json()
    assert.equal(secondPage.nextCursor, null)
    assert.deepEqual([...firstPage.files, ...secondPage.files].map(file => file.id), ids.toReversed())
    const literalSearch = '?query=' + encodeURIComponent('KEEP %_')
    assert.deepEqual((await list(literalSearch)).json().files.map(file => file.id), [ids[0]])
    assert.deepEqual((await list(literalSearch, 'Bearer member')).json().files.map(file => file.id), [teammateFile])
    assert.equal((await list('?cursor=invalid')).json().error.code, 'INVALID_CURSOR')
    assert.equal((await list('', '')).statusCode, 401)
  } finally {
    await app.close()
    await closePool?.()
    if (socketStarted) await socket.stop()
    await database.close()
  }
})
