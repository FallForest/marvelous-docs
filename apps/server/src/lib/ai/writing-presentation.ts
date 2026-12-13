/** Marker is intentionally exact so ordinary prose can never be mistaken for a draft. */
export const AI_WRITING_MARKER = '⟦MDOC:WRITING⟧\n'

/** Keep default chat answers unchanged unless the user asks for a standalone written artifact. */
export function requestsStandaloneWriting(value: string): boolean {
  const text = value.trim()
  if (!text || /[?？]/.test(text)) return false
  if (/(?:怎么|如何|怎样|教程|步骤|方法|解释|介绍|代码|脚本|表格|表格形式|how to|explain|tutorial|code|table)/i.test(text)) return false
  return /^(?:(?:请|麻烦)?\s*(?:帮我|替我|给我)?\s*)?(?:写|撰写|起草|拟一份|拟写|草拟|write|draft|compose)\s*(?:一篇|一封|一个|一份|份|篇|封)?\s*(?:邮件|email|announcement|公告|通知|essay|文章|report|报告|文案|memo|备忘录|proposal|提案|letter|信件|邀请函|感谢信)/i.test(text)
}

/** Strip one exact, well-formed leading marker while streaming, without buffering the answer. */
export function createAiWritingStream(onText: (chunk: string) => void): { push(chunk: string): void; finish(): boolean } {
  const markerBody = '⟦MDOC:WRITING⟧'
  let pending = ''
  let decided = false
  let found = false
  const emit = (text: string) => { if (text) onText(text) }
  const inspect = (flush: boolean) => {
    if (decided || !pending) return
    const allowed = markerBody + '\n'
    const crlf = markerBody + '\r\n'
    if (allowed.startsWith(pending) || crlf.startsWith(pending)) {
      if (!flush) return
    }
    if (pending.startsWith(allowed)) {
      pending = pending.slice(allowed.length); found = true; decided = true; emit(pending); pending = ''; return
    }
    if (pending.startsWith(crlf)) {
      pending = pending.slice(crlf.length); found = true; decided = true; emit(pending); pending = ''; return
    }
    decided = true
    emit(pending)
    pending = ''
  }
  return {
    push(chunk) {
      if (decided) { emit(chunk); return }
      pending += chunk
      inspect(false)
    },
    finish() { inspect(true); return found },
  }
}

export const AI_WRITING_PROMPT = `MDOC_WRITING_REQUEST_V1\nWhen the user's request asks you to create a standalone written artifact (such as an email, announcement, essay, report, or a draft to revise), begin your response with the exact marker ⟦MDOC:WRITING⟧ on its own line, then provide only the manuscript. Do not add an introduction or explanation. For questions about how to write, explanations, code, or tables, answer normally and do not use the marker.`
