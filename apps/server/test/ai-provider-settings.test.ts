import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { isPublicProviderAddress, normalizeManagedAiBaseUrl } from '../src/lib/ai/provider-fetch.js'
import { settle, socketUrl } from './socket-url.js'

/**
 * Workspace provider settings, through Fastify, against real PostgreSQL.
 *
 * These are the only routes that can change which upstream a workspace's
 * assistant talks to, so the rules that matter are not "a row was written":
 * the two kinds stay independent, an environment-only deployment shows its
 * own pair, a managed key is never readable again but can be retained only for
 * the same normalized URL, and deleting a row returns the environment pair.
 * The image fallback is anchored to the *environment* chat pair, never to a
 * workspace chat override; otherwise saving chat would silently move image.
 *
 * PGlite runs over its wire-compatible socket (OS-assigned port), the same way
 * the other route suites do. Only `001` and the provider migration are replayed,
 * with `CREATE EXTENSION` stripped because the engine has no pgcrypto. The JWT
 * secret is synthetic and long enough to make key storage writable.
 */

const WORKSPACE = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const OTHER_WORKSPACE = '11111111-1111-4111-8111-bbbbbbbbbbbb'
const ADMIN = '22222222-2222-4222-8222-aaaaaaaaaaaa'
const MEMBER = '33333333-3333-4333-8333-aaaaaaaaaaaa'
const OTHER_ADMIN = '44444444-4444-4444-8444-bbbbbbbbbbbb'
const PASSWORD = 'ai-provider-settings-password'

const ENV_CHAT_URL = 'https://chat-env.example.test/v1'
const ENV_CHAT_KEY = 'env-chat-fake-key'
const ENV_CHAT_MODEL = 'env-chat-model'
const ENV_ALT_MODEL = 'env-alt-model'
const ENV_RESPONSES_MODEL = 'env-tools-model'
const ENV_IMAGE_MODEL = 'env-image-model'

const CHAT_URL = 'https://chat-managed.example.test/v1'
const CHAT_MODEL = 'managed-chat-model'
const CHAT_KEY = 'managed-chat-fake-key'
const CHAT_OTHER_KEY = 'managed-chat-fake-key-2'
const IMAGE_URL = 'https://image-managed.example.test/v2'
const IMAGE_MODEL = 'managed-image-model'
const IMAGE_KEY = 'managed-image-fake-key'

let app: FastifyInstance
let db: PGlite
let server: PGLiteSocketServer
let pool: Pool
const tokens = { admin: '', member: '', otherAdmin: '' }

test.before(async () => {
  // These must be set before the first import of core/config.ts.
  process.env.JWT_SECRET = 'ai-provider-settings-secret-that-is-long-enough'
  process.env.AI_API_BASE_URL = ENV_CHAT_URL
  process.env.AI_API_KEY = ENV_CHAT_KEY
  process.env.AI_CHAT_MODEL = ENV_CHAT_MODEL
  process.env.AI_CHAT_MODELS = ENV_ALT_MODEL
  process.env.AI_RESPONSES_MODEL = ENV_RESPONSES_MODEL
  // Deliberately absent: image must fall back to the environment chat pair.
  delete process.env.AI_IMAGE_API_BASE_URL
  delete process.env.AI_IMAGE_API_KEY
  process.env.AI_IMAGE_MODEL = ENV_IMAGE_MODEL
  process.env.AI_IMAGE_EDIT_ENABLED = 'false'

  db = new PGlite()
  const strip = (sql: string) => sql.replace(/CREATE EXTENSION[^;]+;/gi, '')
  const dir = new URL('../migrations/', import.meta.url)
  for (const name of ['001_initial.sql', '020_ai_provider_profiles.sql']) {
    await db.exec(strip(await readFile(new URL(name, dir), 'utf8')))
  }

  await db.query('INSERT INTO workspaces(id,name) VALUES ($1,$2),($3,$4)', [WORKSPACE, 'Provider workspace', OTHER_WORKSPACE, 'Other workspace'])
  const { passwordHash } = await import('../src/core/security.js')
  const hash = await passwordHash(PASSWORD)
  const accounts: Array<[string, string, string]> = [
    [ADMIN, 'provider-admin@example.test', 'Provider admin'],
    [MEMBER, 'provider-member@example.test', 'Provider member'],
    [OTHER_ADMIN, 'provider-other-admin@example.test', 'Other admin'],
  ]
  for (const [id, email, name] of accounts) {
    await db.query('INSERT INTO users(id,email,name,password_hash) VALUES ($1,$2,$3,$4)', [id, email, name, hash])
  }
  await db.query("INSERT INTO memberships(workspace_id,user_id,role) VALUES ($1,$2,'admin'),($1,$3,'member'),($4,$5,'admin')",
    [WORKSPACE, ADMIN, MEMBER, OTHER_WORKSPACE, OTHER_ADMIN])

  server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' })
  await server.start()
  process.env.DATABASE_URL = socketUrl(server)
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
  tokens.admin = await login('provider-admin@example.test')
  tokens.member = await login('provider-member@example.test')
  tokens.otherAdmin = await login('provider-other-admin@example.test')
})

test.after(async () => {
  await settle('close(app)', app?.close())
  await settle('pool.end', pool?.end())
  await settle('stop(server)', server?.stop())
  await settle('close(db)', db?.close())
})

const as = (who: keyof typeof tokens) => ({ authorization: 'Bearer ' + tokens[who] })

const getProviders = (who: keyof typeof tokens = 'admin') =>
  app.inject({ method: 'GET', url: '/api/v1/system/ai-providers', headers: as(who) })

const putProvider = (kind: string, payload: Record<string, unknown>, who: keyof typeof tokens = 'admin') =>
  app.inject({ method: 'PUT', url: '/api/v1/system/ai-providers/' + kind, headers: as(who), payload })

const deleteProvider = (kind: string, who: keyof typeof tokens = 'admin') =>
  app.inject({ method: 'DELETE', url: '/api/v1/system/ai-providers/' + kind, headers: as(who) })

const aiStatus = (who: keyof typeof tokens = 'admin') =>
  app.inject({ method: 'GET', url: '/api/v1/ai/status', headers: as(who) })

const providerRow = async (kind: 'chat' | 'image', workspace = WORKSPACE) =>
  (await pool.query<{ base_url: string; model: string; api_key_envelope: string | null }>(
    'SELECT base_url, model, api_key_envelope FROM ai_provider_profiles WHERE workspace_id=$1 AND kind=$2',
    [workspace, kind],
  )).rows[0]

test('an environment-only deployment reports both surfaces and only administrators may call the routes', async () => {
  const snapshot = await getProviders()
  assert.equal(snapshot.statusCode, 200, snapshot.body)
  assert.equal(snapshot.headers['cache-control'], 'no-store')
  const body = snapshot.json()
  assert.equal(body.writable, true, 'a 32+ character secret makes key storage writable')
  assert.equal(body.chat.source, 'environment')
  assert.equal(body.chat.baseUrl, ENV_CHAT_URL)
  assert.equal(body.chat.model, ENV_CHAT_MODEL)
  assert.equal(body.chat.hasKey, true)
  assert.equal(body.image.source, 'environment')
  assert.equal(body.image.baseUrl, ENV_CHAT_URL, 'image falls back to the environment chat pair')
  assert.equal(body.image.model, ENV_IMAGE_MODEL)
  assert.equal(body.image.hasKey, true)
  assert.ok(!snapshot.body.includes(ENV_CHAT_KEY), 'the environment key is never serialized')

  const member = await getProviders('member')
  assert.equal(member.statusCode, 403, member.body)
  assert.equal(member.json().error.code, 'ADMIN_REQUIRED')
  assert.equal((await putProvider('chat', { baseUrl: CHAT_URL, model: CHAT_MODEL, apiKey: CHAT_KEY }, 'member')).statusCode, 403)
  assert.equal((await deleteProvider('chat', 'member')).statusCode, 403)

  const anonymous = await app.inject({ method: 'GET', url: '/api/v1/system/ai-providers' })
  assert.equal(anonymous.statusCode, 401)
})

test('chat document references require current ACL access and reach only the request-scoped provider turn', async (t) => {
  const readableId = '55555555-5555-4555-8555-555555555551'
  const restrictedId = '55555555-5555-4555-8555-555555555552'
  const bodyText = 'Reference fixture body, latest durable text.'
  const content = (text: string) => ({ schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] } })
  await pool.query(
    `INSERT INTO documents(id,workspace_id,title,kind,content,acl_restricted,created_by,updated_by)
     VALUES ($1,$2,'Readable fixture','document',$3::jsonb,false,$4,$4),
            ($5,$2,'Restricted fixture','document',$6::jsonb,true,$4,$4)`,
    [readableId, WORKSPACE, JSON.stringify(content(bodyText)), ADMIN, restrictedId, JSON.stringify(content('secret fixture'))],
  )
  await pool.query('INSERT INTO document_acl(document_id,user_id,role) VALUES ($1,$2,\'owner\')', [restrictedId, ADMIN])

  const provider = t.mock.method(globalThis, 'fetch', async () => {
    const deltas = ['fixture answer ⟦MDOC:', 'D2⟧']
      .map((content) => 'data: ' + JSON.stringify({ choices: [{ delta: { content } }] }) + '\n\n')
    return new Response(deltas.join('') + 'data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  })
  const request = (who: 'admin' | 'member', payload: Record<string, unknown>) => app.inject({
    method: 'POST', url: '/api/v1/ai/respond', headers: as(who), payload,
  })
  const userQuestion = 'Summarize the current document body, please.'
  const base = { mode: 'chat', messages: [{ role: 'user', content: userQuestion }] }

  const denied = await request('member', { ...base, documentIds: [readableId, restrictedId] })
  assert.equal(denied.statusCode, 404, denied.body)
  assert.equal(denied.json().error.code, 'AI_DOCUMENT_NOT_FOUND')
  assert.equal(provider.mock.callCount(), 0, 'an unavailable member document fails before the provider')

  for (const invalid of [
    { ...base, mode: 'auto', documentIds: [readableId] },
    { mode: 'chat', purpose: 'rewrite', messages: [{ role: 'user', content: JSON.stringify({ source: 'source', instruction: 'rewrite' }) }], documentIds: [readableId] },
  ]) {
    const rejected = await request('admin', invalid)
    assert.equal(rejected.statusCode, 400, rejected.body)
    assert.equal(provider.mock.callCount(), 0, 'invalid routing modes never reach the provider')
  }

  const accepted = await request('admin', { ...base, documentIds: [restrictedId, readableId] })
  assert.equal(accepted.statusCode, 200, accepted.body)
  assert.equal(provider.mock.callCount(), 1)
  const init = provider.mock.calls[0]!.arguments[1] as RequestInit
  const sent = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content: string }> }
  assert.ok(sent.messages.some((message) => message.content.includes('Readable fixture') && message.content.includes(bodyText)))
  assert.equal(sent.messages.at(-1)?.content, userQuestion, 'the latest user question stays intact and last')
  assert.ok(!accepted.body.includes(bodyText), 'reference bodies are never echoed into SSE events/history')
  const events = accepted.body.split('\n').filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6)))
  assert.equal(events.filter((event) => event.type === 'delta').map((event) => event.text).join(''), 'fixture answer ')
  assert.deepEqual(events.find((event) => event.type === 'document-sources').documents, [
    { documentId: restrictedId, title: 'Restricted fixture', truncated: false },
    { documentId: readableId, title: 'Readable fixture', truncated: false, citationOffsets: [15] },
  ])
})

test('reply excerpts require explicit text chat and reach the provider as inert text without the message id', async (t) => {
  const provider = t.mock.method(globalThis, 'fetch', async () => new Response(
    'data: {"choices":[{"delta":{"content":"fixture answer"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  ))
  const excerpt = 'Earlier assistant answer, quoted by the user.'
  const replyQuote = { messageId: 'message-opaque-42', text: `  ${excerpt}  ` }
  const request = (payload: Record<string, unknown>, temporary = false) => app.inject({
    method: 'POST',
    url: temporary ? '/api/v1/ai/respond/temporary' : '/api/v1/ai/respond',
    headers: as('admin'),
    payload: temporary ? { ...payload, temporary: true } : payload,
  })
  const base = { mode: 'chat', messages: [{ role: 'user', content: 'Please explain this.' }], replyQuote }

  for (const invalid of [
    { ...base, mode: 'auto' },
    { ...base, mode: 'image' },
    { ...base, purpose: 'rewrite', messages: [{ role: 'user', content: JSON.stringify({ source: 'src', instruction: 'edit' }) }] },
  ]) {
    const response = await request(invalid)
    assert.equal(response.statusCode, 400, response.body)
  }
  assert.equal(provider.mock.callCount(), 0, 'invalid reply quote modes are rejected before provider access')

  const accepted = await request(base, true)
  assert.equal(accepted.statusCode, 200, accepted.body)
  const init = provider.mock.calls[0]!.arguments[1] as RequestInit
  const sent = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content: string }> }
  const reference = sent.messages.find((message) => message.content.includes('上一条 AI 回复'))
  assert.ok(reference?.content.includes(excerpt))
  assert.ok(!reference?.content.includes(replyQuote.messageId), 'opaque message ids never reach the provider')
  assert.equal(sent.messages.at(-1)?.content, 'Please explain this.', 'the actual latest user message stays last')
})

test('model discovery is admin-only, no-store, strict about its draft body, and requires a matching or draft key', async () => {
  const url = '/api/v1/system/ai-providers/chat/models'
  const member = await app.inject({ method: 'POST', url, headers: as('member'), payload: { baseUrl: CHAT_URL, apiKey: 'fake-key' } })
  assert.equal(member.statusCode, 403)
  const invalid = await app.inject({ method: 'POST', url, headers: as('admin'), payload: { baseUrl: CHAT_URL, apiKey: 'fake-key', extra: true } })
  assert.equal(invalid.statusCode, 400)
  const missing = await app.inject({ method: 'POST', url, headers: as('admin'), payload: { baseUrl: CHAT_URL } })
  assert.equal(missing.statusCode, 400)
  assert.equal(missing.json().error.code, 'AI_PROVIDER_KEY_REQUIRED')
  assert.equal(missing.headers['cache-control'], 'no-store')
  assert.ok(!missing.body.includes('fake-key'))
})

test('model discovery uses operator transport for exact environment base URLs', async (t) => {
  const seen: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    seen.push(url)
    const auth = new Headers(init?.headers).get('authorization')
    if (auth !== 'Bearer env-discovery-key') {
      return new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 })
    }
    return new Response(JSON.stringify({
      data: [{ id: 'gpt-6.2-sol' }, { id: 'gpt-image-2.6-flare' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })
  })

  const chatRes = await app.inject({
    method: 'POST',
    url: '/api/v1/system/ai-providers/chat/models',
    headers: as('admin'),
    payload: { baseUrl: ENV_CHAT_URL + '/', apiKey: 'env-discovery-key' },
  })
  assert.equal(chatRes.statusCode, 200, chatRes.body)
  assert.deepEqual(chatRes.json(), {
    baseUrl: ENV_CHAT_URL,
    models: ['gpt-6.2-sol', 'gpt-image-2.6-flare'],
  })

  const imageRes = await app.inject({
    method: 'POST',
    url: '/api/v1/system/ai-providers/image/models',
    headers: as('admin'),
    payload: { baseUrl: ENV_CHAT_URL, apiKey: 'env-discovery-key' },
  })
  assert.equal(imageRes.statusCode, 200, imageRes.body)
  assert.deepEqual(imageRes.json(), {
    baseUrl: ENV_CHAT_URL,
    models: ['gpt-6.2-sol', 'gpt-image-2.6-flare'],
  })
  assert.deepEqual(seen, [ENV_CHAT_URL + '/models', ENV_CHAT_URL + '/models'])
})

test('invalid kinds, shapes, and non-public URLs are refused before anything is stored', async () => {
  assert.equal((await putProvider('audio', { baseUrl: CHAT_URL, model: CHAT_MODEL, apiKey: CHAT_KEY })).statusCode, 400)
  // A first save always needs a key, even for a valid public address.
  const missingKey = await putProvider('chat', { baseUrl: CHAT_URL, model: CHAT_MODEL })
  assert.equal(missingKey.statusCode, 400, missingKey.body)
  assert.equal(missingKey.json().error.code, 'AI_PROVIDER_KEY_REQUIRED')

  for (const baseUrl of [
    'http://chat-managed.example.test/v1',
    'https://127.0.0.1/v1',
    'https://[::1]/v1',
    'https://localhost/v1',
    'https://10.0.0.5/v1',
    'https://192.168.1.5/v1',
    'https://169.254.169.254/latest',
    'https://chat-managed.example.test/v1?query=1',
    'https://user:pass@chat-managed.example.test/v1',
  ]) {
    const response = await putProvider('chat', { baseUrl, model: CHAT_MODEL, apiKey: CHAT_KEY })
    assert.equal(response.statusCode, 400, baseUrl + ' -> ' + response.body)
    assert.equal(response.json().error.code, 'INVALID_INPUT', baseUrl)
  }

  const newlineKey = await putProvider('chat', { baseUrl: CHAT_URL, model: CHAT_MODEL, apiKey: 'line\nbreak' })
  assert.equal(newlineKey.statusCode, 400, newlineKey.body)
  assert.equal((await putProvider('chat', { baseUrl: CHAT_URL, model: CHAT_MODEL, apiKey: CHAT_KEY, imageEditEnabled: true })).statusCode, 400)
  assert.equal((await putProvider('image', { baseUrl: IMAGE_URL, model: IMAGE_MODEL, apiKey: IMAGE_KEY, responsesModel: 'nope' })).statusCode, 400)
  assert.equal(await providerRow('chat'), undefined)
})

test('chat and image save independently, encrypt the key, and leave the other workspace alone', async () => {
  const savedChat = await putProvider('chat', { baseUrl: CHAT_URL + '/', model: CHAT_MODEL, apiKey: CHAT_KEY })
  assert.equal(savedChat.statusCode, 200, savedChat.body)
  assert.equal(savedChat.headers['cache-control'], 'no-store')
  assert.equal(savedChat.json().chat.source, 'workspace')
  assert.equal(savedChat.json().chat.baseUrl, CHAT_URL, 'the trailing slash is normalized away')
  assert.equal(savedChat.json().chat.model, CHAT_MODEL)
  assert.equal(savedChat.json().chat.hasKey, true)
  assert.ok(!savedChat.body.includes(CHAT_KEY), 'the saved key is never echoed')
  assert.equal(savedChat.json().image.source, 'environment', 'saving chat does not take over image')
  assert.equal(savedChat.json().image.baseUrl, ENV_CHAT_URL, 'image stays anchored to the environment chat pair')

  const chatRow = await providerRow('chat')
  assert.ok(chatRow)
  assert.equal(chatRow.base_url, CHAT_URL)
  assert.equal(chatRow.model, CHAT_MODEL)
  assert.ok(chatRow.api_key_envelope, 'SQL stores an encrypted envelope, not a bare key')
  assert.notEqual(chatRow.api_key_envelope, CHAT_KEY)
  assert.ok(!chatRow.api_key_envelope.includes(CHAT_KEY))

  const statusAfterChat = await aiStatus()
  assert.equal(statusAfterChat.statusCode, 200, statusAfterChat.body)
  assert.equal(statusAfterChat.json().available, true)
  assert.equal(statusAfterChat.json().chatModel, CHAT_MODEL)
  assert.deepEqual(statusAfterChat.json().chatModels, [CHAT_MODEL], 'a managed chat does not inherit the environment extra models')
  assert.equal(statusAfterChat.json().toolsAvailable, false, 'a managed chat does not inherit the environment Responses model')
  assert.equal(statusAfterChat.json().imageModel, ENV_IMAGE_MODEL, 'image still resolves through the environment fallback')

  const savedImage = await putProvider('image', { baseUrl: IMAGE_URL, model: IMAGE_MODEL, apiKey: IMAGE_KEY, imageEditEnabled: true })
  assert.equal(savedImage.statusCode, 200, savedImage.body)
  assert.equal(savedImage.json().image.source, 'workspace')
  assert.equal(savedImage.json().image.baseUrl, IMAGE_URL)
  assert.equal(savedImage.json().image.model, IMAGE_MODEL)
  assert.equal(savedImage.json().image.hasKey, true)
  assert.equal(savedImage.json().chat.baseUrl, CHAT_URL, 'saving image does not change chat')
  assert.ok(!savedImage.body.includes(IMAGE_KEY))

  const imageRow = await providerRow('image')
  assert.ok(imageRow)
  assert.equal(imageRow.base_url, IMAGE_URL)
  assert.equal(imageRow.model, IMAGE_MODEL)
  assert.ok(imageRow.api_key_envelope)
  assert.ok(!imageRow.api_key_envelope.includes(IMAGE_KEY))

  const status = await aiStatus('member')
  assert.equal(status.statusCode, 200, status.body)
  assert.equal(status.json().chatModel, CHAT_MODEL)
  assert.equal(status.json().imageModel, IMAGE_MODEL)
  assert.equal(status.json().imageAvailable, true)

  const other = await getProviders('otherAdmin')
  assert.equal(other.statusCode, 200, other.body)
  assert.equal(other.json().chat.source, 'environment', 'workspace overrides are workspace-scoped')
  assert.equal(other.json().chat.baseUrl, ENV_CHAT_URL)
  assert.equal(other.json().image.source, 'environment')
  const otherRows = await pool.query('SELECT 1 FROM ai_provider_profiles WHERE workspace_id=$1', [OTHER_WORKSPACE])
  assert.equal(otherRows.rowCount, 0)
})

test('a saved key is retained only for the same normalized URL and can be replaced', async () => {
  const before = (await providerRow('chat'))?.api_key_envelope

  // The same URL without the trailing slash, with no key: the stored envelope survives.
  const retained = await putProvider('chat', { baseUrl: CHAT_URL, model: 'managed-chat-model-2' })
  assert.equal(retained.statusCode, 200, retained.body)
  assert.equal(retained.json().chat.hasKey, true)
  assert.equal(retained.json().chat.model, 'managed-chat-model-2')
  assert.equal((await providerRow('chat'))?.api_key_envelope, before, 'the retained envelope is not rewritten')

  // A replacement key for the same URL replaces that envelope.
  const replaced = await putProvider('chat', { baseUrl: CHAT_URL + '/', model: 'managed-chat-model-2', apiKey: CHAT_OTHER_KEY })
  assert.equal(replaced.statusCode, 200, replaced.body)
  assert.equal(replaced.json().chat.hasKey, true)
  assert.notEqual((await providerRow('chat'))?.api_key_envelope, before)
  assert.ok(!replaced.body.includes(CHAT_OTHER_KEY))

  // A changed URL cannot inherit the old key, and the failed call changes nothing.
  const changedUrl = await putProvider('chat', { baseUrl: 'https://chat-other.example.test/v1', model: 'managed-chat-model-2' })
  assert.equal(changedUrl.statusCode, 400, changedUrl.body)
  assert.equal(changedUrl.json().error.code, 'AI_PROVIDER_KEY_REQUIRED')
  assert.ok(!changedUrl.body.includes(CHAT_KEY))
  const afterFailure = await getProviders()
  assert.equal(afterFailure.json().chat.baseUrl, CHAT_URL)
  assert.equal(afterFailure.json().chat.model, 'managed-chat-model-2')
  assert.equal(afterFailure.json().chat.hasKey, true)
})

test('deleting a kind returns it to the environment pair and restores environment capabilities', async () => {
  const resetImage = await deleteProvider('image')
  assert.equal(resetImage.statusCode, 200, resetImage.body)
  assert.equal(resetImage.headers['cache-control'], 'no-store')
  assert.equal(resetImage.json().image.source, 'environment')
  assert.equal(resetImage.json().image.baseUrl, ENV_CHAT_URL, 'image returns to the environment chat fallback')
  assert.equal(resetImage.json().image.model, ENV_IMAGE_MODEL)
  assert.equal(resetImage.json().image.hasKey, true)
  assert.equal(resetImage.json().chat.source, 'workspace', 'resetting image leaves chat managed')
  assert.equal(await providerRow('image'), undefined)

  const resetChat = await deleteProvider('chat')
  assert.equal(resetChat.statusCode, 200, resetChat.body)
  assert.equal(resetChat.json().chat.source, 'environment')
  assert.equal(resetChat.json().chat.baseUrl, ENV_CHAT_URL)
  assert.equal(resetChat.json().chat.model, ENV_CHAT_MODEL)
  assert.equal(resetChat.json().chat.hasKey, true)
  assert.equal(await providerRow('chat'), undefined)

  const status = await aiStatus()
  assert.equal(status.json().chatModel, ENV_CHAT_MODEL)
  assert.deepEqual(status.json().chatModels, [ENV_CHAT_MODEL, ENV_ALT_MODEL])
  assert.equal(status.json().toolsAvailable, true, 'the environment Responses model applies again')
  assert.equal(status.json().imageModel, ENV_IMAGE_MODEL)

  const other = await getProviders('otherAdmin')
  assert.equal(other.json().chat.source, 'environment')
  assert.deepEqual(other.json(), resetChat.json(), 'both workspaces now see the same environment snapshot')
})

test('the managed URL and address helpers reject local destinations and accept simple public ones', () => {
  assert.equal(normalizeManagedAiBaseUrl('https://api.example.test/v1/'), 'https://api.example.test/v1')
  assert.equal(normalizeManagedAiBaseUrl('https://api.example.test:8443/v1/'), 'https://api.example.test:8443/v1')
  assert.equal(normalizeManagedAiBaseUrl('https://api.example.test'), 'https://api.example.test')

  for (const value of [
    'http://api.example.test/v1',
    'https://127.0.0.1/v1',
    'https://10.0.0.1/v1',
    'https://localhost/v1',
    'https://intranet/v1',
    'https://api.example.test/v1?x=1',
    'https://api.example.test/v1#fragment',
    'https://user:pass@api.example.test/v1',
  ]) {
    assert.equal(normalizeManagedAiBaseUrl(value), null, value)
  }

  assert.equal(isPublicProviderAddress('8.8.8.8'), true)
  assert.equal(isPublicProviderAddress('1.1.1.1'), true)
  assert.equal(isPublicProviderAddress('2001:4860:4860::8888'), true)
  assert.equal(isPublicProviderAddress('127.0.0.1'), false)
  assert.equal(isPublicProviderAddress('10.0.0.5'), false)
  assert.equal(isPublicProviderAddress('172.16.0.1'), false)
  assert.equal(isPublicProviderAddress('192.168.1.1'), false)
  assert.equal(isPublicProviderAddress('169.254.169.254'), false)
  assert.equal(isPublicProviderAddress('0.0.0.0'), false)
  assert.equal(isPublicProviderAddress('::1'), false)
  assert.equal(isPublicProviderAddress('fd00::1'), false)
  assert.equal(isPublicProviderAddress('::ffff:127.0.0.1'), false)
  assert.equal(isPublicProviderAddress('not-an-address'), false)
})

test('automatic web search isolates one public query; chat stays ordinary and manual search remains explicit', async (t) => {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  let classifierResult = { intent: 'SEARCH', query: '2026 public weather report' }
  const provider = t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    calls.push({ url, body })
    if (url.endsWith('/chat/completions')) {
      const payload = JSON.stringify({ choices: [{ message: { content: JSON.stringify(classifierResult) }, finish_reason: 'stop' }] })
      return new Response(`data: ${payload}\n\ndata: [DONE]\n\n`, {
        headers: { 'Content-Type': 'text/event-stream' },
      })
    }
    return new Response(JSON.stringify({
      type: 'response.completed',
      response: {
        status: 'completed',
        output: [{ type: 'message', content: [{
          type: 'output_text', text: '根据公开资料，结果如下。', annotations: [{
            type: 'url_citation', url: 'https://example.test/weather', title: 'Weather report', start_index: 0, end_index: 2,
          }],
        }] }],
      },
    }), { headers: { 'Content-Type': 'application/json' } })
  })
  const respond = (payload: Record<string, unknown>) => app.inject({
    method: 'POST', url: '/api/v1/ai/respond', headers: as('admin'), payload,
  })

  const privateEarlierTurn = 'PRIVATE_HISTORY_SENTINEL do not search this'
  const userQuestion = '请帮我查一下今年的天气报告，并结合我上面的偏好解释。'
  const automatic = await respond({
    mode: 'auto',
    messages: [
      { role: 'user', content: privateEarlierTurn },
      { role: 'assistant', content: 'PRIVATE_ASSISTANT_SENTINEL' },
      { role: 'user', content: userQuestion },
    ],
  })
  assert.equal(automatic.statusCode, 200, automatic.body)
  assert.equal(provider.mock.callCount(), 2, 'one classifier call followed by one Responses call')
  const classifierCall = calls.find((call) => call.url.endsWith('/chat/completions'))!
  const classifierMessages = classifierCall.body.messages as Array<{ role: string; content: string }>
  assert.ok(JSON.stringify(classifierMessages).includes(userQuestion), 'classifier sees the current request')
  const responseCall = calls.find((call) => call.url.endsWith('/responses'))!
  assert.ok(responseCall, `expected Responses transport, got ${calls.map((call) => call.url).join(', ')}`)
  assert.deepEqual(responseCall.body.tools, [{ type: 'web_search' }])
  assert.equal(responseCall.body.tool_choice, 'required')
  assert.deepEqual(responseCall.body.input, [{ role: 'user', content: '2026 public weather report' }])
  assert.ok(!JSON.stringify(responseCall.body).includes(privateEarlierTurn), 'automatic tool call omits raw history')
  assert.ok(!JSON.stringify(responseCall.body).includes('PRIVATE_ASSISTANT_SENTINEL'), 'automatic tool call omits prior assistant text')
  const events = automatic.body.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
  assert.ok(events.some((event) => event.type === 'status' && event.stage === 'searching' && event.searchKind === 'automatic'))
  assert.ok(events.some((event) => event.type === 'sources' && Array.isArray(event.sources) && event.sources.length === 1))

  calls.length = 0
  const ordinary = await respond({ mode: 'chat', messages: [{ role: 'user', content: userQuestion }] })
  assert.equal(ordinary.statusCode, 200, ordinary.body)
  assert.equal(calls.length, 1, 'explicit chat never invokes the classifier')
  assert.ok(calls[0]!.url.endsWith('/chat/completions'), 'explicit chat stays on the chat transport')

  calls.length = 0
  classifierResult = { intent: 'SEARCH', query: 'sk-0123456789abcdef0123456789abcdef' }
  const unsafeProposal = await respond({ mode: 'auto', messages: [{ role: 'user', content: userQuestion }] })
  assert.equal(unsafeProposal.statusCode, 200, unsafeProposal.body)
  assert.equal(calls.length, 2, 'unsafe search proposals fail open to a regular chat answer')
  assert.ok(calls.every((call) => call.url.endsWith('/chat/completions')), 'unsafe query never reaches the Responses web tool')
  assert.ok(!unsafeProposal.body.includes('searchKind'), 'fallback does not announce an automatic search')

  calls.length = 0
  classifierResult = { intent: 'SEARCH', query: '2026 public weather report' }
  const manual = await respond({ mode: 'chat', webSearch: true, messages: [{ role: 'user', content: userQuestion }] })
  assert.equal(manual.statusCode, 200, manual.body)
  assert.equal(calls.length, 1, 'manual search uses the configured tool transport directly')
  const manualEvents = manual.body.split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>)
  assert.ok(manualEvents.some((event) => event.type === 'status' && event.stage === 'searching' && event.searchKind === 'manual'))
})
