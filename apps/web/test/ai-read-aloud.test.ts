import assert from 'node:assert/strict'
import test from 'node:test'
import { assistantSpeechText } from '../src/lib/ai/markdown.ts'

test('assistantSpeechText keeps prose and labels while excluding code and quiz payloads', () => {
  const source = [
    '# **标题**',
    '',
    '这是一段 *说明*，包含 `inline words` 和 [帮助链接](https://example.com/path)。',
    '',
    '课**程**表 www.example.com',
    '',
    '- 第一项',
    '- 第二项',
    '',
    '| 名称 | 值 |',
    '| --- | --- |',
    '| 温度 | 20 度 |',
    '',
    '```ts',
    'secretCode()',
    '```',
    '',
    '```ai-quiz',
    '{"question":"spoiler","answer":"hidden"}',
    '```',
    '',
    'https://example.com/remote',
  ].join('\n')

  const speech = assistantSpeechText(source)
  assert.match(speech, /标题/)
  assert.match(speech, /这是一段 说明，包含 inline words 和 帮助链接/)
  assert.match(speech, /课程表/)
  assert.match(speech, /第一项/)
  assert.match(speech, /温度/)
  assert.match(speech, /20 度/)
  assert.doesNotMatch(speech, /example\.com|secretCode|spoiler|answer|ai-quiz|\*|`|\|/)
})

test('assistantSpeechText includes only a validated visual title, never its JSON', () => {
  const speech = assistantSpeechText([
    '前文。',
    '',
    '```ai-visual',
    '{"type":"flow","title":"流程图","steps":["开始","结束"]}',
    '```',
    '',
    '```ai-visual',
    '{"type":"flow","title":"Invalid","steps":[]}',
    '```',
    '',
    '后文。',
  ].join('\n'))

  assert.equal(speech, '前文。\n流程图\n后文。')
  assert.doesNotMatch(speech, /steps|开始|Invalid/)
})

test('assistantSpeechText omits raw HTML and control characters', () => {
  const speech = assistantSpeechText('保留 <script>alert(1)</script> 文字。\u0001')
  assert.equal(speech, '保留 文字。')
})

test('assistantSpeechText stays silent for a code-only or URL-only reply but keeps link labels beside formatting', () => {
  assert.equal(assistantSpeechText(['```ts', 'secretCode()', '```'].join('\n')), '')
  assert.equal(assistantSpeechText('https://example.com/remote'), '')
  assert.equal(
    assistantSpeechText('查看**重点**：[帮助链接](https://example.com/docs) 以及 `inline words`'),
    '查看重点：帮助链接 以及 inline words',
  )
})
