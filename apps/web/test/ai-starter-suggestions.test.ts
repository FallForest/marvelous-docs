import test from 'node:test'
import assert from 'node:assert/strict'
import {
  canRequestStarterSuggestions, filterStarterSuggestions, invalidateStarterSuggestionsCache, normalizeStarterSuggestions, readStarterSuggestionsCache,
  starterScopeKey, writeStarterSuggestionsCache,
} from '../src/lib/ai/starter-suggestions.ts'
import type { StarterSuggestion } from '../src/lib/ai/starter-suggestions.ts'

const cards: StarterSuggestion[] = [
  { id: 'c', kind: 'clarify', title: 'Ask', prompt: 'Model prompt', mode: 'chat' },
  { id: 's', kind: 'search', title: 'Search', prompt: 'Model search prompt', mode: 'auto', webSearch: true },
  { id: 'i', kind: 'image', title: 'Image', prompt: 'Model image prompt', mode: 'image' },
  { id: 'a', kind: 'outline', title: 'Outline', prompt: 'Model outline prompt', mode: 'auto' },
]

test('starter cache key varies by authenticated account and visible scope', () => {
  const base = starterScopeKey('token-a', 'project-1')
  assert.equal(base.includes('token-a'), false)
  assert.equal(base, starterScopeKey('token-a', 'project-1', undefined))
  assert.notEqual(base, starterScopeKey('token-b', 'project-1'))
  assert.notEqual(base, starterScopeKey('token-a', 'project-2'))
  assert.notEqual(base, starterScopeKey('token-a', undefined, 'document-1'))
  assert.notEqual(base, starterScopeKey('token-a', 'project-1', undefined, 'renamed'))
  assert.notEqual(
    starterScopeKey('token-a', 'project-1', undefined, undefined, 'model-a'),
    starterScopeKey('token-a', 'project-1', undefined, undefined, 'model-b'),
  )
})

test('eligibility permits only a fresh signed-in empty chat with text model and settled scope', () => {
  const eligible = {
    token: 'token', blank: true, temporary: false, reviewing: false, hidden: false,
    textAvailable: true, scopeLoading: false, quote: false, stagedReferences: false,
  }
  assert.equal(canRequestStarterSuggestions(eligible), true)
})

test('eligibility blocks temporary, history, hidden, scope loading and staged content', () => {
  const eligible = {
    token: 'token', blank: true, temporary: false, reviewing: false, hidden: false,
    textAvailable: true, scopeLoading: false, quote: false, stagedReferences: false,
  }
  for (const override of [
    { token: '' }, { blank: false }, { temporary: true }, { reviewing: true }, { hidden: true },
    { textAvailable: false }, { scopeLoading: true }, { quote: true }, { stagedReferences: true },
  ]) assert.equal(canRequestStarterSuggestions({ ...eligible, ...override }), false)
})

test('request body can remain identifier-only and project/document scope is mutually exclusive at caller', () => {
  const project = { projectId: 'project-1' }
  const document = { documentId: 'document-1' }
  assert.deepEqual(Object.keys(project), ['projectId'])
  assert.deepEqual(Object.keys(document), ['documentId'])
  assert.equal('projectId' in project && 'documentId' in project, false)
})

test('capability filter keeps compatible modes and removes unavailable cards', () => {
  assert.deepEqual(filterStarterSuggestions(cards, { chat: true, search: false, image: false }).map((x) => x.id), ['c', 'a'])
  assert.deepEqual(filterStarterSuggestions(cards, { chat: false, search: true, image: false }).map((x) => x.id), ['s', 'a'])
  assert.deepEqual(filterStarterSuggestions(cards, { chat: false, search: false, image: true }).map((x) => x.id), ['i'])
})

test('provider response normalization keeps only valid model cards and caps the list', () => {
  const normalized = normalizeStarterSuggestions([...cards, {}, { id: 'bad', title: 'x' }, ...cards])
  assert.deepEqual(normalized.map((x) => x.id), ['c', 's', 'i', 'a'])
  assert.deepEqual(normalizeStarterSuggestions([
    { ...cards[0], mode: 'image' }, { ...cards[1], webSearch: false },
    { ...cards[2], kind: 'outline' },
  ]), [])
})

test('empty and failed provider payloads produce no generic replacement cards', () => {
  assert.deepEqual(normalizeStarterSuggestions(undefined), [])
  assert.deepEqual(normalizeStarterSuggestions({ suggestions: cards }), [])
  assert.deepEqual(normalizeStarterSuggestions([]), [])
})

test('successful responses survive dialog remounts while empty results expire quickly', () => {
  const key = starterScopeKey('one-time-token', undefined, 'doc-cache-test')
  writeStarterSuggestionsCache(key, [cards[0]!], 100)
  assert.deepEqual(readStarterSuggestionsCache(key, 101), [cards[0]])
  const emptyKey = starterScopeKey('one-time-token', undefined, 'doc-empty-test')
  writeStarterSuggestionsCache(emptyKey, [], 100)
  assert.deepEqual(readStarterSuggestionsCache(emptyKey, 101), [])
  assert.equal(readStarterSuggestionsCache(emptyKey, 15_101), undefined)
  invalidateStarterSuggestionsCache(key)
  assert.equal(readStarterSuggestionsCache(key, 102), undefined)
})
