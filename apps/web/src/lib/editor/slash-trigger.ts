import type { EditorState } from '@tiptap/pm/state'

export type SlashTrigger = { query: string; range: { from: number; to: number } }

const HOSTS = new Set(['paragraph', 'heading', 'listItem', 'taskItem', 'blockquote'])

/**
 * The literal slash query at the live caret. Code and selected ranges never
 * resolve a command. Chinese punctuation counts as a break, so 搜索：/h1 works
 * without first typing a space.
 */
export function activeSlashTrigger(state: EditorState): SlashTrigger | null {
  const { empty, $from } = state.selection
  if (!empty || !HOSTS.has($from.parent.type.name)) return null
  const before = $from.parent.textBetween(0, $from.parentOffset, undefined, '\ufffc')
  const match = /(^|[\s，。！？、；：）」』】》])\/([^\s/]*)$/.exec(before)
  if (!match) return null
  const query = match[2] || ''
  return { query, range: { from: $from.pos - query.length - 1, to: $from.pos } }
}
