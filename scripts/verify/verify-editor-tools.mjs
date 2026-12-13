/** Real editor toolbar, find/replace, table menus and keyboard boundaries. */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { servePublicArt } from './public-art.mjs'

const WEB = resolve(import.meta.dirname, '../../apps/web')
const requireWeb = createRequire(join(WEB, 'package.json'))
const { build } = requireWeb('esbuild')
const work = await mkdtemp(join(tmpdir(), 'mdocs-tools-'))
const chromePath = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
let chrome, socket, server
try {
  await build({
    stdin: { resolveDir: WEB, loader: 'tsx', contents: `
      import { useEffect, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { useEditor, EditorContent } from '@tiptap/react'
      import { CellSelection } from '@tiptap/pm/tables'
      import { NodeSelection, TextSelection } from '@tiptap/pm/state'
      import DocumentEditor from './src/components/editor/DocumentEditor'
      import LinkDialog from './src/components/dialogs/LinkDialog'
      import EditorToolbar from './src/components/editor/EditorToolbar'
      import TableMenu from './src/components/editor/TableMenu'
      import { FindReplace } from './src/components/editor/FindReplace'
      import { buildEditorExtensions } from './src/lib/editor'
      import { useBlockGeometry } from './src/hooks/useBlockGeometry'
      import './src/styles/index.css'
      const p = (text) => ({ type: 'paragraph', content: text ? [{type: 'text', text}] : [] })
      const content = { type: 'doc', content: [p('intro'),
        { type: 'paragraph', content: [{type:'text', text:'nee'}, {type:'text', text:'dle', marks:[{type:'bold'}]}] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [p('needle')] }] },
        { type: 'table', content: [{ type: 'tableRow', content: [
          { type: 'tableCell', content: [p('needle')] }, { type: 'tableCell', content: [p('second')] }
        ] }] }, p('end')] }
      function Harness() {
        const [find, setFind] = useState(true)
        const editor = useEditor({ extensions: buildEditorExtensions(), content, editorProps: { attributes: { class: 'tiptap-content' } } })
        const blocks = useBlockGeometry(editor)
        useEffect(() => {
          window.__editor = editor
          window.__closeFind = () => setFind(false)
          window.__openFind = () => setFind(true)
          window.__selectCells = () => {
            const cells = []
            editor.state.doc.descendants((node,pos) => { if (node.type.name === 'tableCell' || node.type.name === 'tableHeader') cells.push(pos) })
            editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, cells[0], cells[cells.length-1])))
          }
          window.__reset = () => editor.commands.setContent(content)
        }, [editor])
        const noop = () => {}
        return <><EditorToolbar editor={editor} actions={{onLink:noop,onImage:noop,onFind:()=>setFind(true),onOutline:noop,onExport:noop,onComment:noop}}/>
          {find && <FindReplace editor={editor} initial="needle" onClose={()=>setFind(false)}/>}
          <div className="paper" style={{padding:'60px 30px', minHeight:600}}><EditorContent editor={editor}/></div>
          <TableMenu editor={editor} table={blocks.find(block=>block.kind==='table') || null}/></>
      }
      const linkContent = {type:'doc', content:[{type:'paragraph',content:[{type:'text',text:'before '},{type:'text',text:'linked words',marks:[{type:'link',attrs:{href:'https://example.com/old'}}]},{type:'text',text:' after'}]}]}
      const stableNoop = () => {}
      function LinksHarness() {
        const [prompt, setPrompt] = useState(null)
        const noop = stableNoop
        useEffect(() => {
          window.__linkFixture = () => {
            const view = document.querySelector('.tiptap-content').editor.view
            view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, view.state.schema.nodeFromJSON(linkContent).content))
            view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,11)))
            window.__linkView = view
            const img = (alt) => view.state.schema.nodes.image.create({
              alt, src: 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
            })
            window.__imageFixture = () => {
              const { doc, schema, tr } = view.state
              tr.replaceWith(0, doc.content.size, [img('Alpha'), img('Beta'), schema.nodes.paragraph.create(null, schema.text('keep this text'))])
              view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, 0)))
            }
            window.__replaceImageAtCaret = () => {
              const { doc, tr } = view.state
              tr.replaceWith(0, doc.firstChild.nodeSize, img('Gamma'))
              view.dispatch(tr.setSelection(NodeSelection.create(tr.doc, 0)))
            }
            window.__formulaFixture = () => {
              const { doc, schema, tr } = view.state
              const inline = latex => schema.nodes.mathInline.create({ latex })
              const paragraph = schema.nodes.paragraph.create(null, [
                schema.text('First: '), inline('x+1'), schema.text(' then '), inline('y+1'),
              ])
              view.dispatch(tr.replaceWith(0, doc.content.size, paragraph))
            }
            window.__externalFormulaChange = (latex) => {
              const { doc, tr } = view.state
              const pos = doc.firstChild.firstChild.nodeSize + 1
              view.dispatch(tr.setNodeMarkup(pos, undefined, { latex }))
            }
          }
        }, [])
        return <><DocumentEditor doc={{id:'link-doc',title:'链接验证',version:1,content:{schemaVersion:1,doc:linkContent}}} token="fixture" user={{id:'link-user',name:'作者',email:'test@example.test',role:'admin'}} persist={noop} saveStatus="saved" onSaveStatus={noop} onAwareness={noop} onCollabStatus={noop} onSelection={noop} onExport={noop} onLink={setPrompt} comments={[]} activeCommentId={null} commentDraft={null}/>
          {prompt && <LinkDialog prompt={prompt} onSave={(nextHref)=>{window.dispatchEvent(new CustomEvent('mdoc-insert-link',{detail:{...prompt,nextHref}}));setPrompt(null)}} onClose={()=>{window.dispatchEvent(new CustomEvent('mdoc-cancel-link',{detail:prompt}));setPrompt(null)}}/>}</>
      }
      createRoot(document.getElementById('root')).render(location.search ? <LinksHarness/> : <Harness/>)
    ` },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome110', jsx: 'automatic',
    outfile: join(work, 'app.js'), external: ['/art/*'], logLevel: 'warning',
    loader: { '.woff2': 'dataurl', '.woff': 'dataurl', '.ttf': 'dataurl' },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
  })
  const js = await readFile(join(work, 'app.js'))
  const css = (await readFile(join(work, 'app.css'), 'utf8')).replace(/^@import[^\n]*\n/gm, '')
  server = createServer((request, response) => {
    if (servePublicArt(request, response)) return
    if (request.url === '/app.js') { response.setHeader('Content-Type', 'text/javascript'); response.end(js); return }
    if (request.url === '/app.css') { response.setHeader('Content-Type', 'text/css'); response.end(css); return }
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    response.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/app.css"></head><body><div id="root"></div><script src="/app.js"></script></body></html>')
  })
  server.on('upgrade', (_request, peer) => peer.destroy())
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
    const entry = pending.get(message.id)
    if (!entry) return
    pending.delete(message.id)
    clearTimeout(entry.timer)
    if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
    else entry.done(message.result)
  }
  const send = (method, params = {}, sessionId) => new Promise((done, reject) => {
    const id = ++sequence
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(method + ' timed out')) }, 10000)
    pending.set(id, { done, reject, timer })
    socket.send(JSON.stringify({ id, method, params, sessionId }))
  })
  const { targetId } = await send('Target.createTarget', { url })
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
  const evaluate = async (expression) => {
    const result = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || 'Browser exception')
    return result.result.value
  }
  const clickText = async (text) => {
    assert.ok(await evaluate(`(() => { const button = Array.from(document.querySelectorAll('button')).find(node => node.textContent === ${JSON.stringify(text)}); button?.click(); return Boolean(button && !button.disabled) })()`), 'enabled button: ' + text)
    await sleep(120)
  }
  const selectText = async (text) => {
    await evaluate(`(() => { const editor = window.__editor; let found; editor.state.doc.descendants((node,pos) => { if (node.isText && node.text === ${JSON.stringify(text)}) found = pos }); editor.chain().focus().setTextSelection(found).run() })()`)
    await sleep(120)
  }
  await send('Page.enable', {}, sessionId)
  for (let i = 0; i < 60 && !await evaluate('Boolean(window.__editor)'); i++) await sleep(100)
  await sleep(250)
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '1/3')
  assert.equal(await evaluate('window.__editor.state.doc.textBetween(window.__editor.state.selection.from, window.__editor.state.selection.to)'), 'needle')
  await evaluate('document.querySelector("input[placeholder=查找内容]").focus()')
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sessionId)
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, sessionId)
  assert.equal(await evaluate('document.activeElement.getAttribute("placeholder")'), '查找内容', 'Enter must keep focus in search')
  await sleep(120)
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '2/3')
  await evaluate('document.querySelector("input[placeholder=替换为]").focus()')
  await send('Input.insertText', { text: '<b>X</b>' }, sessionId)
  await clickText('全部替换')
  assert.equal(await evaluate('window.__editor.getText().split("<b>X</b>").length - 1'), 3, 'replacement must remain literal text')
  await evaluate('document.querySelector("button[aria-label=撤销]").click()')
  await sleep(100)
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '1/3', 'undo updates visible results')
  await evaluate('window.__editor.commands.insertContentAt(1, "needle ")')
  await sleep(100)
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '1/4', 'editing updates visible results')
  // The search panel may stay open during ordinary writing. A document update
  // must refresh the count without the next key overwriting a search result.
  await evaluate('window.__editor.chain().focus("end").run()')
  await sleep(100)
  for (const text of ['x', 'y']) {
    await send('Input.insertText', { text }, sessionId)
    await sleep(100)
  }
  assert.equal(await evaluate('window.__editor.state.doc.lastChild.textContent'), 'endxy', 'typing must keep the caret in the body')
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '1/4')

  // Exercise the actual toolbar entry and both inputs, including the Enter
  // that some CJK keyboards send immediately after compositionend.
  await evaluate('window.__closeFind(); window.__reset()')
  await sleep(120)
  await evaluate('document.querySelector("button[aria-label=更多插入]").click()')
  await sleep(120)
  await clickText('查找替换')
  assert.equal(await evaluate('document.activeElement.placeholder'), '查找内容', 'toolbar opens keyboard-ready search')
  const compose = async (placeholder) => {
    await evaluate(`(() => {
      const field = document.querySelector('input[placeholder=' + ${JSON.stringify(placeholder)} + ']')
      field.focus()
      field.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
      for (const key of ['Enter', 'Escape']) {
        field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, isComposing: true }))
      }
      field.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
      field.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })()`)
    await sleep(110)
  }
  await compose('查找内容')
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '1/3', 'IME confirm is not Next')
  await evaluate('document.querySelector("input[placeholder=替换为]").focus()')
  await send('Input.insertText', { text: '替换词' }, sessionId)
  await compose('替换为')
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '1/3', 'IME confirm is not Replace')
  const press = async (key, windowsVirtualKeyCode) => {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode }, sessionId)
    }
    await sleep(120)
  }
  await press('Enter', 13)
  assert.equal(await evaluate('window.__editor.state.doc.child(1).textContent'), '替换词')
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '1/2')
  assert.equal(await evaluate('document.activeElement.placeholder'), '替换为')
  // A collaborator or a silent restore changes the doc before React commits.
  // No operation may use cached offsets belonging to the previous document.
  await evaluate(`(() => {
    const replaceAll = Array.from(document.querySelectorAll('.find-panel button')).find(button => button.textContent === '全部替换')
    window.__editor.commands.setContent('<p>not the previous targets, keep this content untouched.</p>', false)
    replaceAll.click()
  })()`)
  await sleep(100)
  assert.equal(await evaluate('window.__editor.getText()'), 'not the previous targets, keep this content untouched.')
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '0/0')
  await press('Escape', 27)
  assert.equal(await evaluate('Boolean(document.querySelector(".find-panel"))'), false)
  assert.equal(await evaluate('window.__editor.view.hasFocus()'), true, 'Escape returns to the document')
  await evaluate('window.__reset()')
  await sleep(150)
  await selectText('intro')
  await evaluate('document.querySelector("button[aria-label=增加缩进]").click()')
  assert.equal(await evaluate('window.__editor.state.doc.firstChild.attrs.indent'), 1)
  await evaluate('document.querySelector("button[aria-label=减少缩进]").click()')
  assert.equal(await evaluate('window.__editor.state.doc.firstChild.attrs.indent'), 0)
  await sleep(100)
  assert.equal(await evaluate('document.querySelector("button[aria-label=减少缩进]").disabled'), true)
  await selectText('second')
  // Tab from the final cell adds a row; Shift+Tab goes to the previous cell.
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 }, sessionId)
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, modifiers: 8 }, sessionId)
  assert.equal(await evaluate('window.__editor.state.selection.$from.parent.textContent'), 'needle', 'Shift+Tab navigates cells')
  assert.equal(await evaluate('window.__editor.state.selection.$from.parent.attrs.indent'), 0)
  await clickText('表格')
  assert.equal(await evaluate('Array.from(document.querySelectorAll("[role=menuitem]")).find(node=>node.textContent === "合并单元格").disabled'), true)
  assert.equal(await evaluate('Array.from(document.querySelectorAll("[role=menuitem]")).find(node=>node.textContent === "拆分单元格").disabled'), true)
  await clickText('切换表头列')
  assert.equal(await evaluate('document.querySelectorAll("th").length'), 1)
  await evaluate('window.__selectCells()')
  await sleep(100)
  await clickText('表格')
  await clickText('合并单元格')
  assert.equal(await evaluate('document.querySelectorAll("td,th").length'), 1)
  await clickText('表格')
  await clickText('拆分单元格')
  assert.equal(await evaluate('document.querySelectorAll("td,th").length'), 2)
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true }, sessionId)
  await evaluate('document.querySelector("button[aria-label=更多格式]").click()')
  await sleep(200)
  const mobile = await evaluate(`(() => { const menu = document.querySelector('[aria-label="更多格式"].popover'); const rect = menu.getBoundingClientRect(); return {text:menu.textContent,left:rect.left,right:rect.right,top:rect.top,bottom:rect.bottom,width:innerWidth,height:innerHeight} })()`)
  assert.ok(mobile.text.includes('任务列表') && mobile.text.includes('增加缩进'))
  assert.ok(mobile.left >= 0 && mobile.right <= mobile.width + 1 && mobile.top >= 0 && mobile.bottom <= mobile.height + 1, 'phone menu fits viewport')
  const shot = await send('Page.captureScreenshot', { format: 'png' }, sessionId)
  const shots = resolve(import.meta.dirname, '../../.tmp/shots')
  await mkdir(shots, { recursive: true })
  await writeFile(join(shots, 'verify-editor-tools.png'), Buffer.from(shot.data, 'base64'))
  await send('Emulation.clearDeviceMetricsOverride', {}, sessionId)
  await send('Page.navigate', { url: url + '/?links=1' }, sessionId)
  for (let i = 0; i < 60 && !await evaluate('Boolean(document.querySelector(".tiptap-content")) && Boolean(window.__linkFixture)'); i++) await sleep(100)
  await sleep(500)
  await evaluate('window.__linkFixture()')
  await sleep(120)
  // Exercise DocumentEditor itself: Ctrl+F starts on the selected duplicate,
  // while Ctrl+F inside its panel refocuses the existing field.
  await evaluate(`(() => {
    const view = window.__linkView
    const { schema, tr } = view.state
    const paragraph = schema.nodes.paragraph.create(null, [
      schema.text('nee'), schema.text('dle', [schema.marks.bold.create()]), schema.text(' needle needle')
    ])
    tr.replaceWith(0, tr.doc.content.size, paragraph)
    view.dispatch(tr.setSelection(view.state.selection.constructor.create(tr.doc, 8, 14)))
    view.focus()
  })()`)
  const findShortcut = async () => {
    for (const type of ['keyDown', 'keyUp']) {
      await send('Input.dispatchKeyEvent', { type, key: 'f', code: 'KeyF', windowsVirtualKeyCode: 70, modifiers: 2 }, sessionId)
    }
    await sleep(140)
  }
  await findShortcut()
  assert.equal(await evaluate('document.activeElement.placeholder'), '查找内容')
  assert.equal(await evaluate('document.activeElement.value'), 'needle')
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '2/3')
  await evaluate('document.querySelector("input[placeholder=替换为]").focus()')
  await send('Input.insertText', { text: 'needle' }, sessionId)
  await press('Enter', 13)
  assert.equal(await evaluate('document.querySelector(".find-count").textContent'), '3/3', 'identical replacement still advances')
  await findShortcut()
  assert.equal(await evaluate('document.activeElement.placeholder'), '查找内容')
  assert.equal(await evaluate('document.activeElement.selectionEnd - document.activeElement.selectionStart'), 6)
  assert.equal(await evaluate('document.querySelector("input[placeholder=替换为]").value'), 'needle')
  await clickText('全部替换')
  assert.equal(await evaluate('window.__linkView.state.doc.firstChild.child(1).marks[0].type.name'), 'bold')
  await evaluate('document.querySelector("button[aria-label=更多插入]").click()')
  await sleep(120)
  await clickText('文档大纲')
  assert.equal(await evaluate('Boolean(document.querySelector(".outline-panel")) && !document.querySelector(".find-panel")'), true)
  await evaluate('document.querySelector("button[aria-label=关闭大纲]").click(); window.__linkFixture()')
  await sleep(120)
  const openLink = async () => {
    await evaluate('document.querySelector(".editor-toolbar [aria-label=链接]").click()')
    await sleep(100)
    assert.equal(await evaluate('document.querySelector("[role=dialog] h2").textContent'), '编辑链接')
    assert.equal(await evaluate('document.activeElement === document.querySelector("[role=dialog] input")'), true, 'link input receives focus')
  }
  await openLink()
  assert.equal(await evaluate('document.querySelector("[role=dialog] input").value'), 'https://example.com/old')
  const outgoing = await evaluate('({href:document.querySelector("[role=dialog] a").href, rel:document.querySelector("[role=dialog] a").rel})')
  assert.equal(outgoing.href, 'https://example.com/old')
  assert.ok(outgoing.rel.includes('noopener') && outgoing.rel.includes('noreferrer'))
  await evaluate('window.__linkView.dispatch(window.__linkView.state.tr.insertText("prefix ", 1))')
  await evaluate('document.querySelector("[role=dialog] input").focus(); document.querySelector("[role=dialog] input").select()')
  await send('Input.insertText', { text: 'https://example.com/new' }, sessionId)
  await clickText('保存链接')
  assert.equal(await evaluate('document.querySelector(".tiptap-content a").textContent'), 'linked words')
  assert.equal(await evaluate('document.querySelector(".tiptap-content a").getAttribute("href")'), 'https://example.com/new')
  assert.ok(await evaluate('document.querySelector(".tiptap-content").textContent.startsWith("prefix before ")'))
  await openLink()
  await clickText('移除链接')
  assert.equal(await evaluate('document.querySelector(".tiptap-content a")'), null)
  assert.ok(await evaluate('document.querySelector(".tiptap-content").textContent.includes("linked words")'))
  // Deletion while the dialog is open must never link neighbouring words.
  await evaluate('window.__linkFixture()')
  await sleep(100)
  await openLink()
  await evaluate('window.__linkView.dispatch(window.__linkView.state.tr.delete(8,20))')
  await clickText('保存链接')
  assert.equal(await evaluate('document.querySelector(".tiptap-content a")'), null)
  assert.equal(await evaluate('document.querySelector(".tiptap-content").textContent'), 'before  after')
  // Open A's real DocumentEditor menu. If the selection then jumps to B
  // before React commits (e.g. after a sync), the waiting command is stale.
  const tableFixture = async () => {
    await evaluate(`(() => {
      const view = window.__linkView
      const { schema, tr } = view.state
      const cell = (text) => schema.nodes.tableCell.create(null, schema.nodes.paragraph.create(null, schema.text(text)))
      const table = (title) => schema.nodes.table.create(null, schema.nodes.tableRow.create(null, [
        cell(title + ' first'), cell(title + ' second')
      ]))
      window.__selectTableCell = (label) => {
        let at
        view.state.doc.descendants((node, pos) => { if (node.isText && node.text === label) at = pos })
        view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.create(view.state.doc, at + 1)))
      }
      window.__fixtureTable = table
      view.dispatch(tr.replaceWith(0, tr.doc.content.size, [table('Alpha'), table('Beta'), schema.nodes.paragraph.create()]))
      window.__selectTableCell('Alpha first')
      view.focus()
    })()`)
    await sleep(150)
  }
  const listTables = () => evaluate('Array.from(document.querySelectorAll(".tiptap-content table"), el => el.rows[0].cells[0].textContent)')
  const tableMenuIsOpen = () => evaluate('Boolean(document.querySelector(".block-tool-trigger[aria-expanded=true]"))')
  const tableDelete = 'Array.from(document.querySelectorAll("[role=menuitem]")).find(node => node.textContent === "删除表格")'
  await tableFixture()
  await clickText('表格')
  assert.equal(await tableMenuIsOpen(), true)
  await evaluate(`(() => {
    const button = ${tableDelete}
    window.__selectTableCell('Beta first')
    button.click()
  })()`)
  assert.deepEqual(await listTables(), ['Alpha first', 'Beta first'], 'A stale menu must not delete B')
  await sleep(120)
  assert.equal(await tableMenuIsOpen(), false, 'a menu opened on A closes when the selection moves to B')
  await clickText('表格')
  await clickText('删除表格')
  assert.deepEqual(await listTables(), ['Alpha first'], 'opening B anew deletes only B')

  // The same numeric position can now name a different table, for example
  // after a whole-body sync. Cancel even if the caret appears unchanged.
  await tableFixture()
  await clickText('表格')
  await evaluate(`(() => {
    const button = ${tableDelete}
    const view = window.__linkView
    const tr = view.state.tr.replaceWith(0, view.state.doc.firstChild.nodeSize, window.__fixtureTable('Gamma'))
    view.dispatch(tr)
    window.__selectTableCell('Gamma first')
    button.click()
  })()`)
  assert.deepEqual(await listTables(), ['Gamma first', 'Beta first'], 'a replacement at the same offset must not inherit the old command')
  await sleep(120)
  assert.equal(await tableMenuIsOpen(), false)
  // Image operations must target the selected node that produced the toolbar,
  // not a different image that arrived at the same position before render.
  const snapshotImages = () => evaluate(`(() => {
    const doc = window.__linkView.state.doc
    const images = []
    doc.forEach(node => { if (node.type.name === 'image') images.push({alt: node.attrs.alt, width: node.attrs.width}) })
    return images
  })()`)
  for (const label of ['删除图片', '宽度 大', '查看大图']) {
    await evaluate('window.__imageFixture()')
    await sleep(150)
    assert.ok(await evaluate(`(() => {
      const button = document.querySelector('[aria-label="图片操作"] [aria-label="' + ${JSON.stringify(label)} + '"]')
      if (!button) return false
      window.__replaceImageAtCaret()
      button.click()
      return true
    })()`), 'image toolbar presents: ' + label)
    assert.deepEqual(await snapshotImages(), [{ alt: 'Gamma', width: null }, { alt: 'Beta', width: null }], 'the stale ' + label + ' control must leave the replacement alone')
    await sleep(120)
    assert.equal(await evaluate('Boolean(document.querySelector(".ai-image-viewer[open]"))'), false, 'an old preview must not open the replacement')
  }
  const clickImage = (label) => evaluate(`(() => {
    const button = document.querySelector('[aria-label="图片操作"] [aria-label="' + ${JSON.stringify(label)} + '"]')
    button?.click()
    return Boolean(button)
  })()`)
  assert.ok(await clickImage('查看大图'))
  await sleep(120)
  assert.equal(await evaluate('document.querySelector(".ai-image-viewer[open] img")?.alt'), 'Gamma', 'a fresh preview still opens the selected image')
  await press('Escape', 27)
  assert.ok(await clickImage('宽度 中'))
  await sleep(120)
  assert.deepEqual(await snapshotImages(), [{ alt: 'Gamma', width: '60%' }, { alt: 'Beta', width: null }])
  assert.ok(await clickImage('删除图片'))
  await sleep(120)
  assert.deepEqual(await snapshotImages(), [{ alt: 'Beta', width: null }], 'a fresh delete removes only the selected image')
  assert.equal(await evaluate('document.querySelector(".tiptap-content").textContent'), 'keep this text')
  // A formula dialog must not write a draft over a later change to that same
  // atom. Use the real NodeView and a separate editor transaction as the writer.
  await evaluate('window.__formulaFixture()')
  await sleep(140)
  const readFormulas = () => evaluate(`(() => {
    const formulas = []
    window.__linkView.state.doc.descendants(node => { if (node.type.name === 'mathInline') formulas.push(node.attrs.latex) })
    return formulas
  })()`)
  const openFormula = async (expected) => {
    await evaluate('document.querySelector("[aria-label=编辑行内公式]").click()')
    await sleep(150)
    assert.equal(await evaluate('document.querySelector(".math-formula-field textarea")?.value'), expected)
  }
  await openFormula('x+1')
  await evaluate('window.__externalFormulaChange("x+2")')
  await sleep(130)
  await clickText('保存')
  assert.deepEqual(await readFormulas(), ['x+2', 'y+1'], 'Save without local edits never reverts a newer formula')
  assert.equal(await evaluate('Boolean(document.querySelector(".math-formula-field"))'), false)

  await openFormula('x+2')
  await evaluate('document.querySelector(".math-formula-field textarea").select()')
  await send('Input.insertText', { text: 'x+3' }, sessionId)
  await sleep(100)
  await evaluate(`(() => {
    const save = document.querySelector('.modal-actions .primary-btn')
    window.__externalFormulaChange('x+4')
    save.click()
  })()`)
  await sleep(150)
  assert.deepEqual(await readFormulas(), ['x+4', 'y+1'], 'a stale click must not overwrite the latest LaTeX')
  assert.equal(await evaluate('document.querySelector(".math-formula-field textarea")?.value'), 'x+3', 'the dialog preserves the conflicting local text')
  assert.ok(await evaluate('document.querySelector(".dialog-error")?.textContent.includes("公式已被更新")'), 'the writer is told why they need to reopen')
  await clickText('取消')
  // The shared dialog keeps its closing frame mounted for motion; wait until
  // the actual surface can be opened again instead of bypassing the backdrop.
  for (let i = 0; i < 20 && await evaluate('Boolean(document.querySelector(".math-formula-field"))'); i++) await sleep(50)
  assert.equal(await evaluate('Boolean(document.querySelector(".math-formula-field"))'), false)

  await openFormula('x+4')
  await evaluate('document.querySelector(".math-formula-field textarea").select()')
  await send('Input.insertText', { text: 'x+5' }, sessionId)
  await clickText('保存')
  assert.deepEqual(await readFormulas(), ['x+5', 'y+1'], 'a deliberate edit from the latest value still works')
  assert.equal(await evaluate('Boolean(document.querySelector(".math-formula-field"))'), false)
  const slashProblems = []
  const freshSlash = async (value) => {
    await evaluate(`(() => {
      const view = window.__linkView
      const { doc, schema, tr } = view.state
      tr.replaceWith(0, doc.content.size, schema.nodes.paragraph.create())
      view.dispatch(tr)
      view.dom.editor.commands.setTextSelection(1)
      view.focus()
    })()`)
    await send('Input.insertText', { text: value }, sessionId)
    await sleep(130)
    assert.equal(await evaluate('Boolean(document.querySelector(".slash-menu [role=option]"))'), true, 'real typing opens the document slash menu')
  }
  const firstBlock = () => evaluate('({text:window.__linkView.state.doc.firstChild.textContent,type:window.__linkView.state.doc.firstChild.type.name})')
  await freshSlash('/h1')
  await evaluate('document.querySelector(".document-heading textarea").focus()')
  await sleep(80)
  assert.equal(await evaluate('Boolean(document.querySelector(".slash-menu"))'), false, 'moving to the title dismisses the slash menu')
  await press('Enter', 13)
  const fromTitle = await firstBlock()
  if (fromTitle.type !== 'paragraph' || fromTitle.text !== '/h1') slashProblems.push('Enter on the title consumed a slash command: ' + JSON.stringify(fromTitle))
  if (!(await evaluate('document.querySelector(".tiptap-content").editor.view.hasFocus()'))) slashProblems.push('Enter on the title did not follow its normal path back to the document')

  await freshSlash('/h1')
  await evaluate(`(() => {
    const commit = document.querySelector('.slash-menu [role=option]')
    const view = window.__linkView
    view.dispatch(view.state.tr.insertText('Prefix ', 1))
    commit.click()
  })()`)
  await sleep(150)
  const fromOldMenu = await firstBlock()
  if (fromOldMenu.type !== 'paragraph' || fromOldMenu.text !== 'Prefix /h1') slashProblems.push('an old slash menu used obsolete text offsets: ' + JSON.stringify(fromOldMenu))

  await freshSlash('/h2')
  await evaluate(`(() => {
    const dom = document.querySelector('.tiptap-content')
    dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }))
    dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true, cancelable: true }))
    dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }))
    dom.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  })()`)
  await sleep(120)
  assert.deepEqual(await firstBlock(), { text: '/h2', type: 'paragraph' }, 'IME confirmation does not execute a slash command')
  assert.equal(await evaluate('window.__linkView.state.doc.childCount'), 1, 'IME confirmation does not add an empty paragraph')
  assert.equal(await evaluate('Boolean(document.querySelector(".slash-menu"))'), true, 'the writer can still confirm the intended slash option')
  await press('Enter', 13)
  assert.deepEqual(await firstBlock(), { text: '', type: 'heading' }, 'a current slash command still runs from the editor')
  assert.equal(await evaluate('window.__linkView.state.doc.firstChild.attrs.level'), 2)
  await freshSlash('/h1')
  const optionBox = await evaluate(`(() => {
    const rect = document.querySelector('.slash-menu [role=option]').getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  })()`)
  for (const [type, buttons] of [['mousePressed', 1], ['mouseReleased', 0]]) {
    await send('Input.dispatchMouseEvent', { type, ...optionBox, button: 'left', buttons, clickCount: 1 }, sessionId)
  }
  await sleep(120)
  assert.deepEqual(await firstBlock(), { text: '', type: 'heading' }, 'clicking a visible option still works')
  assert.equal(await evaluate('window.__linkView.state.doc.firstChild.attrs.level'), 1)
  await freshSlash('/h3')
  await evaluate('document.querySelector(".slash-menu [role=option]").focus()')
  assert.equal(await evaluate('Boolean(document.activeElement?.matches(".slash-menu [role=option]"))'), true, 'slash option retains keyboard focus outside the document canvas')
  await press('Enter', 13)
  assert.equal(await evaluate('window.__linkView.state.doc.firstChild.attrs.level'), 3, 'a keyboard-focused option is still actionable')
  assert.deepEqual(slashProblems, [])
  console.log('find/replace, Ctrl+F, IME, live matches, caret/format protection, undo, object targeting, phone overflow, link and formula editing, and slash command scoping verified in Chrome')
} finally {
  socket?.close()
  if (chrome) {
    const stopped = new Promise((done) => chrome.once('exit', done))
    chrome.kill()
    await Promise.race([stopped, sleep(3000)])
  }
  server?.closeAllConnections()
  if (server) await new Promise((done) => server.close(done))
  assert.equal(dirname(resolve(work)), resolve(tmpdir()))
  assert.ok(basename(work).startsWith('mdocs-tools-'))
  await rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
