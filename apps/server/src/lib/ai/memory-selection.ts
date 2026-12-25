import { AI_LIMITS } from './messages.js'
import { projectContextTerms } from './project-context-terms.js'

/** Minimal shape required to rank saved memories into the prompt budget. */
export type SelectableMemory = {
  text: string
  pinned?: boolean
}

/**
 * Pick at most `limit` saved memories for one turn:
 *   1. Pinned memories first (preserving caller's recency order).
 *   2. Unpinned memories matching meaningful terms from `query`, ranked by
 *      distinctive identifier hit, distinct term count, then recency.
 *   3. Remaining unpinned memories in caller's recency order so general style
 *      or preference facts still fill unused budget.
 *
 * Pure and database-free so both account and project saved memories share one
 * ranking contract and can be unit-tested without PostgreSQL.
 */
export function selectRelevantMemories<T extends SelectableMemory>(
  memories: readonly T[],
  query: string,
  limit = AI_LIMITS.injectedMemories,
): T[] {
  if (limit <= 0 || !memories.length) return []

  const pinned: T[] = []
  const unpinned: Array<{ item: T; index: number }> = []
  for (let index = 0; index < memories.length; index += 1) {
    const item = memories[index]
    if (!item || !item.text.trim()) continue
    if (item.pinned === true) pinned.push(item)
    else unpinned.push({ item, index })
  }

  if (pinned.length >= limit) return pinned.slice(0, limit)
  if (!unpinned.length) return pinned

  const terms = projectContextTerms(query ?? '', { meaningful: true, limit: 16 })
  if (!terms.length) {
    return [...pinned, ...unpinned.map((entry) => entry.item)].slice(0, limit)
  }

  const matched: Array<{ item: T; index: number; hits: number; identifierHit: boolean }> = []
  const rest: T[] = []
  for (const entry of unpinned) {
    const lower = entry.item.text.toLowerCase()
    let hits = 0
    let identifierHit = false
    for (const term of terms) {
      if (!term || !lower.includes(term)) continue
      hits += 1
      if (!identifierHit && term.length >= 4 && /[0-9]/.test(term)) {
        identifierHit = true
      }
    }
    if (hits > 0) {
      matched.push({ item: entry.item, index: entry.index, hits, identifierHit })
    } else {
      rest.push(entry.item)
    }
  }

  matched.sort((a, b) => {
    if (a.identifierHit !== b.identifierHit) return a.identifierHit ? -1 : 1
    if (a.hits !== b.hits) return b.hits - a.hits
    return a.index - b.index
  })

  return [
    ...pinned,
    ...matched.map((entry) => entry.item),
    ...rest,
  ].slice(0, limit)
}
