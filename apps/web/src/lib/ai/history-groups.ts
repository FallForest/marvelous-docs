import type { AiChatSummary } from './types'

export type AiChatGroupLabel = '今天' | '昨天' | '近 7 天' | '近 30 天' | '更早'

export type AiChatGroup = {
  label: AiChatGroupLabel
  chats: AiChatSummary[]
}

const DAY_MS = 86_400_000

/**
 * Buckets saved conversations by recency relative to local calendar midnight,
 * matching ChatGPT Web's sidebar history grouping while preserving input order.
 */
export function groupChatsByRecency(
  chats: readonly AiChatSummary[],
  now = Date.now(),
): AiChatGroup[] {
  if (chats.length === 0) return []
  const todayStart = new Date(now)
  todayStart.setHours(0, 0, 0, 0)
  const todayMs = todayStart.getTime()
  const yesterdayMs = todayMs - DAY_MS
  const weekMs = todayMs - 7 * DAY_MS
  const monthMs = todayMs - 30 * DAY_MS

  const buckets: Record<AiChatGroupLabel, AiChatSummary[]> = {
    今天: [],
    昨天: [],
    '近 7 天': [],
    '近 30 天': [],
    更早: [],
  }

  for (const chat of chats) {
    const time = Date.parse(chat.updatedAt || '')
    if (!Number.isFinite(time) || time < monthMs) {
      buckets.更早.push(chat)
    } else if (time >= todayMs) {
      buckets.今天.push(chat)
    } else if (time >= yesterdayMs) {
      buckets.昨天.push(chat)
    } else if (time >= weekMs) {
      buckets['近 7 天'].push(chat)
    } else {
      buckets['近 30 天'].push(chat)
    }
  }

  const order: AiChatGroupLabel[] = ['今天', '昨天', '近 7 天', '近 30 天', '更早']
  return order
    .filter((label) => buckets[label].length > 0)
    .map((label) => ({ label, chats: buckets[label] }))
}
