import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseMemoryCommand } from '../src/lib/ai/memory-command.ts'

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
