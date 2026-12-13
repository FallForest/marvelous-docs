import { useEffect, useRef, useState } from 'react'
import { api } from '../lib/endpoints'
import type { AiMemoryCommand, AiMemoryCommandOutcome } from '../lib/ai/memory-command'

type MemoryCommandScope = {
  token: string
  temporary: boolean
  chatId: string | null
  projectId: string | null
}

type CommandFeedback = {
  scope: string
  pending: boolean
  outcome?: AiMemoryCommandOutcome
  error?: string
}

export function useAiMemoryCommand({ token, temporary, chatId, projectId }: MemoryCommandScope) {
  const scope = JSON.stringify([temporary, chatId, projectId])
  const active = useRef<AbortController | null>(null)
  const [feedback, setFeedback] = useState<CommandFeedback | null>(null)

  useEffect(() => {
    return () => {
      active.current?.abort()
      active.current = null
    }
  }, [scope, token])
  useEffect(() => { setFeedback(null) }, [token])

  const run = async (command: AiMemoryCommand): Promise<boolean> => {
    if (active.current) return false
    const controller = new AbortController()
    active.current = controller
    setFeedback({ scope, pending: true })
    try {
      const { outcome } = await api.aiMemoryCommand(token, {
        ...command,
        ...(temporary ? { temporary: true } : chatId ? { chatId } : projectId ? { projectId } : {}),
      }, controller.signal)
      if (controller.signal.aborted) return false
      setFeedback({ scope, pending: false, outcome })
      return outcome === 'saved' || outcome === 'already-saved' || outcome === 'forgotten'
    } catch {
      if (!controller.signal.aborted) {
        setFeedback({ scope, pending: false, error: '记忆操作未完成，请稍后重试。' })
      }
      return false
    } finally {
      if (active.current === controller) active.current = null
    }
  }

  return {
    feedback: feedback?.scope === scope ? feedback : null,
    clear: () => {
      active.current?.abort()
      active.current = null
      setFeedback(null)
    },
    run,
  }
}
