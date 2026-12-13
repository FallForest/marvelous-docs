import { useEffect, useState } from 'react'
import { api } from '../lib/endpoints'
import {
  invalidateStarterSuggestionsCache, normalizeStarterSuggestions, readStarterSuggestionsCache,
  starterScopeKey, writeStarterSuggestionsCache,
} from '../lib/ai/starter-suggestions'
import type { StarterSuggestion } from '../lib/ai/starter-suggestions'

type StarterScope = {
  enabled: boolean
  token: string
  projectId?: string
  documentId?: string
  revision?: string | null
  model?: string | null
  defaultModel?: string | null
}

export function useAiStarterSuggestions({
  enabled, token, projectId, documentId, revision, model, defaultModel,
}: StarterScope) {
  const key = starterScopeKey(token, projectId, documentId, revision, model)
  const [request, setRequest] = useState(0)
  const [result, setResult] = useState<{ key: string; request: number; suggestions: StarterSuggestion[] } | null>(null)

  useEffect(() => {
    if (!enabled) return
    const cached = readStarterSuggestionsCache(key)
    if (cached !== undefined) {
      setResult({ key, request, suggestions: cached })
      return
    }

    const controller = new AbortController()
    function settle(suggestions: StarterSuggestion[]) {
      if (controller.signal.aborted) return
      writeStarterSuggestionsCache(key, suggestions)
      setResult({ key, request, suggestions })
    }
    const timer = window.setTimeout(() => {
      void api.aiSuggestions(token, {
        ...(projectId ? { projectId } : {}),
        ...(documentId ? { documentId } : {}),
        ...(model && model !== defaultModel ? { model } : {}),
      }, controller.signal).then(
        ({ suggestions }) => settle(normalizeStarterSuggestions(suggestions)),
        () => settle([]),
      )
    }, 180)

    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [enabled, key, request, token, projectId, documentId, model, defaultModel])

  const current = enabled && result?.key === key ? result : null
  const loading = enabled && current?.request !== request
  const refresh = () => {
    if (!enabled || loading) return
    invalidateStarterSuggestionsCache(key)
    setRequest(previous => previous + 1)
  }

  return {
    suggestions: current?.suggestions ?? [],
    loading,
    settled: current !== null,
    refresh,
  }
}
