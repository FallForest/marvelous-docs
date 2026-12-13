import assert from 'node:assert/strict'
import test from 'node:test'

import { buildAiMessageVersions } from '../src/lib/ai/message-versions'
import type { AiChatVersion, AiMessage } from '../src/lib/ai/types'

const u = (id: string, content: string): AiMessage => ({ id, role: 'user', content })
const a = (id: string, content: string): AiMessage => ({ id, role: 'assistant', content, status: 'complete' })
const v = (id: string, ...messages: AiMessage[]): AiChatVersion => ({ id, messages })

test('user edits form alternatives while edited child replies stay on their branch', () => {
  const base = [u('u1', 'question'), a('a1', 'answer')]
  const edited = [u('u1', 'edited question'), a('a2', 'edited answer')]
  const map = buildAiMessageVersions(base, [v('edit', ...edited)], null)

  assert.deepEqual(map.get(0), {
    index: 1,
    items: [{ versionId: 'edit', messageIndex: 0 }, { versionId: null, messageIndex: 0 }],
  })
  assert.equal(map.has(1), false, 'the reply behind an edited question is a different lineage')
})

test('nested assistant regeneration stays behind its exact parent branch', () => {
  const first = [u('u1', 'q'), a('a1', 'first'), u('u2', 'follow up'), a('a2', 'nested')]
  const regenerated = [u('u1', 'q'), a('a3', 'regenerated'), u('u2', 'follow up'), a('a4', 'other nested')]
  const map = buildAiMessageVersions(first, [v('regen', ...regenerated)], null)

  assert.equal(map.has(1), true)
  assert.equal(map.has(3), false, 'a child answer behind a different parent attempt is not an alternative')
})

test('restored current duplicates select live and viewing snapshot aliases', () => {
  const saved = [u('u1', 'q'), a('a1', 'old'), u('u2', 'next')]
  const current = [u('u1', 'q'), a('a2', 'new'), u('u2', 'next')]
  const versions = [v('old', ...saved), v('duplicate', ...saved), v('retry', u('u1', 'q'), a('a2', 'new'), u('u2', 'next'))]
  const live = buildAiMessageVersions(current, versions, null)
  assert.deepEqual(live.get(1)?.items, [
    { versionId: 'duplicate', messageIndex: 1 },
    { versionId: null, messageIndex: 1 },
  ])
  assert.equal(live.get(1)?.index, 1)

  const viewing = buildAiMessageVersions(saved, versions, 'old')
  assert.equal(viewing.get(1)?.items[viewing.get(1)!.index]?.versionId, 'old')
  assert.equal(viewing.get(1)?.items[viewing.get(1)!.index]?.messageIndex, 1)
})

test('assistant retries with identical text remain distinct and absent-role prefixes do not alias', () => {
  const first = [u('u1', 'q'), a('a1', 'same')]
  const second = [u('u1', 'q'), a('a2', 'same')]
  const otherParent = [u('u1', 'different'), a('a3', 'same')]
  const map = buildAiMessageVersions(first, [v('retry', ...second), v('other', ...otherParent)], null)
  assert.deepEqual(map.get(1)?.items.map(item => item.versionId), ['retry', null])
})

test('viewing an alternate user path indexes that snapshot and does not leak live child arrows', () => {
  const live = [u('u1', 'edited'), a('a1', 'live answer')]
  const viewed = [u('u1', 'original'), a('a2', 'viewed answer')]
  const alternate = [u('u1', 'original'), a('a3', 'another answer')]
  const map = buildAiMessageVersions(live, [v('viewed', ...viewed), v('alternate', ...alternate)], 'viewed')

  assert.equal(map.has(0), true, 'the user edit remains available while viewing the saved path')
  assert.equal(map.get(0)?.items[map.get(0)!.index]?.versionId, 'viewed')
  assert.equal(map.has(1), true, 'assistant retries on the viewed parent path remain available')
  assert.equal(map.get(1)?.items[map.get(1)!.index]?.versionId, 'viewed')
  assert.deepEqual(map.get(1)?.items.map(item => item.versionId), ['viewed', 'alternate'])
})

test('newest matching alternative wins even when an older snapshot has more follow-ups', () => {
  const olderLong = [u('u1', 'q'), a('a2', 'retry'), u('u2', 'follow up'), a('a4', 'follow-up answer')]
  const newerShort = [u('u1', 'q'), a('a2', 'retry')]
  const current = [u('u1', 'q'), a('a3', 'active')]
  const map = buildAiMessageVersions(current, [v('older', ...olderLong), v('newer', ...newerShort)], null)

  assert.deepEqual(map.get(1)?.items, [
    { versionId: 'newer', messageIndex: 1 },
    { versionId: null, messageIndex: 1 },
  ])
})
