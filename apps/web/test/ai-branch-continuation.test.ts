import test from 'node:test'
import assert from 'node:assert/strict'
import { MAX_CHAT_VERSIONS, versionsForBranchContinuation } from '../src/lib/ai'
import type { AiChatVersion, AiMessage } from '../src/lib/ai'

const message = (id: string, content = id): AiMessage => ({ id, role: 'user', content })
const version = (id: string, messages: AiMessage[]): AiChatVersion => ({ id, messages })

test('branch continuation snapshots the previous transcript once', () => {
  const current = [message('live')]
  const versions = [version('target', [message('branch')])]
  const next = versionsForBranchContinuation(versions, current, 'target')
  assert.equal(next[0]?.id, 'target')
  assert.equal(next.length, 2)
  assert.deepEqual(next[1]?.messages, current)
  assert.equal(versionsForBranchContinuation(next, current, 'target').length, next.length)
})

test('selected branch remains in the capped list when it would otherwise be evicted', () => {
  const versions = Array.from({ length: MAX_CHAT_VERSIONS }, (_, index) => version('v' + index, [message('m' + index)]))
  const next = versionsForBranchContinuation(versions, [message('live')], 'v0')
  assert.equal(next.length, MAX_CHAT_VERSIONS)
  assert.ok(next.some((item) => item.id === 'v0'))
  assert.ok(next.some((item) => item.messages[0]?.id === 'live'))
})

test('stashed live transcript keeps the question reply quote and file metadata', () => {
  const question: AiMessage = {
    ...message('question'),
    replyQuote: { messageId: 'answer', text: 'quoted excerpt' },
    files: [{ id: 'file-1', name: 'spec.pdf', mimeType: 'application/pdf', size: 2048 }],
  }
  const current = [question]
  const targetMessages: AiMessage[] = [message('branch')]
  const next = versionsForBranchContinuation([version('target', targetMessages)], current, 'target')
  const stash = next.find((item) => item.id !== 'target')?.messages[0]
  assert.equal(stash?.role, 'user')
  assert.equal(stash?.content, 'question')
  assert.deepEqual(stash?.replyQuote, { messageId: 'answer', text: 'quoted excerpt' })
  assert.deepEqual(stash?.files, [{ id: 'file-1', name: 'spec.pdf', mimeType: 'application/pdf', size: 2048 }])
  assert.deepEqual(next[0]?.messages, targetMessages)
})

test('an inline preview of a saved image does not create a duplicate stored branch', () => {
  const persisted: AiMessage = {
    id: 'answer', role: 'assistant', kind: 'image', content: '',
    image: { assetId: 'image-asset', mimeType: 'image/png' },
  }
  const live = { ...persisted, image: { ...persisted.image, dataUrl: 'data:image/png;base64,AAAA' } }
  const versions = [version('target', [message('branch')]), version('old-live', [persisted])]
  assert.deepEqual(versionsForBranchContinuation(versions, [live], 'target'), versions)
})

test('temporary continuation snapshots retain inline image bytes in RAM', () => {
  const current: AiMessage[] = [{ ...message('image'), image: { dataUrl: 'data:image/png;base64,AAAA', mimeType: 'image/png' } }]
  const next = versionsForBranchContinuation([version('target', [message('branch')])], current, 'target', true)
  assert.equal(next[1]?.messages[0]?.image?.dataUrl, 'data:image/png;base64,AAAA')
})
