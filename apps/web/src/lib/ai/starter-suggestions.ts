import type { AiMode } from './types'

export type StarterKind = 'clarify' | 'outline' | 'search' | 'image'

export type StarterSuggestion = {
  id: string
  kind: StarterKind
  title: string
  prompt: string
  mode: AiMode
  webSearch?: boolean
}

export type StarterCapabilities = { chat: boolean; search: boolean; image: boolean }

const CACHE_LIMIT = 32
const CACHE_SUCCESS_MS = 5 * 60_000
const CACHE_EMPTY_MS = 15_000
const starterCache = new Map<string, { suggestions: StarterSuggestion[]; expiresAt: number }>()

/** Keep requests narrowly scoped to identifiers; labels and user content never enter the body. */
export function starterScopeKey(token: string, projectId?: string | null, documentId?: string | null, revision?: string | null, model?: string | null): string {
  // Authentication material must not be retained by the module cache. Tokens
  // are high entropy; this compact fingerprint only partitions in-memory UI data.
  let a = 0xcbf29ce484222325n
  let b = 0x84222325cbf29ce4n
  for (const character of token) {
    const point = BigInt(character.codePointAt(0) ?? 0)
    a = BigInt.asUintN(64, (a ^ point) * 0x100000001b3n)
    b = BigInt.asUintN(64, (b ^ (point + 0x9e3779b9n)) * 0x100000001b3n)
  }
  return JSON.stringify([a.toString(16), b.toString(16), projectId ?? null, documentId ?? null, revision ?? null, model ?? null])
}

export function readStarterSuggestionsCache(key: string, now = Date.now()): StarterSuggestion[] | undefined {
  const cached = starterCache.get(key)
  if (!cached) return undefined
  if (cached.expiresAt <= now) {
    starterCache.delete(key)
    return undefined
  }
  // Refresh recency so active scopes survive the bounded eviction policy.
  starterCache.delete(key)
  starterCache.set(key, cached)
  return cached.suggestions
}

export function writeStarterSuggestionsCache(key: string, suggestions: StarterSuggestion[], now = Date.now()): void {
  starterCache.delete(key)
  starterCache.set(key, { suggestions, expiresAt: now + (suggestions.length ? CACHE_SUCCESS_MS : CACHE_EMPTY_MS) })
  while (starterCache.size > CACHE_LIMIT) starterCache.delete(starterCache.keys().next().value as string)
}

export function invalidateStarterSuggestionsCache(key: string): void {
  starterCache.delete(key)
}

export function filterStarterSuggestions(items: StarterSuggestion[], capabilities: StarterCapabilities): StarterSuggestion[] {
  return items.filter((item) => {
    if (item.kind === 'image' || item.mode === 'image') return capabilities.image
    if (item.webSearch || item.kind === 'search') return capabilities.search
    if (item.mode === 'chat') return capabilities.chat
    return capabilities.chat || capabilities.search
  }).slice(0, 4)
}

export function normalizeStarterSuggestions(value: unknown): StarterSuggestion[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is StarterSuggestion => {
    if (!item || typeof item !== 'object') return false
    const candidate = item as Partial<StarterSuggestion>
    return typeof candidate.id === 'string' && Boolean(candidate.id.trim())
      && typeof candidate.title === 'string' && Boolean(candidate.title.trim())
      && typeof candidate.prompt === 'string' && Boolean(candidate.prompt.trim())
      && ['clarify', 'outline', 'search', 'image'].includes(candidate.kind ?? '')
      && ['chat', 'auto', 'image'].includes(candidate.mode ?? '')
      && (candidate.kind === 'image' ? candidate.mode === 'image' && candidate.webSearch === undefined
        : candidate.mode !== 'image' && (candidate.kind === 'search'
          ? candidate.mode === 'auto' && candidate.webSearch === true
          : candidate.webSearch === undefined))
  }).slice(0, 4)
}

export function canRequestStarterSuggestions(input: {
  token: string; blank: boolean; temporary: boolean; reviewing: boolean; hidden: boolean;
  textAvailable: boolean; scopeLoading: boolean; quote: boolean; stagedReferences: boolean;
}): boolean {
  return Boolean(input.token && input.blank && !input.temporary && !input.reviewing && !input.hidden
    && input.textAvailable && !input.scopeLoading && !input.quote && !input.stagedReferences)
}
