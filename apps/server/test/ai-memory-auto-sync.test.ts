import assert from 'node:assert/strict'
import test from 'node:test'
import {
  extractAutoMemoryOps,
  parseMemorySyncOps,
  shouldExtractAutoMemory,
  type AiUpstream,
  type ExistingMemorySummary,
} from '../src/lib/ai/index.js'

const upstream: AiUpstream = {
  baseUrl: 'https://ai.example/v1',
  apiKey: 'synthetic-test-key',
  model: 'test-model',
}

function modelReply(ops: unknown): Response {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ops }) }, finish_reason: 'stop' }] }),
    { headers: { 'Content-Type': 'application/json' } },
  )
}

test('shouldExtractAutoMemory accepts natural profile, stack, correction and multiline messages while rejecting noise and secrets', () => {
  assert.equal(shouldExtractAutoMemory('我是后端研发，主力写 Go 和 Rust。', 'account'), true)
  assert.equal(shouldExtractAutoMemory('以后别用表格了，直接分段说明。\n顺便帮我看看这个方案。', 'account'), true)
  assert.equal(shouldExtractAutoMemory('我们项目决定把数据库改用 PostgreSQL 16。', 'project'), true)

  assert.equal(shouldExtractAutoMemory('你好', 'account'), false)
  assert.equal(shouldExtractAutoMemory('谢谢！', 'account'), false)
  assert.equal(shouldExtractAutoMemory('快速排序的时间复杂度是多少？', 'account'), false)
  assert.equal(shouldExtractAutoMemory('```ts\nconst a = 1\n```', 'account'), false)
  assert.equal(shouldExtractAutoMemory('我的 API key 是 sk-abcdefghijklmno123456', 'account'), false)
  assert.equal(shouldExtractAutoMemory('发到 test@example.com 吧', 'account'), false)
})

test('parseMemorySyncOps enforces targetId, pinned protection, manual delete guard, and secret filtering', () => {
  const existing: ExistingMemorySummary[] = [
    { id: 'pinned-1', text: '用户是技术负责人。', pinned: true, automatic: false },
    { id: 'manual-1', text: '偏好简洁结论。', pinned: false, automatic: false },
    { id: 'auto-1', text: '项目使用 MySQL 8。', pinned: false, automatic: true, slot: 'tech-stack:12345678' },
  ]

  const fenced = '```json\n' + JSON.stringify({
    ops: [
      // Pinned memory cannot be updated or deleted.
      { op: 'update', targetId: 'pinned-1', text: '尝试覆盖置顶记忆' },
      { op: 'delete', targetId: 'pinned-1' },
      // Manual memory cannot be auto-deleted when allowDeleteManual is false.
      { op: 'delete', targetId: 'manual-1' },
      // Unknown targetId is ignored.
      { op: 'update', targetId: 'missing-id', text: '不存在的记忆' },
      // Valid update of unpinned automatic memory.
      { op: 'update', targetId: 'auto-1', text: '项目已改用 PostgreSQL 16。' },
      // Secret in add is rejected.
      { op: 'add', slot: 'fact', text: '密码 password=secret123' },
      // Duplicate of existing text is rejected.
      { op: 'add', slot: 'preference', text: '偏好简洁结论。' },
      // Valid new fact with unknown slot falls back to 'fact'.
      { op: 'add', slot: 'unknown-category', text: '用户目前负责企业知识库产品。' },
    ],
  }) + '\n```'

  const parsed = parseMemorySyncOps(fenced, existing, { scope: 'account', maxOps: 5 })
  assert.deepEqual(parsed, [
    { op: 'update', targetId: 'auto-1', text: '项目已改用 PostgreSQL 16。' },
    { op: 'add', slot: 'fact', text: '用户目前负责企业知识库产品。' },
  ])
})

test('extractAutoMemoryOps sends existing memories and recent context in one untrusted JSON turn', async (t) => {
  const provider = t.mock.method(globalThis, 'fetch', async () =>
    modelReply([
      { op: 'update', targetId: 'mem-1', text: '用户现在主力使用 Rust 和 TypeScript。' },
    ]),
  )

  const ops = await extractAutoMemoryOps({
    upstream,
    scope: 'account',
    latestUserMessage: '我现在改用 Rust 和 TypeScript 了，不再写 Java。',
    recentContext: [
      { role: 'user', content: '帮我选型' },
      { role: 'assistant', content: '可以用 Rust 或 Go。' },
    ],
    existing: [{ id: 'mem-1', text: '用户主要写 Java。', pinned: false, automatic: true }],
    signal: new AbortController().signal,
  })

  assert.deepEqual(ops, [
    { op: 'update', targetId: 'mem-1', text: '用户现在主力使用 Rust 和 TypeScript。' },
  ])
  assert.equal(provider.mock.callCount(), 1)
  const [, init] = provider.mock.calls[0]!.arguments as [string, RequestInit]
  const body = JSON.parse(String(init.body)) as { messages: Array<{ role: string; content: string }> }
  assert.deepEqual(body.messages.map((m) => m.role), ['system', 'user'])
  assert.ok(body.messages[0]!.content.includes('MDOC_MEMORY_SYNC_V2'))
  const userPayload = JSON.parse(body.messages[1]!.content) as {
    scope: string
    existingMemories: Array<{ id: string }>
    recentContext: Array<{ role: string }>
    latestUserMessage: string
  }
  assert.equal(userPayload.scope, 'account')
  assert.equal(userPayload.existingMemories[0]?.id, 'mem-1')
  assert.equal(userPayload.recentContext.length, 2)
  assert.ok(userPayload.latestUserMessage.includes('Rust'))
})
