import type { DraftStorage } from '../local-drafts'

export type AiComposerDraftScope = { chatId: string | null; projectId: string | null }

/** Local text for an owned chat or a new conversation in one project scope. */
export class AiComposerDraftStore {
  private readonly fallback = new Map<string, string>()
  private readonly prefix: string

  constructor(private readonly storage: DraftStorage | null, userId: string) {
    this.prefix = 'mdocs-ai-composer-' + encodeURIComponent(userId) + ':'
  }

  private key(scope: AiComposerDraftScope): string {
    if (scope.chatId) return this.prefix + 'chat:' + encodeURIComponent(scope.chatId)
    return this.prefix + 'new:' + encodeURIComponent(scope.projectId ?? '')
  }

  read(scope: AiComposerDraftScope): string {
    const key = this.key(scope)
    const local = this.fallback.get(key)
    if (local !== undefined) return local
    try {
      return this.storage?.getItem(key) ?? ''
    } catch {
      return ''
    }
  }

  write(scope: AiComposerDraftScope, text: string): boolean {
    const key = this.key(scope)
    if (this.storage) {
      try {
        if (text) this.storage.setItem(key, text)
        else this.storage.removeItem(key)
        this.fallback.delete(key)
        return true
      } catch {
        // Keep the text usable in this tab when storage is unavailable.
      }
    }
    this.fallback.set(key, text)
    return false
  }

  /** First autosave assigns a durable id to the same conversation. */
  promote(projectId: string | null, chatId: string): void {
    const from = { chatId: null, projectId }
    const to = { chatId, projectId }
    const text = this.read(from)
    if (!text || this.read(to)) return
    if (this.write(to, text)) {
      this.write(from, '')
    } else {
      // A quota failure should not erase the only persisted copy.
      this.fallback.set(this.key(from), '')
    }
  }
}
