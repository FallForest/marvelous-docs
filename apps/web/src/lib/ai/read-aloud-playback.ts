export const MAX_SPEECH_CHUNK_CODE_POINTS = 240

export type LocalSpeechVoice = Pick<SpeechSynthesisVoice, 'lang' | 'localService'>

/** Keep sentence punctuation with its sentence and never split a surrogate pair. */
export function splitSpeechText(text: string, maxCodePoints = MAX_SPEECH_CHUNK_CODE_POINTS): string[] {
  const points = Array.from(text.trim())
  if (!points.length || !Number.isFinite(maxCodePoints) || maxCodePoints < 1) return []
  const limit = Math.floor(maxCodePoints)
  const chunks: string[] = []
  let start = 0
  while (start < points.length) {
    let end = Math.min(start + limit, points.length)
    if (end < points.length) {
      // Prefer the last sentence or word boundary in the latter half of the
      // window. CJK punctuation and common western sentence marks are included.
      let boundary = -1
      const floor = start + Math.floor((end - start) * 0.45)
      for (let index = start; index < end; index += 1) {
        if (/[.!?。！？；;，,\s]/u.test(points[index] ?? '')) boundary = index + 1
      }
      if (boundary >= floor) end = boundary
    }
    const chunk = points.slice(start, end).join('')
    if (chunk) chunks.push(chunk)
    start = end
  }
  return chunks
}

/** Select a device voice only. A language match is a preference, never a fallback to a remote voice. */
export function chooseLocalSpeechVoice<T extends LocalSpeechVoice>(voices: readonly T[], text: string): T | null {
  const local = voices.filter((voice) => voice.localService)
  if (!local.length) return null
  const language = /[\u3040-\u30ff]/u.test(text) ? 'ja' : /[\uac00-\ud7af]/u.test(text) ? 'ko' : /[\u3400-\u9fff]/u.test(text) ? 'zh' : 'en'
  return local.find((voice) => voice.lang.toLowerCase().split(/[-_]/u)[0] === language)
    ?? local[0]
    ?? null
}

export const NO_LOCAL_SPEECH_VOICE_ERROR = '当前浏览器没有可用的本机语音。请安装本地系统语音后再试。'
export const SPEECH_UNAVAILABLE_ERROR = '当前浏览器不支持语音朗读。'



