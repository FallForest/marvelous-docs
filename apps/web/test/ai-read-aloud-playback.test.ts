import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chooseLocalSpeechVoice, splitSpeechText } from '../src/lib/ai/read-aloud-playback'

test('speech chunks preserve Unicode text and stay within the code point limit', () => {
  const input = ('这是一个完整的句子。'.repeat(22) + '🙂abc '.repeat(40)).trim()
  const chunks = splitSpeechText(input, 24)
  assert.ok(chunks.length > 1)
  assert.equal(chunks.join(''), input)
  assert.ok(chunks.every((chunk) => Array.from(chunk).length <= 24))
  assert.ok(chunks.some((chunk) => chunk.endsWith('。')))
})

test('speech chunks accept long unbroken text without splitting surrogate pairs', () => {
  const input = '🌍'.repeat(35)
  const chunks = splitSpeechText(input, 10)
  assert.deepEqual(chunks, ['🌍'.repeat(10), '🌍'.repeat(10), '🌍'.repeat(10), '🌍'.repeat(5)])
})

test('voice selection only returns local voices and prefers the reply language', () => {
  const voices = [
    { lang: 'en-US', localService: false },
    { lang: 'en-GB', localService: true },
    { lang: 'zh-CN', localService: true },
  ]
  assert.equal(chooseLocalSpeechVoice(voices, 'hello'), voices[1])
  assert.equal(chooseLocalSpeechVoice(voices, '你好'), voices[2])
  assert.equal(chooseLocalSpeechVoice([voices[0]!], 'hello'), null)
})

test('voice selection matches Japanese and Korean scripts when local voices exist', () => {
  const voices = [
    { lang: 'zh-CN', localService: true },
    { lang: 'ja-JP', localService: true },
    { lang: 'ko-KR', localService: true },
  ]
  assert.equal(chooseLocalSpeechVoice(voices, 'こんにちは'), voices[1])
  assert.equal(chooseLocalSpeechVoice(voices, '안녕하세요'), voices[2])
})
