/** Sharing controls, clipboard fallback and public-page request races in Chrome. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { servePublicArt } from './public-art.mjs'

const WEB = resolve(import.meta.dirname, '../../apps/web')
const { build } = createRequire(join(WEB, 'package.json'))('esbuild')
const work = await mkdtemp(join(tmpdir(), 'mdocs-sharing-'))
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
let chrome, socket, server, createdBody
let expiredReads = 0
const readerOnly = process.argv.includes('--reader')
try {
  await build({
    stdin: { resolveDir: WEB, loader: 'tsx', contents: `
      import { useEffect, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import ShareDialog from './src/components/dialogs/ShareDialog'
      import SharedDocumentPage from './src/pages/SharedDocumentPage'
      import { useSharing } from './src/hooks/useSharing'
      import './src/styles/index.css'
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied') } } })
      document.execCommand = () => false
      function Harness() {
        const [doc, setDoc] = useState({ id: 'doc-a', title: 'Document A', version: 1 })
        const [publicToken, setPublicToken] = useState(null)
        const [notice, setNotice] = useState('')
        const sharing = useSharing({ token: 'fixture', userId: 'owner', notify: setNotice })
        useEffect(() => { void sharing.load(doc) }, [doc])
        useEffect(() => {
          window.__showShare = (id) => { setPublicToken(null); setDoc({ id, title: id, version: 1 }) }
          window.__showPublic = setPublicToken
          window.__sharing = sharing
        })
        if (publicToken) return <SharedDocumentPage token={publicToken}/>
        return <><p id="notice">{notice}</p><ShareDialog title={doc.title} {...sharing} shareLinkCopied={sharing.linkCopied}
          onCreateShareLink={(permission, days) => sharing.createLink(doc, permission, days)}
          onCopyShareLink={sharing.copyLink} onRetry={() => sharing.load(doc)} onRevokeShareLink={(id) => sharing.revokeLink(doc, id)}
          onRestrictedChange={(value) => sharing.setRestriction(doc, value)} onPermissionChange={(member, role) => sharing.setPermission(doc, member, role)} onClose={() => {}}/></>
      }
      createRoot(document.getElementById('root')).render(<Harness/>)
    ` },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome110', jsx: 'automatic',
    outfile: join(work, 'app.js'), external: ['/art/*'], logLevel: 'warning',
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  })
  const js = await readFile(join(work, 'app.js'))
  const css = (await readFile(join(work, 'app.css'), 'utf8')).replace(/^@import[^\n]*\n/gm, '')
  const paragraph = (text) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
  const readerContent = [
    paragraph('All figures in this table are synthetic.'),
    { type: 'table', content: [
      { type: 'tableRow', content: ['Quarter', 'Channel', 'Revenue', 'Returns', 'Margin'].map(text => ({ type: 'tableHeader', content: [paragraph(text)] })) },
      { type: 'tableRow', content: ['Q4', 'Web store', '128,437.00', '3,721.00', '24.8%'].map(text => ({ type: 'tableCell', content: [paragraph(text)] })) },
    ] },
    { type: 'codeBlock', attrs: { language: 'javascript' }, content: [{ type: 'text', text: 'const summary = report.quarters.current.metrics.verifiedRevenue - report.quarters.current.metrics.refundedRevenue' }] },
  ]
  server = createServer(async (request, response) => {
    if (servePublicArt(request, response)) return
    if (request.url === '/app.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(js); return }
    if (request.url === '/app.css') { response.setHeader('Content-Type', 'text/css'); response.end(css); return }
    if (request.url?.startsWith('/api/')) {
      response.setHeader('Content-Type', 'application/json')
      if (request.url.includes('doc-a')) await sleep(250)
      if (request.url === '/api/v1/workspace/members') { response.end(JSON.stringify({ members: [{ id: 'owner', name: 'Owner', email: 'owner@example.test', role: 'admin' }] })); return }
      if (request.url.endsWith('/acl')) { response.end(JSON.stringify({ permissions: [], restricted: request.url.includes('doc-b') })); return }
      if (request.url.endsWith('/share-link')) {
        if (request.method === 'POST') {
          let raw = ''
          for await (const part of request) raw += part
          createdBody = JSON.parse(raw)
          response.end(JSON.stringify({ shareLink: { id: 'new-link', token: 'plaintext-minted-token', permission: 'viewer', expiresAt: new Date(Date.now() + createdBody.expiresInDays * 86400000).toISOString() } }))
        } else response.end(JSON.stringify({ shareLinks: [{ id: 'old-link', permission: 'commenter', expiresAt: null }] }))
        return
      }
      if (request.url.startsWith('/api/v1/shared/')) {
        const token = request.url.split('/').pop()
        if (token === 'slow-token') await sleep(600)
        if (token === 'expired-token' && expiredReads++ === 0) { response.statusCode = 404; response.end(JSON.stringify({ error: { message: 'expired' } })); return }
        response.end(JSON.stringify({ document: { id: token, title: token === 'slow-token' ? 'OLD DOCUMENT' : 'CURRENT DOCUMENT', content: { schemaVersion: 1, doc: { type: 'doc', content: token === 'reader-fixture' ? readerContent : [paragraph('PUBLIC BODY ' + token)] } }, updatedAt: new Date().toISOString(), permission: 'commenter' } }))
        return
      }
      response.statusCode = 404; response.end('{}'); return
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  const url = 'http://127.0.0.1:' + server.address().port
  chrome = spawn(process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', ['--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--user-data-dir=' + join(work, 'profile'), '--window-size=1280,900', 'about:blank'], { stdio: 'ignore' })
  let port
  for (let i = 0; i < 60; i++) { try { port = (await readFile(join(work, 'profile/DevToolsActivePort'), 'utf8')).split('\n')[0]; break } catch { await sleep(250) } }
  assert.ok(port, 'Chrome must expose DevTools')
  const version = await (await fetch('http://127.0.0.1:' + port + '/json/version')).json()
  socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((done, reject) => { socket.onopen = done; socket.onerror = reject })
  let sequence = 0
  const pending = new Map()
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data)
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id); clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.done(message.result)
  }
  const send = (method, params = {}, sessionId) => new Promise((done, reject) => {
    const id = ++sequence
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')) }, 10000)
    pending.set(id, { done, reject, timer }); socket.send(JSON.stringify({ id, method, params, sessionId }))
  })
  const { targetId } = await send('Target.createTarget', { url })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'Browser exception')
    return result.result.value
  }
  const until = async (expression) => {
    for (let i = 0; i < 80; i++) { if (await evaluate(expression)) return; await sleep(100) }
    throw new Error('Browser condition not reached: ' + expression)
  }
  await send('Page.enable', {}, sessionId)
  const shots = resolve(import.meta.dirname, '../../.tmp/shots')
  const capture = async name => {
    await mkdir(shots, { recursive: true })
    const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId)
    await writeFile(join(shots, name + '.png'), Buffer.from(shot.data, 'base64'))
  }
  async function verifyReader() {
    await until('Boolean(window.__showPublic)')
    await evaluate('window.__showPublic("reader-fixture")')
    await until('Boolean(document.querySelector(".shared-readonly table"))')
    const reduced = { name: 'prefers-reduced-motion', value: 'reduce' }
    const media = features => send('Emulation.setEmulatedMedia', { features }, sessionId)
    const press = async (key, windowsVirtualKeyCode) => {
      for (const type of ['keyDown', 'keyUp']) {
        await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode }, sessionId)
      }
    }
    await media([reduced])
    for (const width of [320, 390, 520, 1280]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 800, deviceScaleFactor: 1, mobile: false }, sessionId)
      const measurements = []
      for (const theme of ['paper', 'handdrawn']) {
        await evaluate(`document.documentElement.dataset.theme=${JSON.stringify(theme)}`)
        await evaluate('document.fonts.ready')
        const bounds = await evaluate(`(() => {
          const root = document.documentElement, text = document.querySelector('.shared-readonly')
          const table = text.querySelector('table'), scroll = text.querySelector('.shared-table-scroll'), pre = text.querySelector('pre')
          const lineCount = cell => {
            const range = document.createRange()
            range.selectNodeContents(cell.querySelector('p'))
            return range.getClientRects().length
          }
          const headingLines = [...table.querySelectorAll('th')].map(lineCount)
          return { bodyWidth: text.clientWidth, client: root.clientWidth, pageScroll: root.scrollWidth,
            tableWidth: table.getBoundingClientRect().width, scrollWidth: scroll.clientWidth,
            tableOverflow: scroll.scrollWidth - scroll.clientWidth,
            codeOverflow: pre.scrollWidth - pre.clientWidth, headingLines,
            revenueLines: lineCount(table.rows[1].cells[2]),
            lastColumn: table.rows[0].cells[4].textContent,
            selectable: getComputedStyle(table.rows[1].cells[2]).userSelect === 'text' }
        })()`)
        measurements.push(bounds)
        if (width === 320) assert.ok(bounds.bodyWidth >= 240, 'reading area is too narrow: ' + JSON.stringify(bounds))
        assert.ok(bounds.pageScroll <= bounds.client + 1, 'only the document block may scroll horizontally: ' + JSON.stringify(bounds))
        assert.ok(bounds.headingLines.every(lines => lines === 1) && bounds.revenueLines === 1, 'table labels and amounts must not split into syllables: ' + JSON.stringify(bounds))
        assert.equal(bounds.lastColumn, 'Margin')
        assert.equal(bounds.selectable, true, 'read-only content can still be selected and copied')
        assert.ok(width === 1280 ? bounds.tableOverflow <= 1 : bounds.tableOverflow > 15, 'only a genuinely wide table scrolls: ' + JSON.stringify(bounds))
        if (width <= 520) assert.ok(bounds.codeOverflow > 0, 'long code keeps its formatting and scrolls locally')
      }
      assert.deepEqual(measurements[0], measurements[1], 'theme switches do not change reader geometry')
      await capture('verify-shared-reader-' + width)
      if (width === 320) {
        await evaluate('document.body.tabIndex=-1; document.body.focus()')
        await press('Tab', 9)
        assert.ok(await evaluate('document.activeElement.matches(".shared-table-scroll:focus-visible")'), 'Tab reaches the table scroll region')
        await press('ArrowRight', 39)
        await until('document.activeElement.scrollLeft>0')
        await media([reduced, { name: 'forced-colors', value: 'active' }])
        assert.ok(await evaluate(`(() => {
          const ring = getComputedStyle(document.activeElement)
          const cell = getComputedStyle(document.activeElement.querySelector('th'))
          return ring.outlineStyle !== 'none' && parseFloat(ring.outlineWidth) >= 2 &&
            cell.borderImageSource === 'none' && cell.borderTopStyle === 'solid' &&
            getComputedStyle(document.querySelector('.shared-page')).backgroundImage === 'none'
        })()`), 'forced colors need a visible focus ring and native table lines, not pencil texture')
        await capture('verify-shared-reader-320-keyboard-contrast')
        await media([reduced])
        await evaluate('document.activeElement.scrollLeft=0; document.activeElement.blur(); document.body.removeAttribute("tabindex"); window.scrollTo(0,0)')
      }
    }
    console.log('Public reader verified with synthetic tables and code at 320, 390, 520 and 1280px')
  }
  async function verifySharing() {
    await until('Boolean(window.__sharing && !window.__sharing.busy && document.querySelector("[role=dialog]"))')
    /*
     * Wait for the link list itself, not just the dialog. The dialog and a settled
     * hook are true before the list requests resolve, so a direct assertion here
     * raced the fixture: locally the ACL/share-link responses landed in time and CI
     * read the DOM a beat earlier and found no row. The rows are what the next two
     * assertions are about, so wait for a row.
     */
    await until('Boolean(document.querySelector(".share-link-item"))')
    assert.equal(await evaluate('Boolean(document.querySelector("option[value=commenter]"))'), false)
    assert.ok(await evaluate('document.body.textContent.includes("旧评论链接")'))
    await evaluate('window.__showShare("doc-b")')
    await sleep(400)
    assert.equal(await evaluate('document.querySelector(".share-restriction input").checked'), true)
    await evaluate('document.querySelector("[role=combobox][aria-label=分享链接有效期]").click()')
    await until(`Boolean(document.querySelector('.select-panel [role=option][data-value="30"]'))`)
    await evaluate(`document.querySelector('.select-panel [role=option][data-value="30"]').click()`)
    await evaluate('Array.from(document.querySelectorAll("button")).find(button => button.textContent.includes("生成并复制链接")).click()')
    await until('Boolean(document.querySelector("[aria-label=公开链接地址]"))')
    assert.deepEqual(createdBody, { permission: 'viewer', expiresInDays: 30 })
    assert.ok(await evaluate('document.querySelector("[aria-label=公开链接地址]").value.endsWith("/shared/plaintext-minted-token")'))
    assert.ok(await evaluate('document.getElementById("notice").textContent.includes("手动复制")'))
    assert.equal(await evaluate('document.body.textContent.includes("已复制链接")'), false)
    await evaluate('document.querySelector(".share-modal footer button").focus()')
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab' }, sessionId)
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab' }, sessionId)
    assert.equal(await evaluate('document.activeElement.getAttribute("aria-label")'), '关闭共享设置', 'Tab must remain inside the dialog')
    await capture('verify-sharing')
    await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 760, deviceScaleFactor: 1, mobile: false }, sessionId)
    await sleep(150)
    assert.ok(await evaluate('(() => { const panel=document.querySelector(".share-modal"); const r=panel.getBoundingClientRect(); return r.left>=0 && r.right<=innerWidth && panel.scrollWidth<=panel.clientWidth+1; })()'), 'sharing controls must fit a phone viewport')
    await capture('verify-sharing-phone')
    await send('Emulation.clearDeviceMetricsOverride', {}, sessionId)
    await evaluate('window.__showShare("doc-a")')
    await sleep(20)
    await evaluate('window.__showShare("doc-b")')
    await sleep(400)
    assert.equal(await evaluate('document.querySelector(".share-restriction input").checked'), true, 'old sharing responses must not replace the new ACL')
    assert.equal(await evaluate('Boolean(document.querySelector("[aria-label=公开链接地址]"))'), false, 'plaintext must not leak across documents')
    await evaluate('window.__showPublic("slow-token")')
    await sleep(30)
    await evaluate('window.__showPublic("fast-token")')
    await sleep(750)
    assert.equal(await evaluate('document.querySelector(".shared-document-title").textContent'), 'CURRENT DOCUMENT')
    assert.equal(await evaluate('document.body.textContent.includes("OLD DOCUMENT")'), false)
    assert.ok(await evaluate('document.title.startsWith("CURRENT DOCUMENT")'))
    assert.equal(await evaluate('document.querySelector(".shared-badge").textContent'), '仅查看')
    await evaluate('window.__showPublic("expired-token")')
    await until('Boolean(document.querySelector("[role=alert]"))')
    assert.equal(await evaluate('document.body.textContent.includes("CURRENT DOCUMENT")'), false, 'a failed token cannot retain the previous document')
    await evaluate('Array.from(document.querySelectorAll("button")).find(button => button.textContent === "重新加载").click()')
    await until('Boolean(document.querySelector(".shared-document-title"))')
    console.log('share expiry, manual clipboard fallback, legacy capability labels, ACL/public request races and retry verified in Chrome')
  }
  if (!readerOnly) await verifySharing()
  await verifyReader()
} finally {
  socket?.close()
  if (chrome) { const stopped = new Promise((done) => chrome.once('exit', done)); chrome.kill(); await Promise.race([stopped, sleep(3000)]) }
  server?.closeAllConnections()
  if (server) await new Promise((done) => server.close(done))
  assert.equal(dirname(resolve(work)), resolve(tmpdir()))
  assert.ok(basename(work).startsWith('mdocs-sharing-'))
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
