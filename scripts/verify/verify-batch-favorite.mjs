/** Real sidebar bulk favorites and retry with disposable synthetic documents. */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { servePublicArt } from './public-art.mjs'

const WEB = resolve(import.meta.dirname, '../../apps/web')
const { build } = createRequire(join(WEB, 'package.json'))('esbuild')
const work = await mkdtemp(join(tmpdir(), 'mdocs-batch-favorite-'))
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
const docs = ['Alpha', 'Bravo', 'Charlie'].map(title => ({
  id: 'fixture-' + title.toLowerCase(), title, kind: 'document', version: 1,
  updatedAt: '2026-12-13T00:00:00Z', parentId: null,
  content: { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: title }] }] } },
}))
const favorites = new Set(['fixture-charlie'])
const attempts = []
let failBravo = true
let chrome, socket, server
try {
  await build({
    stdin: { resolveDir: WEB, loader: 'tsx', contents: [
      "import { createRoot } from 'react-dom/client'",
      "import { AppRoot } from './src/App'",
      "import './src/styles/index.css'",
      "localStorage.setItem('mdocs-token', 'fixture')",
      "createRoot(document.getElementById('root')).render(<AppRoot/>)",
    ].join('\n') },
    outfile: join(work, 'app.js'), bundle: true, format: 'iife', platform: 'browser',
    target: 'chrome110', jsx: 'automatic', external: ['/art/*'],
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' }, logLevel: 'warning',
  })
  const js = await readFile(join(work, 'app.js'))
  const css = (await readFile(join(work, 'app.css'), 'utf8')).replace(/^@import[^\n]*\n/gm, '')
  server = createServer(async (req, res) => {
    if (servePublicArt(req, res)) return
    const path = new URL(req.url, 'http://localhost').pathname
    const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data))
    if (path === '/app.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(js)
    if (path === '/app.css') return res.writeHead(200, { 'Content-Type': 'text/css' }).end(css)
    if (path === '/') return res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' }).end(
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root"></div><script src="/app.js"></script></html>',
    )
    if (req.headers.authorization !== 'Bearer fixture') return json({ error: 'fixture only' }, 401)
    if (path === '/api/v1/me') return json({ user: { id: 'fixture-user', name: 'Fixture user', email: 'fixture@example.test', role: 'member' } })
    if (path === '/api/v1/documents') return json({ documents: docs })
    if (path === '/api/v1/documents/favorites') return json({ documents: docs.filter(doc => favorites.has(doc.id)) })
    if (path === '/api/v1/workspace/stats') return json({ stats: null })
    if (path === '/api/v1/templates') return json({ templates: [] })
    if (path === '/api/v1/ai/status') return json({ enabled: false })
    const doc = docs.find(row => path === '/api/v1/documents/' + row.id || path.startsWith('/api/v1/documents/' + row.id + '/'))
    if (doc && path.endsWith('/favorite') && req.method === 'PUT') {
      let body = ''
      for await (const part of req) body += part
      if (JSON.parse(body).favorite !== true) return json({ error: 'fixture expects favorite=true' }, 400)
      attempts.push(doc.id)
      if (doc.id === 'fixture-bravo' && failBravo) {
        await wait(250)
        return json({ error: { message: 'Fixture: try again' } }, 503)
      }
      favorites.add(doc.id)
      return json({ favorite: true })
    }
    if (doc && path.endsWith('/comments')) return json({ comments: [] })
    if (doc && req.method === 'GET') return json({ document: doc })
    return json({ error: 'unknown fixture endpoint' }, 404)
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  const base = 'http://127.0.0.1:' + server.address().port
  chrome = spawn(process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0',
      '--user-data-dir=' + join(work, 'profile'), '--window-size=1280,900', 'about:blank'], { stdio: 'ignore', windowsHide: true })
  let debuggerPort
  for (let i = 0; i < 60; i++) {
    try { debuggerPort = (await readFile(join(work, 'profile/DevToolsActivePort'), 'utf8')).split('\n')[0]; break }
    catch { await wait(250) }
  }
  assert.ok(debuggerPort, 'Chrome did not open DevTools')
  const version = await (await fetch('http://127.0.0.1:' + debuggerPort + '/json/version')).json()
  socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((done, reject) => { socket.onopen = done; socket.onerror = reject })
  let nextId = 0
  const calls = new Map()
  socket.onmessage = ({ data }) => {
    const response = JSON.parse(data)
    const call = calls.get(response.id)
    if (!call) return
    clearTimeout(call.timer)
    calls.delete(response.id)
    if (response.error) call.reject(new Error(response.error.message))
    else call.done(response.result)
  }
  const send = (method, params = {}, sessionId) => new Promise((done, reject) => {
    const id = ++nextId
    const timer = setTimeout(() => { calls.delete(id); reject(new Error(method + ' timed out')) }, 10000)
    calls.set(id, { done, reject, timer })
    socket.send(JSON.stringify({ id, method, params, sessionId }))
  })
  const { targetId } = await send('Target.createTarget', { url: base })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const evaluate = async expression => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true }, sessionId)
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'Browser exception')
    return result.result.value
  }
  const until = async expression => {
    for (let i = 0; i < 60; i++) { if (await evaluate(expression)) return; await wait(100) }
    assert.fail('Browser condition not reached: ' + expression)
  }
  const select = '.tree-select-toggle'
  const alpha = '.tree-check[aria-label$=" Alpha"]'
  const bravo = '.tree-check[aria-label$=" Bravo"]'
  const star = '.batch-bar .batch-action:not(.danger)'
  const click = selector => evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()')
  const enabled = selector => 'document.querySelector(' + JSON.stringify(selector) + ')?.disabled === false'
  const cache = () => evaluate('JSON.parse(localStorage.getItem("mdocs-favorites")).sort()')
  await until('document.querySelectorAll(".tree-entry").length === 3')
  await click(select)
  await click(alpha)
  await click(bravo)
  await click(star)
  await until('document.querySelector(".batch-bar .batch-action").disabled')
  await until(enabled(star))
  assert.deepEqual(attempts, ['fixture-alpha', 'fixture-bravo'], 'each selected document attempted once')
  assert.deepEqual([...favorites].sort(), ['fixture-alpha', 'fixture-charlie'])
  assert.deepEqual(await cache(), ['fixture-alpha', 'fixture-charlie'], 'the sidebar must not add an unconfirmed favorite')
  assert.equal(await evaluate('document.querySelectorAll(".tree-check:checked").length'), 1, 'only unsuccessful items remain selected')
  assert.ok(await evaluate('document.querySelector(' + JSON.stringify(bravo) + ').checked'))
  assert.equal(await evaluate('document.querySelector(".sidebar .nav-count").textContent'), '2', 'sidebar counts only confirmed favorites')

  assert.ok(await evaluate('document.querySelector(".notice-toast").textContent.includes("1 \u9879\u672A\u786E\u8BA4")'))
  await click('.sidebar .nav-row:has(.nav-count)')
  await until('document.querySelector(".sidebar .nav-row:has(.nav-count)")?.getAttribute("aria-current") === "page"')
  const list = () => evaluate('Array.from(document.querySelectorAll(".home-list .home-row-copy b"), item => item.textContent).sort()')
  assert.deepEqual(await list(), ['Alpha', 'Charlie'], 'the favorite view lists only confirmed favorites')

  failBravo = false
  await click(star)
  await until('JSON.parse(localStorage.getItem("mdocs-favorites")).length === 3')
  assert.deepEqual(attempts, ['fixture-alpha', 'fixture-bravo', 'fixture-bravo'], 'explicit retry sends only the remaining selected item')
  assert.deepEqual(await cache(), ['fixture-alpha', 'fixture-bravo', 'fixture-charlie'])
  assert.deepEqual(await list(), ['Alpha', 'Bravo', 'Charlie'], 'retry updates the open favorite view')
  await click(select)
  assert.equal(await evaluate('document.querySelectorAll(".tree-fav-btn[aria-pressed=true]").length'), 3)
  await send('Page.reload', {}, sessionId)
  await until('document.querySelectorAll(".tree-fav-btn[aria-pressed=true]").length === 3')
  assert.deepEqual(await cache(), [...favorites].sort())
  console.log('Batch favorites: real sidebar partial success, failed-only retry, deduplicated favorites, and reload verified.')
} finally {
  socket?.close()
  if (chrome) {
    const stopped = new Promise(done => chrome.once('exit', done))
    chrome.kill()
    await Promise.race([stopped, wait(3000)])
  }
  server?.closeAllConnections()
  if (server) await new Promise(done => server.close(done))
  assert.equal(dirname(resolve(work)), resolve(tmpdir()))
  assert.ok(basename(work).startsWith('mdocs-batch-favorite-'))
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
