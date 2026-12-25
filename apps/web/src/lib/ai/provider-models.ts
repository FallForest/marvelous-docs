import type { AiProviderKind } from './types'

const IMAGE_MODEL_PATTERN = /(image|dall-e|flux|imagen|ideogram|midjourney|seedream|recraft|kolors|cogview|sdxl|stable-diffusion|banana)/i
const NON_CHAT_UTILITY_PATTERN = /(embedding|tts|whisper|moderation|rerank|dall-e|gpt-image|imagen|flux|midjourney|seedream|recraft|kolors|cogview|sdxl|stable-diffusion)/i

/**
 * Normalizes and sorts upstream model IDs for the active provider surface.
 *
 * Relay providers frequently return 50–100 mixed models (chat, image, audio,
 * embeddings). Floating the surface-relevant models to the top lets an admin
 * pick a chat or image model without hunting through utility entries.
 */
export function sortProviderModels(models: readonly string[], kind: AiProviderKind): string[] {
  const unique: string[] = []
  const seen = new Set<string>()
  for (const raw of models) {
    if (typeof raw !== 'string') continue
    const id = raw.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  const rank = (id: string): number => {
    if (kind === 'image') return IMAGE_MODEL_PATTERN.test(id) ? 0 : 1
    return NON_CHAT_UTILITY_PATTERN.test(id) ? 1 : 0
  }
  return unique.sort((a, b) => {
    const diff = rank(a) - rank(b)
    return diff !== 0 ? diff : a.localeCompare(b)
  })
}

/** Case-insensitive substring filter for discovered model lists. */
export function filterProviderModels(models: readonly string[], query: string): string[] {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...models]
  return models.filter(model => model.toLowerCase().includes(needle))
}

/** Extracts a compact host label from a provider URL for status badges. */
export function hostOfUrl(url: string): string {
  const text = url.trim()
  if (!text) return ''
  try {
    return new URL(text).host
  } catch {
    return ''
  }
}
