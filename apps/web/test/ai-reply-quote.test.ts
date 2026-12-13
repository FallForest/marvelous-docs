import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_AI_REPLY_QUOTE_CHARS, messagesForPersistence, normalizeAiReplyQuote, normalizeMessages,
  normalizeVersions, versionsForPersistence,
} from '../src/lib/ai'
import type { AiMessage } from '../src/lib/ai'

test('reply quotes trim whitespace, require an id and clip to the UTF-16 ceiling', () => {
  assert.deepEqual(normalizeAiReplyQuote({ messageId: 'answer-1', text: '  selected answer  ' }), {
    messageId: 'answer-1', text: 'selected answer',
  })
  assert.equal(normalizeAiReplyQuote({ messageId: '', text: 'answer' }), undefined)
  assert.equal(normalizeAiReplyQuote({ messageId: 'answer-1', text: '  ' }), undefined)
  const clipped = normalizeAiReplyQuote({ messageId: 'answer-1', text: 'x'.repeat(MAX_AI_REPLY_QUOTE_CHARS + 1) })
  assert.equal(clipped?.text.length, MAX_AI_REPLY_QUOTE_CHARS)
})

test('reply quotes remain separate from literal question text across saves and version snapshots', () => {
  const answer: AiMessage = {
    id: 'answer-1', role: 'assistant', content: 'The selected answer. Further details.',
  }
  const question: AiMessage = {
    id: 'question-1', role: 'user', content: 'Why is this answer important?',
    replyQuote: { messageId: 'answer-1', text: 'The selected answer.' },
  }
  const messages = [answer, question]
  assert.deepEqual(messagesForPersistence(messages), messages)
  assert.deepEqual(normalizeMessages(messages), messages)
  assert.deepEqual(versionsForPersistence([{ id: 'version-1', messages }]), [{ id: 'version-1', messages }])
  assert.deepEqual(normalizeVersions([{ id: 'version-1', messages }])[0]?.messages[1], question)
  assert.equal(question.content, 'Why is this answer important?')
})

test('a saved version without the quoted reply keeps the quote as a snapshot and the question literal', () => {
  const question: AiMessage = {
    id: 'question-2', role: 'user', content: 'Quote the absent answer.',
    replyQuote: { messageId: 'answer-absent', text: 'A quote that outlives its reply.' },
  }
  const version = { id: 'version-2', messages: [question] }
  assert.deepEqual(messagesForPersistence(version.messages), [question])
  assert.deepEqual(normalizeVersions([version])[0], version)
  assert.equal(question.content, 'Quote the absent answer.')
})

test('history normalization drops invalid quotes and assistant-side quote metadata', () => {
  const normalized = normalizeMessages([
    { id: 'q1', role: 'user', content: 'Question', replyQuote: { messageId: ' ', text: 'bad' } } as AiMessage,
    { id: 'a1', role: 'assistant', content: 'Answer', replyQuote: { messageId: 'q1', text: 'bad' } } as AiMessage,
  ])
  assert.equal(normalized[0]?.replyQuote, undefined)
  assert.equal(normalized[1]?.replyQuote, undefined)
})
