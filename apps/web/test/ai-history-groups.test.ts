import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { groupChatsByRecency } from '../src/lib/ai/history-groups.ts'
import type { AiChatSummary } from '../src/lib/ai/types.ts'

function chat(id: string, updatedAt: string): AiChatSummary {
  return {
    id,
    title: id,
    mode: 'auto',
    archived: false,
    updatedAt,
    messageCount: 2,
    projectId: null,
    pinnedAt: null,
  }
}

test('groupChatsByRecency buckets chats into Today, Yesterday, 7d, 30d, and Earlier', () => {
  const now = new Date(2026, 11, 6, 14, 0, 0).getTime()
  const items = [
    chat('today-1', new Date(2026, 11, 6, 9, 0, 0).toISOString()),
    chat('yesterday-1', new Date(2026, 11, 5, 18, 0, 0).toISOString()),
    chat('week-1', new Date(2026, 11, 2, 12, 0, 0).toISOString()),
    chat('month-1', new Date(2026, 10, 15, 12, 0, 0).toISOString()),
    chat('older-1', new Date(2026, 9, 1, 12, 0, 0).toISOString()),
  ]

  const groups = groupChatsByRecency(items, now)
  assert.deepEqual(
    groups.map((g) => [g.label, g.chats.map((c) => c.id)]),
    [
      ['今天', ['today-1']],
      ['昨天', ['yesterday-1']],
      ['近 7 天', ['week-1']],
      ['近 30 天', ['month-1']],
      ['更早', ['older-1']],
    ],
  )
})

test('groupChatsByRecency omits empty buckets and handles invalid dates', () => {
  const now = new Date(2026, 11, 6, 14, 0, 0).getTime()
  assert.deepEqual(groupChatsByRecency([], now), [])
  const groups = groupChatsByRecency([chat('bad-date', 'not-a-date')], now)
  assert.deepEqual(groups.map((g) => g.label), ['更早'])
})

test('every ArtIconName in ArtIcon.tsx has a corresponding webp asset', () => {
  const artIconSrc = readFileSync(resolve(import.meta.dirname, '../src/components/ui/ArtIcon.tsx'), 'utf8')
  const unionMatch = /type ArtIconName =([\s\S]*?)\n\s*\ntype ArtIconProps/.exec(artIconSrc)
  assert.ok(unionMatch, 'ArtIconName union must exist in ArtIcon.tsx')
  const names = [...unionMatch[1]!.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]!)
  assert.ok(names.length >= 46, 'expected at least 46 ArtIcon names, got ' + names.length)
  for (const name of names) {
    const file = resolve(import.meta.dirname, `../public/art/handdrawn-v1/icons/${name}.webp`)
    assert.ok(existsSync(file), `missing hand-drawn webp asset for ArtIcon "${name}": ${file}`)
  }
})
