export const MAX_AI_MEMORY_CHARS = 300
export const MAX_AI_PROJECT_MEMORIES = 30

export type AiMemoryCommandOutcome = 'saved' | 'already-saved' | 'forgotten' | 'not-found' | 'disabled' | 'limit' | 'scope-unavailable'
export type AiMemoryCommand = { kind: 'remember' | 'forget'; text: string }
export type AiSavedMemory = {
  id: string
  text: string
  createdAt: string
  pinned?: boolean
  kind?: 'automatic'
  slot?: string
  updatedAt?: string
}
export type AiPersonalizationSettings = {
  instructions: string
  memoryEnabled: boolean
  /** Automatic global-memory capture is opt-in; older APIs omit this field. */
  autoMemoryEnabled?: boolean
  /** Older API versions omit this. */
  historyEnabled?: boolean
}
export type AiPersonalizationState = AiPersonalizationSettings & { memories: AiSavedMemory[] }

export type AiProjectSavedMemory = {
  id: string
  text: string
  pinned: boolean
  source?: 'manual' | 'automatic'
  createdAt: string
  updatedAt: string
}

export type AiProjectMemorySummaryNote = {
  name: string
  text: string
}

export type AiProjectMemorySummary = {
  updatedAt: string
  notes: AiProjectMemorySummaryNote[]
}

export type AiProjectMemoriesState = {
  memoryMode: 'off' | 'project-only' | 'default'
  writable: boolean
  memories: AiProjectSavedMemory[]
  summary: AiProjectMemorySummary | null
}

export type AiMemoryUpdateItem = { op?: 'added' | 'updated' | 'deleted'; slot?: string; text: string }
export type AiMemoryUpdateNotice = {
  count: number
  scope?: 'account' | 'project'
  projectId?: string
  items: AiMemoryUpdateItem[]
}

export const AI_AUTOMATIC_MEMORY_SLOT_LABELS: Record<string, string> = {
  language: '语言偏好',
  format: '格式偏好',
  detail: '详略程度',
  tone: '语气风格',
  units: '计量单位',
  'code-language': '编程语言',
  'document-style': '文档风格',
  profile: '个人背景',
  'tech-stack': '技术栈',
  workflow: '工作习惯',
  goal: '当前目标',
  preference: '偏好',
  fact: '长期事实',
  'project-decision': '项目决策',
  architecture: '技术架构',
  constraint: '项目约束',
  schedule: '排期计划',
  terminology: '术语约定',
}

export function formatMemorySlotLabel(slot?: string): string {
  if (!slot) return '自动记忆'
  const category = slot.split(':')[0] ?? ''
  const label = AI_AUTOMATIC_MEMORY_SLOT_LABELS[category]
  return label ? `自动 · ${label}` : '自动记忆'
}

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
