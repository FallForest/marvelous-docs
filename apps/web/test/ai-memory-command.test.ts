import { test } from 'node:test'
import assert from 'node:assert/strict'
import { formatMemorySlotLabel, parseMemoryCommand } from '../src/lib/ai/memory-command.ts'

test('whole explicit memory phrases parse to the exact command and text', () => {
  assert.deepEqual(parseMemoryCommand('请记住：我喜欢先看结论'), {
    kind: 'remember', text: '我喜欢先看结论',
  })
  assert.deepEqual(parseMemoryCommand('忘记: 我喜欢先看结论'), {
    kind: 'forget', text: '我喜欢先看结论',
  })
  assert.deepEqual(parseMemoryCommand('请记住我偏好短句'), {
    kind: 'remember', text: '我偏好短句',
  })
  assert.deepEqual(parseMemoryCommand('Please remember that I prefer diagrams'), {
    kind: 'remember', text: 'I prefer diagrams',
  })
})

test('quoted, embedded, and multiline mentions stay ordinary chat', () => {
  assert.equal(parseMemoryCommand('“记住：示例”是什么意思'), null)
  assert.equal(parseMemoryCommand('先分析这句话：记住：案例'), null)
  assert.equal(parseMemoryCommand('段落\n忘记：多行'), null)
})

test('an explicit marker without text still parses so the composer can validate it', () => {
  assert.deepEqual(parseMemoryCommand('记住：'), { kind: 'remember', text: '' })
})

test('automatic memory slots format to readable Chinese labels with a safe fallback', () => {
  assert.equal(formatMemorySlotLabel('language'), '自动 · 语言偏好')
  assert.equal(formatMemorySlotLabel('code-language'), '自动 · 编程语言')
  assert.equal(formatMemorySlotLabel('profile:12ab34cd'), '自动 · 个人背景')
  assert.equal(formatMemorySlotLabel('tech-stack:deadbeef'), '自动 · 技术栈')
  assert.equal(formatMemorySlotLabel('project-decision:00112233'), '自动 · 项目决策')
  assert.equal(formatMemorySlotLabel('unknown-slot'), '自动记忆')
  assert.equal(formatMemorySlotLabel(undefined), '自动记忆')
})
