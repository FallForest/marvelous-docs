const TOKEN_PREFIX = '⟦MDOC:'
const TOKEN_SUFFIX = '⟧'
const MAX_CITATIONS_PER_SOURCE = 6

/** Strip reserved inline document markers while retaining cleaned-text offsets. */
export function createDocumentCitationStream(
  sourceCount: number,
  onText: (text: string) => void,
): { push(chunk: string): void; finish(): number[][] } {
  const offsets = Array.from({ length: Math.max(0, Math.floor(sourceCount)) }, () => [] as number[])
  let pending = ''
  let outputLength = 0

  const emit = (text: string) => {
    if (!text) return
    outputLength += text.length
    onText(text)
  }

  const scan = (flush: boolean) => {
    const buffer = pending
    pending = ''
    let plainStart = 0
    let cursor = 0
    while (cursor < buffer.length) {
      const start = buffer.indexOf(TOKEN_PREFIX, cursor)
      if (start < 0) {
        if (flush) { emit(buffer.slice(plainStart)); return }
        let keepLength = 0
        const maxLength = Math.min(TOKEN_PREFIX.length - 1, buffer.length - plainStart)
        for (let length = maxLength; length > 0; length -= 1) {
          if (TOKEN_PREFIX.startsWith(buffer.slice(-length))) { keepLength = length; break }
        }
        const keepFrom = buffer.length - keepLength
        emit(buffer.slice(plainStart, keepFrom))
        pending = buffer.slice(keepFrom)
        return
      }
      const end = buffer.indexOf(TOKEN_SUFFIX, start + TOKEN_PREFIX.length)
      if (end < 0) {
        if (flush) { emit(buffer.slice(plainStart)); return }
        // Do not retain a model-produced, unterminated marker indefinitely.
        // A valid reserved marker is short; once it exceeds this bound it is
        // treated as ordinary text and scanning resumes after its first char.
        if (buffer.length - start > 32) {
          cursor = start + 1
          continue
        }
        emit(buffer.slice(plainStart, start))
        pending = buffer.slice(start)
        return
      }
      const body = buffer.slice(start + TOKEN_PREFIX.length, end)
      const marker = /^D([1-9]\d*)$/.exec(body)
      if (!marker) {
        cursor = start + 1
        continue
      }
      emit(buffer.slice(plainStart, start))
      const index = Number(marker[1]) - 1
      if (index >= 0 && index < offsets.length && offsets[index]!.length < MAX_CITATIONS_PER_SOURCE) {
        const sourceOffsets = offsets[index]!
        if (sourceOffsets.at(-1) !== outputLength) sourceOffsets.push(outputLength)
      }
      cursor = end + TOKEN_SUFFIX.length
      plainStart = cursor
    }
    emit(buffer.slice(plainStart))
  }

  return {
    push(chunk) { pending += chunk; scan(false) },
    finish() { scan(true); return offsets },
  }
}
