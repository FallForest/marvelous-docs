import assert from 'node:assert/strict'
import test from 'node:test'
import { AiComposerDraftStore, type AiComposerDraftScope } from '../src/lib/ai/composer-draft'

/**
 * A `DraftStorage` backed by a Map.
 *
 * The store only ever asks for these three methods, so the browser is never
 * involved: no localStorage, no network, no credentials, no configuration.
 * `state.refuse` turns every write into the failure a full quota or private-mode
 * storage reports, so the fallback path can be driven on purpose.
 */
function disk() {
  const rows = new Map<string, string>()
  const state = { refuse: false }
  return {
    rows,
    state,
    getItem(key: string): string | null {
      return rows.get(key) ?? null
    },
    setItem(key: string, value: string): void {
      if (state.refuse) throw new Error('QuotaExceededError')
      rows.set(key, value)
    },
    removeItem(key: string): void {
      if (state.refuse) throw new Error('QuotaExceededError')
      rows.delete(key)
    },
  }
}

const chat = (id: string, projectId: string | null = null): AiComposerDraftScope => ({ chatId: id, projectId })
const blank = (projectId: string | null): AiComposerDraftScope => ({ chatId: null, projectId })

test('a draft is kept apart by chat, by blank project scope and by account', () => {
  const storage = disk()
  const alice = new AiComposerDraftStore(storage, 'alice')

  alice.write(chat('chat-a', 'p1'), '聊天 A')
  alice.write(chat('chat-b', 'p1'), '聊天 B')
  alice.write(blank('p1'), '项目里的新对话')
  alice.write(blank(null), '不属于任何项目')
  assert.equal(alice.read(chat('chat-a', 'p1')), '聊天 A')
  assert.equal(alice.read(chat('chat-b', 'p1')), '聊天 B')
  assert.equal(alice.read(blank('p1')), '项目里的新对话')
  assert.equal(alice.read(blank(null)), '不属于任何项目')

  // A project id that happens to match a chat id is still another scope.
  alice.write(blank('chat-a'), '同名项目')
  assert.equal(alice.read(chat('chat-a', 'p1')), '聊天 A')
  assert.equal(alice.read(blank('chat-a')), '同名项目')

  // Two accounts share one storage but never one draft.
  const bob = new AiComposerDraftStore(storage, 'bob')
  assert.equal(bob.read(chat('chat-a', 'p1')), '')
  bob.write(chat('chat-a', 'p1'), 'bob 的草稿')
  assert.equal(alice.read(chat('chat-a', 'p1')), '聊天 A')
  assert.equal(bob.read(chat('chat-a', 'p1')), 'bob 的草稿')

  // Account ids are escaped, so a separator inside one cannot reach another.
  const colon = new AiComposerDraftStore(storage, 'alice:chat-a')
  assert.equal(colon.read(chat('chat-a', 'p1')), '')
  colon.write(chat('chat-a', 'p1'), '带冒号的账号')
  assert.equal(alice.read(chat('chat-a', 'p1')), '聊天 A')
})

test('a stored draft survives a reload and clearing removes exactly that scope', () => {
  const storage = disk()
  const kept = chat('chat-a')
  const cleared = chat('chat-b')
  const before = new AiComposerDraftStore(storage, 'alice')
  assert.equal(before.write(cleared, '写完就发出去了'), true)
  assert.equal(before.write(kept, '第一行'), true)

  // A reload starts with an empty in-tab fallback: the text is read back.
  const after = new AiComposerDraftStore(storage, 'alice')
  assert.equal(after.read(kept), '第一行')

  // Clearing is exact: the entry is removed, not stored as an empty string.
  assert.equal(after.write(cleared, ''), true)
  assert.equal(after.read(cleared), '')
  assert.deepEqual([...storage.rows.values()], ['第一行'])
  assert.equal(storage.rows.size, 1)
  const reloaded = new AiComposerDraftStore(storage, 'alice')
  assert.equal(reloaded.read(cleared), '')
  assert.equal(reloaded.read(kept), '第一行')
})

test('the first durable chat id takes over the matching blank scope and empties it', () => {
  const storage = disk()
  const store = new AiComposerDraftStore(storage, 'alice')
  store.write(blank('p1'), '项目草稿')
  store.write(blank('p2'), '别的项目')
  store.write(chat('chat-old', 'p1'), '旧的聊天')

  store.promote('p1', 'chat-new')

  assert.equal(store.read(chat('chat-new', 'p1')), '项目草稿')
  assert.equal(store.read(blank('p1')), '')
  // Only the matching scope moved: neither the other project nor the chat that
  // already had an id was touched.
  assert.equal(store.read(blank('p2')), '别的项目')
  assert.equal(store.read(chat('chat-old', 'p1')), '旧的聊天')
  assert.equal(storage.rows.size, 3)
  // The id is durable, so a reload still finds the text under it.
  const reloaded = new AiComposerDraftStore(storage, 'alice')
  assert.equal(reloaded.read(chat('chat-new', 'p1')), '项目草稿')
  assert.equal(reloaded.read(blank('p1')), '')

  // A conversation outside every project promotes from its own blank scope.
  store.write(blank(null), '无项目草稿')
  store.promote(null, 'chat-null')
  assert.equal(store.read(chat('chat-null', null)), '无项目草稿')
  assert.equal(store.read(blank(null)), '')
})

test('promotion never overwrites the draft a chat already has, and an empty scope hands nothing over', () => {
  const store = new AiComposerDraftStore(disk(), 'alice')
  store.write(blank('p1'), '发出去之前的草稿')
  store.write(chat('chat-1', 'p1'), '聊天里已有的草稿')
  store.promote('p1', 'chat-1')
  assert.equal(store.read(chat('chat-1', 'p1')), '聊天里已有的草稿')
  assert.equal(store.read(blank('p1')), '发出去之前的草稿')

  // Nothing typed in the blank scope: there is nothing to hand over.
  const untouched = new AiComposerDraftStore(disk(), 'alice')
  untouched.promote('p1', 'chat-empty')
  assert.equal(untouched.read(chat('chat-empty', 'p1')), '')
  assert.equal(untouched.read(blank('p1')), '')

  // A scope the user already cleared stays cleared.
  store.write(blank('p2'), '后来清掉的草稿')
  store.write(blank('p2'), '')
  store.promote('p2', 'chat-2')
  assert.equal(store.read(chat('chat-2', 'p2')), '')
  assert.equal(store.read(blank('p2')), '')
})

test('a full storage keeps the previous persisted copy when promotion cannot be written', () => {
  const storage = disk()
  const store = new AiComposerDraftStore(storage, 'alice')
  const from = blank('p1')
  const to = chat('chat-1', 'p1')
  assert.equal(store.write(from, '已经存下的草稿'), true)

  storage.state.refuse = true
  store.promote('p1', 'chat-1')

  // The hand-over failed, so the copy that was on disk must still be there,
  // under its own key, and nothing was written for the new id.
  assert.equal(storage.rows.size, 1)
  assert.deepEqual([...storage.rows.values()], ['已经存下的草稿'])
  assert.equal(new AiComposerDraftStore(storage, 'alice').read(from), '已经存下的草稿')
  // The text also stays usable in this tab, under the id that was just created.
  assert.equal(store.read(to), '已经存下的草稿')

  // Any refused write degrades to the in-tab copy and reports the failure.
  assert.equal(store.write(to, '继续改'), false)
  assert.equal(store.read(to), '继续改')
  assert.deepEqual([...storage.rows.values()], ['已经存下的草稿'])
})

test('an unavailable storage keeps the draft in this tab instead of throwing', () => {
  const unreadable = {
    getItem: (): string | null => { throw new Error('SecurityError') },
    setItem: (): void => { throw new Error('SecurityError') },
    removeItem: (): void => { throw new Error('SecurityError') },
  }
  const scope = chat('chat-1')
  const blocked = new AiComposerDraftStore(unreadable, 'alice')
  assert.equal(blocked.read(scope), '')
  assert.equal(blocked.write(scope, '私有模式'), false)
  assert.equal(blocked.read(scope), '私有模式')
  assert.equal(blocked.write(scope, ''), false)
  assert.equal(blocked.read(scope), '')

  const memory = new AiComposerDraftStore(null, 'alice')
  assert.equal(memory.read(scope), '')
  assert.equal(memory.write(scope, '只在内存里'), false)
  assert.equal(memory.read(scope), '只在内存里')
  assert.equal(memory.read(chat('chat-2')), '')
})
