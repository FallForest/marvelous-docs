export const MAX_AI_MEMORY_CHARS = 300

export type AiMemoryCommandOutcome = 'saved' | 'already-saved' | 'forgotten' | 'not-found' | 'disabled' | 'limit' | 'scope-unavailable'
export type AiMemoryCommand = { kind: 'remember' | 'forget'; text: string }
export type AiSavedMemory = { id: string; text: string; createdAt: string; kind?: 'automatic'; updatedAt?: string }
export type AiPersonalizationSettings = {
  instructions: string
  memoryEnabled: boolean
  /** Automatic global-memory capture is opt-in; older APIs omit this field. */
  autoMemoryEnabled?: boolean
  /** Older API versions omit this. */
  historyEnabled?: boolean
}
export type AiPersonalizationState = AiPersonalizationSettings & { memories: AiSavedMemory[] }

const MEMORY_COMMAND_PREFIXES: ReadonlyArray<readonly [AiMemoryCommand['kind'], RegExp]> = [
  ['remember', /^(?:请\s*)?记住\s*[:：]\s*(.*)$/u],
  ['forget', /^(?:请\s*)?忘记\s*[:：]\s*(.*)$/u],
  ['remember', /^(?:please\s+)?remember\s*[:：]\s*(.*)$/i],
  ['forget', /^(?:please\s+)?forget\s*[:：]\s*(.*)$/i],
  ['remember', /^(?:请\s*)?记住\s*(我.+)$/u],
  ['forget', /^(?:请\s*)?忘记\s*(我.+)$/u],
  ['remember', /^please\s+remember\s+that\s+(.+)$/i],
]

/** Parse only a whole, direct command line; quoted, fenced, or multiline text is ordinary chat. */
export function parseMemoryCommand(prompt: string): AiMemoryCommand | null {
  const line = prompt.trim()
  if (/[\r\n\u2028\u2029]/u.test(line)) return null
  for (const [kind, pattern] of MEMORY_COMMAND_PREFIXES) {
    const text = pattern.exec(line)?.[1]
    if (text !== undefined) return { kind, text: text.trim() }
  }
  return null
}
