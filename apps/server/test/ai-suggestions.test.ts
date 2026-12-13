import test from 'node:test'
import assert from 'node:assert/strict'
import { validateAiSuggestions } from '../src/routes/ai-suggestions.js'

test('AI starters only expose supported, structurally valid suggestions', () => {
  const raw = JSON.stringify({ suggestions: [
    { kind: 'clarify', title: 'Clarify the goal', prompt: 'Ask me what outcome I want.', mode: 'chat' },
    { kind: 'search', title: 'Find sources', prompt: 'Find recent sources about this topic.', mode: 'auto', webSearch: true },
    { kind: 'image', title: 'Create a cover', prompt: 'Create a simple cover illustration.', mode: 'image' },
    { kind: 'outline', title: 'Unsupported mode', prompt: 'Make an outline.', mode: 'auto' },
  ] })
  const suggestions = validateAiSuggestions(raw, { search: true, image: false })
  assert.deepEqual(suggestions.map(item => item.kind), ['clarify', 'search'])
  assert.notEqual(suggestions[0]!.id, suggestions[1]!.id)
})

test('AI starters accept an image suggestion when the image capability is on', () => {
  const raw = JSON.stringify({ suggestions: [{
    kind: 'image', title: 'Sketch a cover', prompt: 'Draw a simple cover image for this note.', mode: 'image',
  }] })
  const suggestions = validateAiSuggestions(raw, { search: false, image: true })
  assert.deepEqual(suggestions.map(item => item.kind), ['image'])
  assert.equal(suggestions[0]!.mode, 'image')
  assert.equal(typeof suggestions[0]!.id, 'string')
  // Same shape, capability off: supported fields are not enough on their own.
  assert.deepEqual(validateAiSuggestions(raw, { search: true, image: false }), [])
})

test('AI starters reject a search suggestion without webSearch:true', () => {
  const missing = JSON.stringify({ suggestions: [{
    kind: 'search', title: 'Find sources', prompt: 'Look up recent sources on this topic.', mode: 'auto',
  }] })
  assert.deepEqual(validateAiSuggestions(missing, { search: true, image: true }), [])

  // webSearch is the literal true: an explicit false only invalidates that card.
  const explicitFalse = JSON.stringify({ suggestions: [
    { kind: 'clarify', title: 'Clarify the goal', prompt: 'Ask me what outcome I want.', mode: 'chat' },
    { kind: 'search', title: 'Find sources', prompt: 'Look up recent sources on this topic.', mode: 'auto', webSearch: false },
  ] })
  assert.deepEqual(validateAiSuggestions(explicitFalse, { search: true, image: true }).map(item => item.kind), ['clarify'])

  // Well formed but the capability is off.
  const valid = JSON.stringify({ suggestions: [{
    kind: 'search', title: 'Find sources', prompt: 'Look up recent sources on this topic.', mode: 'auto', webSearch: true,
  }] })
  assert.deepEqual(validateAiSuggestions(valid, { search: false, image: true }), [])
})

test('AI starters still accept a search suggestion that carries webSearch:true', () => {
  const raw = JSON.stringify({ suggestions: [{
    kind: 'search', title: 'Find sources', prompt: 'Look up recent sources on this topic.', mode: 'auto', webSearch: true,
  }] })
  assert.deepEqual(validateAiSuggestions(raw, { search: true, image: false }).map(item => item.kind), ['search'])
})

test('AI starters discard parseable output whose structure is wrong', () => {
  // The envelope parses, but suggestions is not an array.
  assert.deepEqual(validateAiSuggestions(JSON.stringify({ suggestions: { kind: 'clarify' } }), { search: false, image: false }), [])
  // A truncated stream must fail closed rather than throw out of the validator.
  assert.deepEqual(validateAiSuggestions('{"suggestions":[{"kind":"clarify"', { search: true, image: true }), [])
  // An unknown kind is not coerced: the whole response is rejected.
  assert.deepEqual(validateAiSuggestions(JSON.stringify({ suggestions: [{
    kind: 'execute', title: 'Run it', prompt: 'Run this for me.', mode: 'chat',
  }] }), { search: true, image: true }), [])
})

test('AI starters fail closed on malformed, oversized, or executable shaped output', () => {
  assert.deepEqual(validateAiSuggestions('not json', { search: true, image: true }), [])
  assert.equal(validateAiSuggestions(JSON.stringify({ suggestions: Array.from({ length: 5 }, (_, index) => ({
    kind: 'clarify', title: `Ask ${index}`, prompt: `Ask me ${index}.`, mode: 'chat',
  })) }), { search: false, image: false }).length, 4)
  assert.equal(validateAiSuggestions(JSON.stringify({ suggestions: [{
    kind: 'clarify', title: 'Ask', prompt: 'Run this executable action.', mode: 'chat', extra: 'ignored fields are rejected',
  }] }), { search: false, image: false }).length, 0)
})

test('AI starters accept one JSON fence and skip malformed or duplicate cards', () => {
  const valid = { kind: 'clarify', title: '目标', prompt: '明确目标。', mode: 'chat' }
  const fenced = '```json\n' + JSON.stringify({ suggestions: [null, { ...valid, extra: true }, valid, valid] }) + '\n```'
  const suggestions = validateAiSuggestions(fenced, { search: false, image: false })
  assert.equal(suggestions.length, 1)
  assert.equal(suggestions[0]!.title, '目标')
  assert.deepEqual(validateAiSuggestions('```json\n{}\n```\n```json\n{}\n```', { search: true, image: true }), [])
})

test('AI starters enforce capability and mode rules while skipping malformed neighbors', () => {
  const raw = JSON.stringify({ suggestions: [
    { kind: 'search', title: 'Search', prompt: 'Search web.', mode: 'chat', webSearch: true },
    { kind: 'image', title: 'Image', prompt: 'Make image.', mode: 'image' },
    { kind: 'outline', title: 'Outline', prompt: 'Make outline.', mode: 'chat' },
  ] })
  assert.deepEqual(validateAiSuggestions(raw, { search: false, image: false }).map(item => item.kind), ['outline'])
})
