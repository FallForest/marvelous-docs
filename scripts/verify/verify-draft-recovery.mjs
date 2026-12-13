/** Real offline Yjs editing, crash recovery, and copy creation in Chrome. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { servePublicArt } from './public-art.mjs'

const WEB = resolve(import.meta.dirname, '../../apps/web')
const requireWeb = createRequire(join(WEB, 'package.json'))
const { build } = requireWeb('esbuild')
const { setupWSConnection, getYDoc, docs } = requireWeb('y-websocket/bin/utils')
const { yDocToProsemirrorJSON } = requireWeb('y-prosemirror')
const { XmlElement, XmlText } = requireWeb('yjs')
const { WebSocketServer } = createRequire(resolve(WEB, '../server/package.json'))('ws')
const work = await mkdtemp(join(tmpdir(), 'mdocs-drafts-'))
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
let chrome, socket, server, createdBody, restoredBody, collaboration
let online = false
let allowPersistence = false
let persistedBodyOverride = null
let persistenceReads = 0

// Real AppRoot uses two independently named rooms and the same document URLs,
// but API snapshots stay old until this fixture explicitly confirms a save.
const linkedWorkspace = new Map([
  ['workspace-alpha', { id: 'workspace-alpha', title: 'Workspace Alpha', kind: 'document', version: 1, text: 'Alpha cloud original' }],
  ['workspace-beta', { id: 'workspace-beta', title: 'Workspace Beta', kind: 'document', version: 1, text: 'Beta cloud original' }],
])
const confirmWorkspace = new Set()
const reopenWorkspace = new Set()
const bodyWithText = (text) => ({ type: 'doc', content: [{ type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) }] })
const workspaceUser = { id: 'draft-author', email: 'draft@example.test', name: 'Fixture author', role: 'admin' }

function workspaceRoom(id) {
  if (reopenWorkspace.delete(id)) {
    const stale = docs.get(id)
    assert.ok(!stale?.conns.size, 'only reset a disconnected fixture room')
    stale?.destroy()
    docs.delete(id)
  }
  const existing = docs.has(id)
  const doc = getYDoc(id)
  if (!existing) {
    const p = new XmlElement('paragraph')
    const text = new XmlText()
    text.insert(0, linkedWorkspace.get(id).text)
    p.insert(0, [text])
    doc.getXmlFragment('default').insert(0, [p])
  }
  return doc
}

try {
  await build({
    stdin: { resolveDir: WEB, loader: 'tsx', contents: `
      import { useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import DocumentEditor from './src/components/editor/DocumentEditor'
      import DraftRecovery from './src/components/dialogs/DraftRecovery'
      import { AppRoot } from './src/App'
      import { PromptDialog } from './src/components/ui/Dialog'
      import './src/styles/index.css'
      const body = (...nodes) => ({ schemaVersion: 1, doc: { type: 'doc', content: nodes } })
      const para = (text) => text ? { type: 'paragraph', content: [{ type: 'text', text }] } : { type: 'paragraph' }
      const linked = (href) => ({ type: 'paragraph', content: [{ type: 'text', text: '参考资料', marks: [{ type: 'link', attrs: { href } }] }] })
      const doc = { id: 'draft-doc', title: '草稿恢复验证', version: 1, content: body(para()) }
      const user = { id: 'draft-author', email: 'draft@example.test', name: '测试作者', role: 'admin' }
      const noop = () => {}
      window.__submits = 0
      window.__closed = 0
      function Harness() {
        const [status, setStatus] = useState('saved')
        const [recovered, setRecovered] = useState(null)
        const [version, setVersion] = useState(1)
        const [serverBody] = useState(() => {
          if (location.search === '?saved=1') return body(para('已经保存的句子'))
          if (location.search === '?link-draft=1') return body(linked('https://example.test/old'))
          return body(para())
        })
        const handle = useRef(null)
        const current = { ...doc, version, content: serverBody }
        const recovery = (id) => <DraftRecovery doc={{ ...current, id }} token="fixture" userId={user.id} onRestore={async (next) => { await handle.current.restoreBody(next) }} onRecovered={setRecovered} notify={noop}/>
        if (location.search === '?prompt=1') return <><button id="outside">外部按钮</button><PromptDialog title="异步输入验证" label="名称" initialValue="测试" onClose={() => window.__closed++} onSubmit={() => { window.__submits++; return new Promise((resolve, reject) => { window.__finish = (fail) => fail ? reject(new Error('测试请求失败')) : resolve() }) }}/></>
        // Recovery runs against the real editor: the copy is written back as an
        // edit, not as a second document, so the page itself has to show it.
        if (location.search === '?recover=1' || location.search === '?link-draft=1') return <>
          <p id="save-status">{status}</p>
          <DocumentEditor ref={handle} doc={current} token="fixture" user={user} persist={noop} saveStatus={status} onSaveStatus={setStatus} onAwareness={noop} onCollabStatus={noop} onSelection={noop} onExport={noop} onLink={noop} comments={[]} activeCommentId={null} commentDraft={null}/>
          {recovery(current.id)}
          <button id="bump" onClick={() => setVersion((value) => value + 1)}>bump</button>
          <p id="recovered">{recovered?.title}</p>
        </>
        // A document whose only local copy is blank: the dialog must stay shut.
        if (location.search === '?blank=1') return recovery('blank-doc')
        // Its copy says exactly what the cloud already says: nothing to recover.
        if (location.search === '?saved=1') return <><DocumentEditor ref={handle} doc={current} token="fixture" user={user} persist={noop} saveStatus={status} onSaveStatus={setStatus} onAwareness={noop} onCollabStatus={noop} onSelection={noop} onExport={noop} onLink={noop} comments={[]} activeCommentId={null} commentDraft={null}/>{recovery(current.id)}<button id="bump" onClick={() => setVersion((value) => value + 1)}>bump</button></>
        return <><p id="save-status">{status}</p><DocumentEditor doc={doc} token="fixture" user={user} persist={noop} saveStatus={status} onSaveStatus={setStatus} onAwareness={noop} onCollabStatus={noop} onSelection={noop} onExport={noop} onLink={noop} comments={[]} activeCommentId={null} commentDraft={null}/></>
      }
      createRoot(document.getElementById('root')).render(location.pathname === '/workspace-fixture' ? <AppRoot/> : <Harness/>)
    ` },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome110', jsx: 'automatic',
    outfile: join(work, 'app.js'), external: ['/art/*'], logLevel: 'warning',
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  })
  const js = await readFile(join(work, 'app.js'))
  const css = (await readFile(join(work, 'app.css'), 'utf8')).replace(/^@import[^\n]*\n/gm, '')
  server = createServer(async (request, response) => {
    if (servePublicArt(request, response)) return
    if (request.url === '/app.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(js); return }
    if (request.url === '/app.css') { response.setHeader('Content-Type', 'text/css'); response.end(css); return }
    const path = new URL(request.url, 'http://fixture.test').pathname
    const workspaceMatch = /^\/api\/v1\/documents\/(workspace-[a-z]+)(?:\/(comments))?$/.exec(path)
    const sendJson = (payload, status = 200) => {
      response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(payload))
    }
    if (request.headers.authorization === 'Bearer workspace-fixture') {
      if (path === '/api/v1/me') return sendJson({ user: workspaceUser })
      if (path === '/api/v1/documents') return sendJson({ documents: Array.from(linkedWorkspace.values()) })
      if (workspaceMatch && request.method === 'GET') {
        const [, id, subresource] = workspaceMatch
        if (subresource === 'comments') return sendJson({ comments: [] })
        const item = linkedWorkspace.get(id)
        if (!item) return sendJson({ error: 'not found' }, 404)
        const body = confirmWorkspace.has(id) ? yDocToProsemirrorJSON(workspaceRoom(id), 'default') : bodyWithText(item.text)
        return sendJson({ document: { ...item, content: { schemaVersion: 1, doc: body } } })
      }
      if (path.startsWith('/api/v1/documents/')) return sendJson({ documents: [] })
      if (path === '/api/v1/workspace/stats') return sendJson({ stats: null })
      if (path === '/api/v1/templates') return sendJson({ templates: [] })
      if (path === '/api/v1/ai/status') return sendJson({ enabled: false })
      return sendJson({ error: 'fixture endpoint not implemented' }, 404)
    }
    if (request.url === '/api/v1/documents/draft-doc' && request.method === 'PUT') {
      let raw = ''
      for await (const part of request) raw += part
      restoredBody = JSON.parse(raw)
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ document: { id: 'draft-doc', title: '草稿恢复验证', version: 1000, content: restoredBody.content } }))
      return
    }
    if (request.url === '/api/v1/documents' && request.method === 'POST') {
      let raw = ''
      for await (const part of request) raw += part
      createdBody = JSON.parse(raw)
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify({ document: { ...createdBody, id: 'recovered-doc', version: 1 } }))
      return
    }
    if (request.url?.startsWith('/api/')) {
      persistenceReads++
      response.setHeader('Content-Type', 'application/json')
      const body = persistedBodyOverride ?? (allowPersistence ? yDocToProsemirrorJSON(getYDoc('draft-doc'), 'default') : { type: 'doc', content: [{ type: 'paragraph' }] })
      response.end(JSON.stringify({ document: { version: 999, content: { schemaVersion: 1, doc: body } } }))
      return
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
  })
  collaboration = new WebSocketServer({ noServer: true })
  // Start offline, then accept real y-websocket sync without acknowledging a save.
  server.on('upgrade', (request, peer, head) => {
    if (!online) { peer.destroy(); return }
    const id = new URL(request.url, 'http://fixture.test').pathname.slice('/collab/'.length)
    const docName = linkedWorkspace.has(id) ? id : 'draft-doc'
    if (linkedWorkspace.has(id)) workspaceRoom(id)
    collaboration.handleUpgrade(request, peer, head, (connection) => setupWSConnection(connection, request, { docName }))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const url = 'http://127.0.0.1:' + server.address().port
  chrome = spawn(chromePath, ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + join(work, 'profile'), '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' })
  let port
  for (let i = 0; i < 60; i++) {
    try { port = (await readFile(join(work, 'profile/DevToolsActivePort'), 'utf8')).split('\n')[0]; break } catch { await sleep(250) }
  }
  assert.ok(port, 'Chrome must expose DevTools')
  const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()
  socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((done, reject) => { socket.onopen = done; socket.onerror = reject })
  let sequence = 0
  const pending = new Map()
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data)
    if (message.method === 'Page.javascriptDialogOpening' && message.params.type === 'beforeunload') {
      // This fixture intentionally reloads a dirty document; stand in for the
      // writer choosing to continue in Chrome's before-unload confirmation.
      void send('Page.handleJavaScriptDialog', { accept: true }, message.sessionId)
      return
    }
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(entry.method + ': ' + JSON.stringify(message.error)))
    else entry.done(message.result)
  }
  const send = (method, params = {}, sessionId) => new Promise((done, reject) => {
    const id = ++sequence
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')) }, 10000)
    pending.set(id, { done, reject, timer, method })
    socket.send(JSON.stringify({ id, method, params, sessionId }))
  })
  const { targetId } = await send('Target.createTarget', { url })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'Browser exception')
    return result.result.value
  }
  /*
   * Reload through the page rather than `Page.navigate`: the app owns
   * `location`, and a target that re-created its own context mid-navigation
   * made the protocol call fail on this Chrome build before the assertion it was
   * setting up. Setting `href` and waiting for the DOM is the same reload with
   * one less moving part.
   */
  const open = async (target) => {
    await evaluate('location.href = ' + JSON.stringify(target))
    await sleep(400)
  }
  await send('Page.enable', {}, sessionId)
  for (let i = 0; i < 60 && !await evaluate('Boolean(document.querySelector(".tiptap-content"))'); i++) await sleep(100)
  await sleep(500)
  await evaluate('document.querySelector(".tiptap-content").focus()')
  await send('Input.insertText', { text: '断网时写下的内容' }, sessionId)
  await sleep(1500)
  const before = await evaluate('({status: document.getElementById("save-status").textContent, draft: JSON.parse(localStorage.getItem("mdocs-draft-draft-doc"))})')
  assert.equal(before.status, 'saving', 'offline edits must never claim saved')
  assert.ok(JSON.stringify(before.draft.body).includes('断网时写下的内容'), 'offline edit must be stored before a request fails')
  await evaluate('window.dispatchEvent(new Event("mdoc-force-save"))')
  await sleep(250)
  assert.equal(await evaluate('document.getElementById("save-status").textContent'), 'saving', 'force-save cannot confirm somebody else\'s version while offline')
  await open(url + '/?recover=1')
  for (let i = 0; i < 60 && !await evaluate('Boolean(document.querySelector("[role=dialog]"))'); i++) await sleep(100)
  assert.ok(await evaluate('document.body.textContent.includes("发现未保存的本地草稿")'), 'reload must offer recovery')
  assert.ok(await evaluate('document.querySelector(".draft-preview").textContent.includes("断网时写下的内容")'), 'the dialog quotes the copy before writing it')
  // One decision, one primary action.
  assert.equal(await evaluate('document.querySelectorAll(".modal-actions button").length'), 2, 'the footer holds exactly cancel and restore')
  assert.equal(await evaluate('document.querySelector(".modal-actions .primary-btn").textContent'), '写回这篇文档')
  await evaluate('document.querySelector(".modal-actions .primary-btn").click()')
  /*
   * The text has to appear in the page, not only in a request. Writing to the
   * API behind the editor's back is what made the old recovery look like a
   * no-op: the document changed on the server while the editor kept showing the
   * old body, and nothing on screen confirmed the copy had gone anywhere.
   */
  for (let i = 0; i < 60 && !await evaluate('document.querySelector(".tiptap-content").textContent.includes("断网时写下的内容")'); i++) await sleep(100)
  assert.ok(await evaluate('document.querySelector(".tiptap-content").textContent.includes("断网时写下的内容")'), 'recovery must show the text in the open editor')
  assert.equal(await evaluate('Boolean(document.querySelector("[role=dialog]"))'), false, 'the dialog closes once the copy is back')
  await sleep(400)
  /*
   * The copy is still on disk while the save is unconfirmed, and the prompt does
   * not come back for it in the same session: it is the text that is now in the
   * editor, so asking again would be asking about an edit just accepted.
   */
  assert.ok(await evaluate('localStorage.getItem("mdocs-draft-draft-doc")'), 'an unconfirmed write keeps its safety copy')
  await evaluate('document.getElementById("bump").click()')
  await sleep(600)
  assert.equal(await evaluate('Boolean(document.querySelector("[role=dialog]"))'), false, 'the same copy is not offered twice')
  /*
   * A copy whose words the cloud already holds is not lost work, so it must not
   * be offered. This is the rule that stops the prompt from firing on ordinary
   * writing: the save had landed, only the acknowledgement had not.
   */
  await evaluate('localStorage.setItem("mdocs-draft-draft-doc", JSON.stringify({ format: 1, documentId: "draft-doc", userId: "draft-author", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "已经保存的句子" }] }] }, savedAt: new Date().toISOString() }))')
  await open(url + '/?saved=1')
  await sleep(1500)
  assert.equal(await evaluate('Boolean(document.querySelector("[role=dialog]"))'), false, 'a copy already stored is not offered')
  assert.equal(await evaluate('localStorage.getItem("mdocs-draft-draft-doc")'), null, 'an already-saved copy is discarded')
  // The escape hatch still exists: saving the copy beside the document.
  await evaluate('localStorage.setItem("mdocs-draft-draft-doc", JSON.stringify({ format: 1, documentId: "draft-doc", userId: "draft-author", body: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "另存分支的正文" }] }] }, savedAt: new Date().toISOString() }))')
  await open(url + '/?recover=1')
  for (let i = 0; i < 60 && !await evaluate('Boolean(document.querySelector("[role=dialog]"))'); i++) await sleep(100)
  await evaluate('Array.from(document.querySelectorAll("button")).find(button => button.textContent === "另存为新文档").click()')
  for (let i = 0; i < 60 && !createdBody; i++) await sleep(100)
  assert.ok(createdBody, 'the explicit copy route still creates a second document')
  assert.ok(JSON.stringify(createdBody.content.doc).includes('另存分支的正文'))
  assert.equal(createdBody.kind, 'document')
  assert.ok(createdBody.title.endsWith('（恢复的草稿）'))
  await sleep(200)
  assert.equal(await evaluate('localStorage.getItem("mdocs-draft-draft-doc")'), null, 'the copy route also clears the safety copy')
  // A link can change destination without changing a single visible word.
  await evaluate(`localStorage.setItem('mdocs-draft-draft-doc', JSON.stringify({
    format: 1, documentId: 'draft-doc', userId: 'draft-author',
    body: { type: 'doc', content: [{ type: 'paragraph', content: [
      { type: 'text', text: '参考资料', marks: [{ type: 'link', attrs: { href: 'https://example.test/new' } }] }
    ] }] },
  }))`)
  await open(url + '/?link-draft=1')
  await sleep(600)
  assert.ok(await evaluate('document.querySelector(".draft-preview")?.textContent.includes("参考资料")'), 'a destination-only change must be recoverable')
  assert.ok(await evaluate('localStorage.getItem("mdocs-draft-draft-doc")'), 'opening the cloud version must not discard the unsaved link')
  await evaluate('document.querySelector(".modal-actions .primary-btn").click()')
  await sleep(600)
  assert.equal(await evaluate('document.querySelector(".tiptap-content a")?.getAttribute("href")'), 'https://example.test/new', 'recover writes back the updated destination')
  assert.ok(await evaluate('localStorage.getItem("mdocs-draft-draft-doc")'), 'unconfirmed recovery retains the local copy')
  online = true
  await open(url + '/?online=1')
  for (let i = 0; i < 60 && !await evaluate('Boolean(document.querySelector(".tiptap-content"))'); i++) await sleep(100)
  await sleep(500)
  await evaluate('document.querySelector(".tiptap-content").focus()')
  await send('Input.insertText', { text: '只有我的内容落盘才算保存' }, sessionId)
  const reads = persistenceReads
  for (let i = 0; i < 60 && persistenceReads === reads; i++) await sleep(100)
  assert.ok(persistenceReads > reads, 'connected editing must request persistence confirmation')
  assert.equal(await evaluate('document.getElementById("save-status").textContent'), 'saving', 'another writer\'s newer version cannot acknowledge our body')
  assert.ok(await evaluate('localStorage.getItem("mdocs-draft-draft-doc")'), 'unconfirmed local content stays recoverable')
  allowPersistence = true
  for (let i = 0; i < 60 && await evaluate('document.getElementById("save-status").textContent') !== 'saved'; i++) await sleep(100)
  assert.equal(await evaluate('document.getElementById("save-status").textContent'), 'saved')
  assert.equal(await evaluate('localStorage.getItem("mdocs-draft-draft-doc")'), null, 'exact persisted content clears the safety copy')
  // Server acknowledges a previous version with the same visible words but
  // not the indentation the writer just applied through the editor.
  persistedBodyOverride = yDocToProsemirrorJSON(getYDoc('draft-doc'), 'default')
  await evaluate('document.querySelector(".editor-toolbar [aria-label=增加缩进]").click()')
  await sleep(200)
  assert.equal(await evaluate('document.querySelector(".tiptap-content p")?.getAttribute("data-indent")'), '1')
  const beforeIndentRead = persistenceReads
  for (let i = 0; i < 60 && persistenceReads === beforeIndentRead; i++) await sleep(100)
  assert.ok(persistenceReads > beforeIndentRead, 'the formatting change initiated a save')
  await sleep(200)
  assert.equal(await evaluate('document.getElementById("save-status").textContent'), 'saving', 'stale formatting may not acknowledge the current draft')
  assert.ok(await evaluate('localStorage.getItem("mdocs-draft-draft-doc")'), 'the formatting-only safety copy is still available')
  persistedBodyOverride = null
  for (let i = 0; i < 60 && await evaluate('document.getElementById("save-status").textContent') !== 'saved'; i++) await sleep(100)
  assert.equal(await evaluate('document.getElementById("save-status").textContent'), 'saved')
  assert.equal(await evaluate('localStorage.getItem("mdocs-draft-draft-doc")'), null, 'acknowledged formatting releases the safety copy')

  // A blank editor mount must never become an offer to restore nothing.
  await evaluate('localStorage.setItem("mdocs-draft-blank-doc", JSON.stringify({ format: 1, documentId: "blank-doc", userId: "draft-author", body: { type: "doc", content: [{ type: "paragraph" }] }, savedAt: new Date().toISOString() }))')
  await open(url + '/?blank=1')
  await sleep(1200)
  assert.equal(await evaluate('document.body.textContent.includes("发现未保存的本地草稿")'), false, 'an empty copy is not unsaved work')
  assert.equal(await evaluate('localStorage.getItem("mdocs-draft-blank-doc")'), null, 'an empty copy is discarded rather than offered')
  await open(url + '/?prompt=1')
  for (let i = 0; i < 60 && !await evaluate('Boolean(document.querySelector("[role=dialog] input"))'); i++) await sleep(100)
  await sleep(100)
  await evaluate('document.querySelector(".primary-btn").focus()')
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 }, sessionId)
  assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), '关闭对话框', 'prompt Tab wraps inside its modal')
  await evaluate('document.querySelector("input").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", bubbles:true})); document.querySelector(".primary-btn").click()')
  assert.equal(await evaluate('window.__submits'), 1, 'Enter plus click cannot submit twice')
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, sessionId)
  assert.equal(await evaluate('window.__closed'), 0, 'pending operations cannot be dismissed mid-request')
  await evaluate('window.__finish(true)')
  await sleep(100)
  assert.ok(await evaluate('document.querySelector("[role=alert]").textContent.includes("测试请求失败")'), 'rejection stays visible and allows retry')
  await evaluate('document.querySelector(".primary-btn").click()')
  assert.equal(await evaluate('window.__submits'), 2)
  await evaluate('window.__finish(false)')
  await evaluate('localStorage.setItem("mdocs-token", "workspace-fixture")')
  const until = async (expression, reason) => {
    for (let i = 0; i < 60; i++) {
      try { if (await evaluate(expression)) return } catch { /* navigation replaces the JS context */ }
      await sleep(100)
    }
    assert.fail(reason)
  }
  const bodyHas = (text) => 'document.querySelector(".tiptap-content")?.textContent.includes(' + JSON.stringify(text) + ')'
  const inDoc = (name) => 'document.querySelector(".document-heading textarea")?.value === ' + JSON.stringify(name)
  const draftCopy = (id) => 'JSON.parse(localStorage.getItem("mdocs-draft-' + id + '"))'
  const choose = async (name) => {
    assert.ok(await evaluate(`(() => {
      const row = Array.from(document.querySelectorAll('.tree-doc')).find(node => node.textContent.trim() === ${JSON.stringify(name)})
      row?.click()
      return Boolean(row)
    })()`), 'document has a real sidebar entry: ' + name)
    await until(inDoc(name), 'editor shows ' + name)
  }
  await open(url + '/workspace-fixture?doc=workspace-alpha')
  await until(bodyHas('Alpha cloud original'), 'real app opens A via its URL')
  await until('document.querySelector(".footer-collab")?.textContent.includes("协作中") || document.querySelectorAll(".tiptap-content p").length === 1', 'editor is ready')
  await sleep(350)
  await evaluate('document.querySelector(".tiptap-content").focus()')
  for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 }, sessionId)
  for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 }, sessionId)
  await until('document.querySelector(".tiptap-content")?.textContent === ""', 'A was cleared using the writing surface')
  await until(draftCopy('workspace-alpha') + '?.body.content?.length > 0', 'A receives an empty safety copy after sync')
  assert.equal(await evaluate(draftCopy('workspace-alpha') + '.body.content[0].type'), 'paragraph')
  assert.equal(await evaluate(draftCopy('workspace-alpha') + '.intentionalBlank'), true, 'the post-sync local deletion is explicitly marked')
  await choose('Workspace Beta')
  await until(bodyHas('Beta cloud original'), 'switching leaves B: own body untouched')
  assert.equal(await evaluate(draftCopy('workspace-beta')), null, 'A: deletion never creates a B draft')
  assert.ok(await evaluate(draftCopy('workspace-alpha')), 'leaving A retains its safety copy')
  await evaluate('document.querySelector(".tiptap-content").editor.commands.focus("end")')
  await sleep(100)
  await send('Input.insertText', { text: ' + local B edit' }, sessionId)
  await until(draftCopy('workspace-beta') + '?.body.content[0].content[0].text.includes("local B edit")', 'B receives its own local edit')
  // Reload the real App at its address for B, but simulate losing the
  // outstanding transient room state before either document is re-opened.
  reopenWorkspace.add('workspace-beta')
  await send('Page.reload', {}, sessionId)
  await until(inDoc('Workspace Beta') + ' && document.querySelector(".draft-preview")?.textContent.includes("local B edit")', 'reload reopens B and only offers B: copy')
  assert.ok(await evaluate(draftCopy('workspace-alpha')), 'loading B never acknowledges A')
  await evaluate('document.querySelector(".modal-actions .secondary-btn").click()')
  await until('!document.querySelector(".draft-preview")', 'B recovery can be deferred')
  reopenWorkspace.add('workspace-alpha')
  await choose('Workspace Alpha')
  await until(inDoc('Workspace Alpha'), 'returning to A opens its editor')
  await until(bodyHas('Alpha cloud original'), 'transient A edits were lost from the room, not persisted by the server')
  assert.ok(await evaluate(draftCopy('workspace-alpha') + '?.intentionalBlank'), 'returning to A does not erase the deliberate empty draft')
  await until('document.querySelector(".draft-preview")?.textContent.includes("上次编辑清空了正文")', 'returning to A offers its intentional deletion')
  assert.ok(await evaluate(draftCopy('workspace-alpha')), 'A: safety copy survives its cloud body loading')
  assert.ok(await evaluate(draftCopy('workspace-beta') + '?.body.content[0].content[0].text.includes("local B edit")'), 'opening A leaves B: deferred draft intact')
  confirmWorkspace.add('workspace-alpha')
  await evaluate('document.querySelector(".modal-actions .primary-btn").click()')
  await until('!document.querySelector(".draft-preview") && document.querySelector(".tiptap-content")?.textContent === ""', 'recovery reapplies the deliberate deletion to A')
  await until('localStorage.getItem("mdocs-draft-workspace-alpha") === null', 'only A is cleared once its deletion has been confirmed')
  assert.ok(await evaluate(draftCopy('workspace-beta')), 'A: acknowledgement never clears B: draft')
  console.log('offline drafts, local recovery, edit acknowledgements, and real workspace A/B navigation and reload verified in Chrome')
} finally {
  socket?.close()
  for (const client of collaboration?.clients ?? []) client.terminate()
  collaboration?.close()
  for (const doc of docs.values()) doc.destroy()
  docs.clear()
  if (chrome) {
    const stopped = new Promise((done) => chrome.once('exit', done))
    chrome.kill()
    await Promise.race([stopped, sleep(3000)])
  }
  server?.closeAllConnections()
  if (server) await new Promise((done) => server.close(done))
  // Only this verifier's unique, resolved temporary directory may be removed.
  assert.equal(dirname(resolve(work)), resolve(tmpdir()))
  assert.ok(basename(work).startsWith('mdocs-drafts-'))
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}