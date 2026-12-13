import test from 'node:test'
import assert from 'node:assert/strict'
import { aiStatus, chatUpstreamFor, configuredChatModels, personalizedSystemPrompt } from '../src/lib/ai/index.js'
import type { AiSettings } from '../src/lib/ai/index.js'

const settings: AiSettings = {
  baseUrl: 'https://ai.example/v1',
  apiKey: 'server-only-key',
  chatModel: 'default-model',
  chatModels: ['fast-model', 'default-model', ' fast-model '],
  responsesModel: 'responses-model',
  imageBaseUrl: '',
  imageApiKey: '',
  imageModel: 'image-model',
  imageEditEnabled: false,
  timeoutMs: 120_000,
  classifierTimeoutMs: 10_000,
}

test('the chat allowlist keeps the default first and removes duplicates', () => {
  assert.deepEqual(configuredChatModels(settings), ['default-model', 'fast-model'])
  assert.deepEqual(aiStatus(settings).chatModels, ['default-model', 'fast-model'])
  assert.equal(chatUpstreamFor(settings)?.model, 'default-model')
  assert.equal(chatUpstreamFor(settings, 'fast-model')?.model, 'fast-model')
  // URL and key always come from operator configuration.
  assert.equal(chatUpstreamFor(settings, 'fast-model')?.baseUrl, 'https://ai.example/v1')
  assert.equal(chatUpstreamFor(settings, 'fast-model')?.apiKey, 'server-only-key')
})

test('personalization is fenced and limited to ten memories', () => {
  const prompt = personalizedSystemPrompt('SYSTEM-RULES', {
    instructions: 'Keep answers short.',
    memories: Array.from({ length: 12 }, (_, index) => 'fact-' + (index + 1)),
  })
  assert.ok(prompt.startsWith('SYSTEM-RULES'))
  assert.ok(prompt.includes('Keep answers short.'))
  assert.ok(prompt.includes('fact-10'))
  assert.ok(!prompt.includes('fact-11'), 'only ten memories may be injected')
  assert.ok(prompt.includes('系统规则为准'), 'the system prompt remains authoritative')
})

test('absent personalization leaves the system prompt untouched', () => {
  assert.equal(personalizedSystemPrompt('SYSTEM-RULES', null), 'SYSTEM-RULES')
  assert.equal(personalizedSystemPrompt('SYSTEM-RULES', { instructions: '  ', memories: [] }), 'SYSTEM-RULES')
})
