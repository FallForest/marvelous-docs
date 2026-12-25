import type { AiChatMessage } from './types.js'
import { z } from 'zod'

/** Bound and validate the opaque attribution plus user-supplied reply excerpt. */
export const MAX_REPLY_QUOTE_CHARS = 3600
export const replyQuoteSchema = z.object({
  messageId: z.string().trim().min(1).max(128),
  text: z.string().trim().min(1).max(MAX_REPLY_QUOTE_CHARS),
}).strict()
export const replyQuoteTextSchema = replyQuoteSchema.pick({ text: true }).strict()

/**
 * Input and output ceilings.
 *
 * The browser enforces the same message/total numbers for a friendly counter,
 * but the server is authoritative: it is the only place that can stop a client
 * from sending a 40 MB conversation or asking a model to stream forever.
 */
export const AI_LIMITS = {
  messages: 24,
  messageChars: 8_000,
  totalChars: 24_000,
  outputChars: 60_000,
  imagePromptChars: 4_000,
  classifierMessages: 6,
  classifierChars: 6_000,
  classifierOutputChars: 32,
  modelChars: 200,
  personalizationInstructionsChars: 4_000,
  memoryChars: 300,
  memories: 50,
  projectMemories: 30,
  injectedMemories: 10,
  imageBase64Chars: 20 * 1024 * 1024,
  imageResponseBytes: 24 * 1024 * 1024,
  chatResponseBytes: 2 * 1024 * 1024,
} as const

/** Drop empty entries without silently inventing content. */
export function cleanConversation(messages: readonly AiChatMessage[]): AiChatMessage[] {
  return messages
    .map((message) => ({ role: message.role, content: message.content.trim() }))
    .filter((message) => message.content.length > 0)
}

/**
 * Keep the newest turns that fit both the message and character budget.
 *
 * "Newest" matters: if a conversation has to be shortened, the current question
 * and its immediate context are more useful than the greeting at the top. The
 * server-side schema already rejects oversized input; this helper is for the
 * classifier and for any future caller that wants a safe projection.
 */
export function recentMessages(messages: readonly AiChatMessage[], maxMessages = AI_LIMITS.classifierMessages, maxChars = AI_LIMITS.classifierChars): AiChatMessage[] {
  const selected: AiChatMessage[] = []
  let used = 0
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message) continue
    const content = message.content.trim()
    if (!content) continue
    if (selected.length >= maxMessages) break
    const remaining = maxChars - used
    if (remaining <= 0) break
    const clipped = content.length > remaining ? content.slice(0, remaining) : content
    if (!clipped) break
    selected.unshift({ role: message.role, content: clipped })
    used += clipped.length
  }
  return selected
}

/**
 * The image prompt is the latest user request, bounded independently.
 *
 * A 24k-character explanation is useful chat context but a poor image prompt;
 * image models have their own much smaller ceiling. Keeping the last user turn
 * also matches what the user sees in the message they are waiting on.
 */
export function imagePromptFrom(messages: readonly AiChatMessage[]): string {
  const last = messages.at(-1)
  return (last?.content || '').trim().slice(0, AI_LIMITS.imagePromptChars)
}

/** Latest user text, used by auto-classification if a caller has no history. */
export function lastUserText(messages: readonly AiChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role === 'user') return messages[index]!.content
  }
  return ''
}
