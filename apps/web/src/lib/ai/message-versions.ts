import type { AiChatVersion, AiMessage } from './types'

export type AiMessageVersionItem = { versionId: string | null; messageIndex: number }
export type AiMessageVersions = { index: number; items: AiMessageVersionItem[] }

type Occurrence = {
  versionId: string | null
  messageIndex: number
}

/**
 * Index message alternatives which belong to the same conversational branch.
 * Prefix identities are interned as each snapshot is scanned, avoiding a full
 * prefix comparison for every message in every saved version.
 */
export function buildAiMessageVersions(
  current: readonly AiMessage[],
  versions: readonly AiChatVersion[],
  viewingVersionId: string | null,
): Map<number, AiMessageVersions> {
  const prefixes = new Map<string, number>()
  let nextPrefix = 1
  const intern = (parent: number, message: AiMessage): number => {
    // IDs identify assistant attempts. User content participates as well so an
    // edited question cannot inherit the children of its previous wording.
    const key = JSON.stringify([parent, message.role, message.id, message.role === 'user' ? message.content : null])
    let token = prefixes.get(key)
    if (token === undefined) { token = nextPrefix++; prefixes.set(key, token) }
    return token
  }
  const groups = new Map<string, Map<string, Occurrence>>()
  const scans: { id: string | null; messages: readonly AiMessage[] }[] = [
    ...versions.map(version => ({ id: version.id, messages: version.messages })),
    { id: null, messages: current },
  ]

  for (const scan of scans) {
    const messages = scan.messages
    const prefixAt: number[] = [0]
    for (const message of messages) prefixAt.push(intern(prefixAt[prefixAt.length - 1]!, message))
    for (let i = 0; i < messages.length; i++) {
      const message = messages[i]!
      const kind = message.role === 'user' ? 'user' : 'assistant'
      const lineage = prefixAt[i]!
      // User edits preserve the user id and vary by content. Assistant retries
      // get new ids, so identical text from separate attempts remains distinct.
      const groupKey = JSON.stringify([lineage, kind, kind === 'user' ? message.id : null])
      const alternative = kind === 'user' ? message.content : message.id
      let alternatives = groups.get(groupKey)
      if (!alternatives) { alternatives = new Map(); groups.set(groupKey, alternatives) }
      const occurrence: Occurrence = {
        versionId: scan.id,
        messageIndex: i,
      }
      // Map.set replaces the representative without changing its first-seen
      // order, so the newest snapshot resumes the last active branch.
      alternatives.set(alternative, occurrence)
    }
  }

  const result = new Map<number, AiMessageVersions>()
  const displayedVersion = viewingVersionId ? versions.find(version => version.id === viewingVersionId) : undefined
  const displayed = displayedVersion?.messages ?? current
  const displayedId = displayedVersion?.id ?? null
  let prefix = 0
  for (let i = 0; i < displayed.length; i++) {
    const message = displayed[i]!
    const kind = message.role === 'user' ? 'user' : 'assistant'
    const groupKey = JSON.stringify([prefix, kind, kind === 'user' ? message.id : null])
    const alternatives = groups.get(groupKey)
    if (alternatives && alternatives.size > 1) {
      const currentAlternative = kind === 'user' ? message.content : message.id
      const alternativeEntries = [...alternatives.entries()]
      const items = alternativeEntries.map(([, item]) => ({ versionId: item.versionId, messageIndex: item.messageIndex }))
      // The branch key above proves this exact transcript position belongs to
      // the group; replace its representative in place to preserve ordering.
      const selectedItem = alternativeEntries.findIndex(([alternative]) => alternative === currentAlternative)
      const selectedRef = { versionId: displayedId, messageIndex: i }
      if (selectedItem >= 0) items[selectedItem] = selectedRef
      else items.push(selectedRef)
      result.set(i, { index: items.findIndex(item => item.versionId === selectedRef.versionId && item.messageIndex === selectedRef.messageIndex), items })
    }
    prefix = intern(prefix, message)
  }
  return result
}
