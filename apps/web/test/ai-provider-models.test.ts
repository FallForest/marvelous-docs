import test from 'node:test'
import assert from 'node:assert/strict'
import { filterProviderModels, hostOfUrl, sortProviderModels } from '../src/lib/ai/provider-models.ts'

test('sortProviderModels prioritizes image models on the image tab and deduplicates', () => {
  const input = ['gpt-5.1', 'text-embedding-3-large', 'gpt-image-2.6-flare', 'flux-pro', 'gpt-5.1', '  ']
  const sorted = sortProviderModels(input, 'image')
  assert.deepEqual(sorted.slice(0, 2), ['flux-pro', 'gpt-image-2.6-flare'])
  assert.equal(sorted.length, 4)
})

test('sortProviderModels pushes utility and image models below conversational models on the chat tab', () => {
  const input = ['text-embedding-3-small', 'gpt-image-1', 'claude-sonnet-4', 'gpt-6.2-sol', 'whisper-1']
  const sorted = sortProviderModels(input, 'chat')
  assert.deepEqual(sorted.slice(0, 2), ['claude-sonnet-4', 'gpt-6.2-sol'])
  assert.deepEqual(sorted.slice(2), ['gpt-image-1', 'text-embedding-3-small', 'whisper-1'])
})

test('filterProviderModels matches case-insensitively and returns all on empty query', () => {
  const models = ['gpt-6.2-sol', 'gpt-image-2.6-flare', 'claude-sonnet-4']
  assert.deepEqual(filterProviderModels(models, ''), models)
  assert.deepEqual(filterProviderModels(models, 'IMAGE'), ['gpt-image-2.6-flare'])
  assert.deepEqual(filterProviderModels(models, 'sol'), ['gpt-6.2-sol'])
})

test('hostOfUrl extracts hostname cleanly and tolerates invalid URLs', () => {
  assert.equal(hostOfUrl('https://www.66hxhx.xyz/v1'), 'www.66hxhx.xyz')
  assert.equal(hostOfUrl('https://api.openai.com/v1'), 'api.openai.com')
  assert.equal(hostOfUrl('not a url'), '')
  assert.equal(hostOfUrl(''), '')
})
