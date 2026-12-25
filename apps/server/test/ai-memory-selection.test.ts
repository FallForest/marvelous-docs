import assert from 'node:assert/strict'
import test from 'node:test'
import { selectRelevantMemories } from '../src/lib/ai/index.js'

test('pinned memories always lead, followed by query-matched and recency fallback', () => {
  const memories = Array.from({ length: 18 }, (_, index) => ({
    id: `m-${index + 1}`,
    text: index === 14
      ? '我主力使用 Fastify 和 PostgreSQL 开发后端接口。'
      : index === 16
        ? '我的常用称呼是小张，负责文档协作产品。'
        : `常规偏好记录编号 ${index + 1}`,
    pinned: index === 16,
  }))

  const selected = selectRelevantMemories(memories, '帮我优化 Fastify 的 PostgreSQL 查询', 10)
  assert.equal(selected.length, 10)
  assert.equal(selected[0]?.id, 'm-17', 'pinned memory comes first even when older')
  assert.equal(selected[1]?.id, 'm-15', 'query-relevant memory beyond index 10 is promoted into the budget')
  assert.equal(selected[2]?.id, 'm-1', 'remaining budget falls back to newest unpinned memories')
})

test('distinctive alphanumeric identifiers outrank generic keyword matches', () => {
  const memories = [
    { id: 'generic', text: '项目发布清单在每周五例会核对。' },
    { id: 'exact-id', text: '生产构建号 k7x2 对应上海集群。' },
  ]
  const selected = selectRelevantMemories(memories, '发布清单里 k7x2 的配置是什么', 2)
  assert.deepEqual(selected.map((item) => item.id), ['exact-id', 'generic'])
})

test('blank entries are ignored and the limit ceiling is respected', () => {
  const memories = [
    { id: 'blank', text: '   ', pinned: true },
    { id: 'a', text: '偏好简洁结论。', pinned: true },
    { id: 'b', text: '偏好中文注释。', pinned: true },
    { id: 'c', text: '偏好 TypeScript。' },
  ]
  assert.deepEqual(selectRelevantMemories(memories, 'TypeScript', 2).map((item) => item.id), ['a', 'b'])
  assert.deepEqual(selectRelevantMemories(memories, '', 0), [])
})
