import { useCallback, useEffect, useRef, useState } from 'react'
import {
  chooseLocalSpeechVoice, NO_LOCAL_SPEECH_VOICE_ERROR, SPEECH_UNAVAILABLE_ERROR, splitSpeechText,
} from '../lib/ai/read-aloud-playback'

type PlaybackStatus = 'idle' | 'starting' | 'playing' | 'paused'
type PendingPlayback = { text: string; chunks: string[] }

export type AiReadAloudPlayback = {
  available: boolean
  activeId: string | null
  status: PlaybackStatus
  play: (id: string, text: string) => void
  pause: () => void
  resume: () => void
  stop: () => void
  error: string | null
}

const VOICE_WAIT_MS = 2500
const VOICE_POLL_MS = 200

/** Browser-only reply playback. Text and utterances never leave the device. */
export function useAiReadAloud(scope: string): AiReadAloudPlayback {
  const [available, setAvailable] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [status, setStatus] = useState<PlaybackStatus>('idle')
  const [error, setError] = useState<string | null>(null)
  const synthesisRef = useRef<SpeechSynthesis | null>(null)
  const voicesRef = useRef<SpeechSynthesisVoice[]>([])
  const pendingRef = useRef<PendingPlayback | null>(null)
  const tokenRef = useRef(0)
  const indexRef = useRef(0)
  const ownsPlaybackRef = useRef(false)
  const utteranceActiveRef = useRef(false)
  const utteranceRef = useRef<SpeechSynthesisUtterance | null>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const voicePollRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const cancelTimers = useCallback(() => {
    if (timerRef.current !== null) clearTimeout(timerRef.current)
    if (voicePollRef.current !== null) clearInterval(voicePollRef.current)
    timerRef.current = null
    voicePollRef.current = null
  }, [])

  const stop = useCallback(() => {
    tokenRef.current += 1
    pendingRef.current = null
    indexRef.current = 0
    utteranceActiveRef.current = false
    utteranceRef.current = null
    cancelTimers()
    if (ownsPlaybackRef.current) { try { synthesisRef.current?.cancel() } catch { /* browser teardown */ } }
    ownsPlaybackRef.current = false
    setActiveId(null)
    setStatus('idle')
  }, [cancelTimers])

  const startNextRef = useRef<() => void>(() => undefined)
  startNextRef.current = () => {
    const synthesis = synthesisRef.current
    const pending = pendingRef.current
    if (!synthesis || !pending || utteranceActiveRef.current) return
    const voice = chooseLocalSpeechVoice(voicesRef.current, pending.text)
    if (!voice) return
    cancelTimers()
    const token = tokenRef.current
    const chunk = pending.chunks[indexRef.current]
    if (chunk === undefined) {
      pendingRef.current = null
      ownsPlaybackRef.current = false
      setActiveId(null)
      setStatus('idle')
      return
    }
    let utterance: SpeechSynthesisUtterance
    try {
      utterance = new SpeechSynthesisUtterance(chunk)
    } catch {
      pendingRef.current = null
      ownsPlaybackRef.current = false
      setActiveId(null)
      setStatus('idle')
      setError('浏览器无法启动语音朗读，请重试。')
      return
    }
    utteranceRef.current = utterance
    utterance.voice = voice
    utterance.lang = voice.lang
    utteranceActiveRef.current = true
    ownsPlaybackRef.current = true
    utterance.onstart = () => {
      if (token === tokenRef.current) setStatus('playing')
    }
    utterance.onend = () => {
      if (token !== tokenRef.current) return
      utteranceActiveRef.current = false
      utteranceRef.current = null
      indexRef.current += 1
      startNextRef.current()
    }
    utterance.onerror = (event) => {
      if (token !== tokenRef.current) return
      utteranceActiveRef.current = false
      utteranceRef.current = null
      pendingRef.current = null
      ownsPlaybackRef.current = false
      setActiveId(null)
      setStatus('idle')
      if (event.error !== 'canceled' && event.error !== 'interrupted') {
        setError('朗读已停止，请重试或检查浏览器的音频设置。')
      }
    }
    try {
      synthesis.speak(utterance)
    } catch {
      utteranceActiveRef.current = false
      utteranceRef.current = null
      pendingRef.current = null
      ownsPlaybackRef.current = false
      setActiveId(null)
      setStatus('idle')
      setError('浏览器无法启动语音朗读，请重试。')
    }
  }

  const play = useCallback((id: string, text: string) => {
    stop()
    const synthesis = typeof window !== 'undefined' ? window.speechSynthesis : undefined
    if (!synthesis || typeof SpeechSynthesisUtterance === 'undefined') {
      setError(SPEECH_UNAVAILABLE_ERROR)
      return
    }
    const chunks = splitSpeechText(text)
    if (!id || !chunks.length) return
    synthesisRef.current = synthesis
    setError(null)
    setActiveId(id)
    setStatus('starting')
    pendingRef.current = { text, chunks }
    const thisToken = tokenRef.current
    const refresh = () => {
      try { voicesRef.current = synthesis.getVoices() } catch { return }
      if (!pendingRef.current || tokenRef.current !== thisToken) return
      if (chooseLocalSpeechVoice(voicesRef.current, pendingRef.current.text)) {
        if (voicePollRef.current !== null) clearInterval(voicePollRef.current)
        voicePollRef.current = null
        startNextRef.current()
      }
    }
    refresh()
    if (pendingRef.current && !chooseLocalSpeechVoice(voicesRef.current, text)) {
      voicePollRef.current = setInterval(refresh, VOICE_POLL_MS)
      timerRef.current = setTimeout(() => {
        if (tokenRef.current !== thisToken || !pendingRef.current) return
        pendingRef.current = null
        ownsPlaybackRef.current = false
        cancelTimers()
        setActiveId(null)
        setStatus('idle')
        setError(NO_LOCAL_SPEECH_VOICE_ERROR)
      }, VOICE_WAIT_MS)
    }
  }, [cancelTimers, stop])

  const pause = useCallback(() => {
    if (status !== 'playing' && status !== 'starting') return
    synthesisRef.current?.pause()
    setStatus('paused')
  }, [status])

  const resume = useCallback(() => {
    if (status !== 'paused') return
    synthesisRef.current?.resume()
    setStatus('playing')
  }, [status])

  useEffect(() => {
    const synthesis = typeof window !== 'undefined' ? window.speechSynthesis : undefined
    const hasNativeSpeech = Boolean(synthesis && typeof SpeechSynthesisUtterance !== 'undefined')
    setAvailable(hasNativeSpeech)
    setActiveId(null)
    setStatus('idle')
    if (!synthesis || !hasNativeSpeech) {
      synthesisRef.current = null
      voicesRef.current = []
      return
    }
    synthesisRef.current = synthesis
    const refresh = () => {
      try { voicesRef.current = synthesis.getVoices() } catch { return }
      if (pendingRef.current && chooseLocalSpeechVoice(voicesRef.current, pendingRef.current.text)) {
        startNextRef.current()
      }
    }
    refresh()
    synthesis.addEventListener('voiceschanged', refresh)
    return () => {
      synthesis.removeEventListener('voiceschanged', refresh)
      tokenRef.current += 1
      pendingRef.current = null
      utteranceActiveRef.current = false
      utteranceRef.current = null
      cancelTimers()
      if (ownsPlaybackRef.current) { try { synthesis.cancel() } catch { /* browser teardown */ } }
      ownsPlaybackRef.current = false
    }
  }, [scope, cancelTimers])

  return { available, activeId, status, play, pause, resume, stop, error }
}



