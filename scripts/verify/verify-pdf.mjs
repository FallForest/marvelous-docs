/**
 * Verifies the PDF export in a real browser over the DevTools protocol.
 *
 * There is no test runner here that can drive a page, and the PDF path is the
 * one piece of this batch whose failure mode (a blank page, a cut line, a
 * stylesheet that restyles the app) only shows up once Chrome has laid the
 * document out. So this bundles `lib/export/pdf.ts` with esbuild, loads it into
 * headless Chrome, runs one export, and inspects the resulting PDF.
 *
 *   node scripts/verify/verify-pdf.mjs
 */
import { createServer } from 'node:http'
import { servePublicArt } from './public-art.mjs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

// esbuild is a dependency of apps/web (through Vite), not of the repository
// root, so it is resolved from that package instead of from this script.
const requireFromWeb = createRequire(resolve(import.meta.dirname, '../../apps/web/package.json'))
const { build } = requireFromWeb('esbuild')

const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const WORK = await mkdtemp(join(tmpdir(), 'mdocs-pdf-'))
const OUTPUT = process.env.MDOCS_PDF_OUTPUT_DIR || process.cwd()

/** A document long enough to need several pages, with the tricky blocks. */
const LONG_TEXT = Array.from({ length: 26 }, (_, index) =>
  `<h2>第 ${index + 1} 节</h2><p>这是第 ${index + 1} 段正文，用来检查分页、中文排版以及长文档的切片是否正确。` +
  `The export must not clip a line at the page boundary, and every page needs a folio.</p>` +
  (index === 3 ? '<table><thead><tr><th>指标</th><th>数值</th></tr></thead><tbody><tr><td>营收</td><td>1,204</td></tr><tr><td>增长</td><td>18%</td></tr></tbody></table>' : '') +
  (index === 7 ? '<pre><code class="language-js">const total = items.reduce((sum, item) =&gt; sum + item.price, 0)\nconsole.log(total)</code></pre>' : '') +
  (index === 11 ? '<blockquote><p>引用块应当保留左侧的强调线。</p></blockquote>' : ''),
).join('')

const EXPORT_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Quarterly plan</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Helvetica,Arial,sans-serif;line-height:1.6;color:#1f2329;margin:0;padding:2.5rem 1.5rem;}article{max-width:46rem;margin:0 auto;}h1,h2,h3,h4,h5,h6{line-height:1.25;}table{border-collapse:collapse;width:100%;}th,td{border:1px solid #dee0e3;padding:.4rem .6rem;text-align:left;}code{background:#f2f3f5;border-radius:4px;padding:.1rem .3rem;font-size:.9em;}pre{background:#f5f6f7;border-radius:6px;padding:1rem;overflow:auto;}pre code{background:none;padding:0;}blockquote{margin:1rem 0;padding-left:1rem;border-left:3px solid #dee0e3;color:#646a73;}ul.task-list{list-style:none;padding-left:1.2rem;}hr{border:none;border-top:1px solid #dee0e3;margin:2rem 0;}</style>
</head><body><article><h1>季度计划 / Quarterly plan</h1>${LONG_TEXT}</article></body></html>`

// Bundle the real modules, so what runs in the browser is what ships.
const bundle = await build({
  stdin: {
    contents: `
      export { htmlToPdf, renderExportCanvas } from './apps/web/src/lib/export/pdf.ts'
      export { slicePages } from './apps/web/src/lib/export/pdf-pages.ts'
      export { renderDocHTML, renderDocPresentation } from './apps/web/src/lib/export/render-html.ts'
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  loader: { '.woff': 'dataurl', '.woff2': 'dataurl', '.ttf': 'dataurl' },
  external: ['/art/*'],
  format: 'iife',
  globalName: '__mdocsPdf',
  platform: 'browser',
  target: 'chrome110',
  outfile: join(WORK, 'pdf-bundle.js'),
  logLevel: 'error',
})
void bundle

const bundleSource = await readFile(join(WORK, 'pdf-bundle.js'), 'utf8')
const bundleStyles = await readFile(join(WORK, 'pdf-bundle.css'), 'utf8')
const page = `<!doctype html><html><head><meta charset="utf-8"><title>harness</title>
<style>${bundleStyles}</style><style>html,body{margin:0;font-family:sans-serif;background:#f7f8fa}</style></head>
<body><h1 id="app-title">Application shell</h1><p id="app-body" style="font-size:13px">The app's own styles must survive the export.</p>
<script>${bundleSource}</script></body></html>`

// Native Print consumes the server's standalone HTML, not the browser-side
// HTML-to-raster PDF stylesheet. Use the same server renderer as that route.
const requireFromServer = createRequire(resolve(import.meta.dirname, '../../apps/server/package.json'))
const { tsImport } = requireFromServer('tsx/esm/api')
const { tiptapToHtml } = await tsImport('../../apps/server/src/lib/markdown/html.ts', import.meta.url)
const text = (value) => ({ type: 'text', text: value })
const p = (value) => ({ type: 'paragraph', content: [text(value)] })
const cell = (type, value) => ({ type, content: [p(value)] })
const PRINT_HTML = tiptapToHtml({ type: 'doc', content: [
  { type: 'codeBlock', attrs: { language: 'text' }, content: [text('CODESTART ' + 'abcdefgh'.repeat(40) + ' CODEEND')] },
  { type: 'table', content: [
    { type: 'tableRow', content: [cell('tableHeader', 'Order ID'), cell('tableHeader', 'Status')] },
    { type: 'tableRow', content: [cell('tableCell', '123456789'.repeat(28)), cell('tableCell', 'TABLEEND')] },
  ] },
  p('PROSESTART ' + 'quarterlyreport'.repeat(25) + ' PROSEEND'),
] }, { title: 'Quarterly print review' })

const server = createServer((request, response) => {
  if (servePublicArt(request, response)) return
  if (request.url === '/') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(page); return }
  if (request.url === '/print') { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); response.end(PRINT_HTML); return }
  response.writeHead(404); response.end()
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port

const chrome = spawn(CHROME, [
  '--headless=new',
  '--disable-gpu',
  '--no-first-run',
  '--no-default-browser-check',
  '--remote-debugging-port=0',
  `--user-data-dir=${join(WORK, 'profile')}`,
  '--window-size=1280,900',
  'about:blank',
], { stdio: 'ignore' })

async function endpoint() {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const devtools = await readFile(join(WORK, 'profile/DevToolsActivePort'), 'utf8')
      const response = await fetch('http://127.0.0.1:' + devtools.split('\n')[0].trim() + '/json/version')
      if (response.ok) return response.json()
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error('Chrome did not expose the DevTools endpoint')
}

const version = await endpoint()
const ws = new WebSocket(version.webSocketDebuggerUrl)
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject })

let messageId = 0
const pending = new Map()
ws.onmessage = (event) => {
  const message = JSON.parse(event.data)
  if (message.id && pending.has(message.id)) {
    const { resolve, reject } = pending.get(message.id)
    pending.delete(message.id)
    if (message.error) reject(new Error(JSON.stringify(message.error)))
    else resolve(message.result)
  }
}
const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
  const id = ++messageId
  pending.set(id, { resolve, reject })
  ws.send(JSON.stringify({ id, method, params, sessionId }))
})

const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true })
await send('Runtime.enable', {}, sessionId)
await send('Page.enable', {}, sessionId)
await send('Page.navigate', { url: `http://127.0.0.1:${port}/` }, sessionId)
await new Promise((resolve) => setTimeout(resolve, 1200))

const evaluate = async (expression, awaitPromise = true) => {
  const result = await send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true, userGesture: true }, sessionId)
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || JSON.stringify(result.exceptionDetails))
  return result.result.value
}

const report = await evaluate(`(async () => {
  const before = {
    titleFont: getComputedStyle(document.getElementById('app-title')).fontSize,
    bodyFont: getComputedStyle(document.getElementById('app-body')).fontSize,
    bodyBackground: getComputedStyle(document.body).backgroundColor,
  }
  const t0 = performance.now()
  const blob = await window.__mdocsPdf.htmlToPdf(${JSON.stringify(EXPORT_HTML)}, { onProgress: () => {} })
  const elapsed = Math.round(performance.now() - t0)
  const bytes = new Uint8Array(await blob.arrayBuffer())
  // A PDF keeps its page tree in a plain-text trailer; counting the /Type /Page
  // entries is enough to tell a blank export from a paginated one.
  const text = new TextDecoder('latin1').decode(bytes)
  const pages = (text.match(/\\/Type\\s*\\/Page[^s]/g) || []).length
  // Inline the artefact so it can be written out and inspected page by page.
  let binary = ''
  const chunk = 0x8000
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + chunk))
  }
  const after = {
    titleFont: getComputedStyle(document.getElementById('app-title')).fontSize,
    bodyFont: getComputedStyle(document.getElementById('app-body')).fontSize,
    bodyBackground: getComputedStyle(document.body).backgroundColor,
    leftoverNodes: document.querySelectorAll('.mdoc-export-root').length,
    leftoverStyles: Array.from(document.querySelectorAll('style')).filter((node) => node.textContent.includes('mdoc-export-root')).length,
  }
  return {
    size: bytes.length,
    pages,
    elapsed,
    before,
    after,
    header: String.fromCharCode(...bytes.slice(0, 5)),
    trailer: text.includes('%%EOF'),
    base64: btoa(binary),
  }
})()`)

console.log(JSON.stringify({ ...report, base64: '[omitted]' }, null, 2))

// Keep the artefact for inspection, and print where it went.
const { base64, ...rest } = report
const pdfPath = join(OUTPUT, '.tmp-export.pdf')
await writeFile(pdfPath, Buffer.from(base64, 'base64'))
await writeFile(join(WORK, 'report.json'), JSON.stringify(rest, null, 2))
console.log('artefact: ' + pdfPath)

const failures = []
if (!report.header.startsWith('%PDF-')) failures.push('output is not a PDF')
if (!report.trailer) failures.push('PDF is truncated')
if (report.pages < 3) failures.push('expected at least 3 pages for a 26-section document, got ' + report.pages)
if (report.size < 20000) failures.push('PDF is suspiciously small: ' + report.size)
if (report.after.titleFont !== report.before.titleFont) failures.push('export restyled the app heading: ' + report.after.titleFont)
if (report.after.bodyBackground !== report.before.bodyBackground) failures.push('export restyled the app body')
if (report.after.leftoverNodes !== 0) failures.push('export left its render node in the page')
if (report.after.leftoverStyles !== 0) failures.push('export left its stylesheet in the page')

/* ------------------------------------------------------------------ */
/* The raster itself: what actually gets sliced                        */
/* ------------------------------------------------------------------ */

// Rendering the PDF cannot answer "is the text legible and unclipped"; the
// canvas can, and it is the same pixels that go into every page.
const shot = await evaluate(`(async () => {
  const { canvas, title } = await window.__mdocsPdf.renderExportCanvas(${JSON.stringify(EXPORT_HTML)})
  const context = canvas.getContext('2d')
  const width = canvas.width
  const height = canvas.height
  // Ink density per horizontal band tells a clipped or blank page from a
  // populated one: count non-white pixels in each sixteenth of the height.
  const bands = 16
  const counts = []
  for (let band = 0; band < bands; band += 1) {
    const y = Math.floor((height / bands) * band)
    const h = Math.max(1, Math.floor(height / bands))
    const data = context.getImageData(0, y, width, h).data
    let ink = 0
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] < 240 || data[i + 1] < 240 || data[i + 2] < 240) ink += 1
    }
    counts.push(ink)
  }
  // The very first and last rows must be margin, not ink: content that starts
  // at y=0 means the top margin was eaten.
  const topRow = context.getImageData(0, 0, width, 4).data
  const bottomRow = context.getImageData(0, height - 4, width, 4).data
  const safe = (data) => Array.from(data).every((value, index) => index % 4 === 3 || value > 240)
  return {
    width, height, title, bands: counts,
    topMarginClean: safe(topRow),
    bottomMarginClean: safe(bottomRow),
    preview: canvas.toDataURL('image/png'),
  }
})()`)

const previewPath = join(OUTPUT, '.tmp-export-canvas.png')
await writeFile(previewPath, Buffer.from(shot.preview.split(',')[1], 'base64'))
console.log('canvas preview: ' + previewPath)

if (shot.bands.some((ink) => ink === 0)) failures.push('a horizontal band of the export is blank')
if (!shot.topMarginClean) failures.push('content starts at the very top edge')
if (shot.title !== 'Quarterly plan') failures.push('title was not carried over: ' + shot.title)

// Exercise the same capture and cut plan used by htmlToPdf. Two coloured
// blocks straddle both a fixed page grid and the one shifted by earlier cuts.
// A terminal text marker disappearing from a scrollable line means the raster
// silently lost the right-hand portion of the user's content.
const continuity = await evaluate(`(async () => {
  const tile = document.createElement('canvas')
  tile.width = 160
  tile.height = 100
  const paint = tile.getContext('2d')
  paint.fillStyle = '#008800'
  paint.fillRect(0, 0, tile.width, tile.height)
  const html = '<style>body{margin:0;padding:0;font:16px/1.5 sans-serif;}'
    + 'img{display:block;}table{border-collapse:collapse;width:100%;}td{padding:0;}'
    + 'pre{overflow:auto;margin:0;}p{margin:0;}</style><article>'
    + '<div style="height:1120px"></div><img src="' + tile.toDataURL() + '">'
    + '<div style="height:960px"></div><table><tr style="height:160px;background:#880000">'
    + '<td>Quarterly results</td><td>260</td></tr></table>'
    + '<div style="height:955px"></div><p style="color:#000088;font-size:54px">Quarterly total</p>'
    + '<pre><code>' + 'long_id_'.repeat(45) + '<span style="color:#ff00ff">CODE_END</span></code></pre>'
    + '<table><tr><td>' + '12345678'.repeat(45) + '</td><td style="color:#0088ff">TABLE_END</td></tr></table></article>'
  const { canvas, protectedRanges } = await window.__mdocsPdf.renderExportCanvas(html)
  const { slices } = window.__mdocsPdf.slicePages(canvas.width, canvas.height, protectedRanges)
  const breaks = slices.slice(1).map(page => page.y)
  const rgba = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data
  const spans = {}
  for (let i = 0; i < rgba.length; i += 4) {
    const red = rgba[i], green = rgba[i+1], blue = rgba[i+2]
    const tag = (red < 10 && green === 136 && blue < 10) ? 'image'
      : (red === 136 && green < 10 && blue < 10) ? 'row'
      : (red < 10 && green < 10 && blue === 136) ? 'text'
      : (red > 245 && green < 30 && blue > 245) ? 'codeEnd'
      : (red < 30 && green >= 120 && green < 155 && blue > 240) ? 'tableEnd'
      : null
    if (!tag) continue
    const y = Math.floor(i / 4 / canvas.width)
    if (!spans[tag]) spans[tag] = [y, y]
    spans[tag][1] = y
  }
  return { spans, breaks }
})()`)
console.log('PDF continuity:', JSON.stringify(continuity))
for (const tag of ['image', 'row', 'text', 'codeEnd', 'tableEnd']) {
  const span = continuity.spans[tag]
  if (!span) failures.push('raster lost ' + tag)
  else if (continuity.breaks.some(y => span[0] < y && y <= span[1])) failures.push('PDF split ' + tag)
  // A long identifier must not leave the adjacent label a single glyph wide.
  else if (tag === 'tableEnd' && span[1] - span[0] > 48) failures.push('short table label is squeezed into several lines')
}

// Feed actual stored document JSON through the frontend HTML renderer, and
// compare Chrome's native table geometry both in the share wrapper and while the
// PDF engine has the static HTML mounted for capture.
const mergedGrid = await evaluate(`(async () => {
  const cell = (type, text, attrs) => ({ type, attrs, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] })
  const row = (...content) => ({ type: 'tableRow', content })
  const header = (text, attrs) => cell('tableHeader', text, attrs)
  const data = (text, attrs) => cell('tableCell', text, attrs)
  const doc = { type: 'doc', content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Quarterly report' }] },
    { type: 'table', content: [
      row(header('Category', { rowspan: 2 }), header('Quarter', { colspan: 2 })),
      row(header('Q1'), header('Q2')),
      row(data('Revenue', { rowspan: 2 }), data('10'), data('20')),
      row(data('Consolidated', { colspan: 2 })),
    ] },
  ] }
  function measure(host) {
    const table = host.querySelector('table')
    const [[category, quarter], [q1,q2], [revenue], [consolidated]] = Array.from(table.rows, row => Array.from(row.cells))
    function spans(el) { return [el.colSpan, el.rowSpan] }
    function rect(el) { return el.getBoundingClientRect() }
    function aligned(a, b) { return Math.abs(a - b) <= 2 }
    return {
      rowCount: table.rows.length,
      heading: host.querySelector('h2')?.textContent,
      spans: [spans(category), spans(quarter), spans(revenue), spans(consolidated)],
      geometry: aligned(rect(quarter).left, rect(q1).left) && aligned(rect(quarter).right, rect(q2).right)
        && aligned(rect(category).bottom, rect(q1).bottom) && rect(category).height > rect(q1).height
        && aligned(rect(revenue).bottom, rect(consolidated).bottom) && rect(revenue).height > rect(consolidated).height,
    }
  }
  const example = document.createElement('article')
  example.innerHTML = window.__mdocsPdf.renderDocPresentation(doc).html
  document.body.append(example)
  const share = measure(example)
  const shareWrapped = !!example.querySelector('.shared-table-scroll')
  example.remove()
  const staticHtml = window.__mdocsPdf.renderDocHTML(doc)
  const pending = window.__mdocsPdf.htmlToPdf('<title>Quarterly report</title><style>table{width:100%}td,th{border:1px solid;}</style><article>' + staticHtml + '</article>')
  const capture = document.querySelector('.mdoc-export-root')
  const pdfLayout = measure(capture)
  const pdfWrapped = !!capture.querySelector('.shared-table-scroll')
  const pdf = await pending
  return { share, shareWrapped, pdfLayout, pdfWrapped, pdfType: pdf.type, pdfSize: pdf.size }
})()`)
console.log('Merged-cell layout:', JSON.stringify(mergedGrid))
for (const [name, measured] of [['public share', mergedGrid.share], ['PDF', mergedGrid.pdfLayout]]) {
  if (measured.rowCount !== 4 || measured.heading !== 'Quarterly report') failures.push(name + ' lost a table row or surrounding heading')
  if (JSON.stringify(measured.spans) !== '[[1,2],[2,1],[1,2],[2,1]]' || !measured.geometry) failures.push(name + ' reflowed merged cells into the wrong table grid')
}
if (!mergedGrid.shareWrapped || mergedGrid.pdfWrapped) failures.push('live-only table scroll wrapper leaked into PDF or was absent in share')
if (mergedGrid.pdfType !== 'application/pdf' || mergedGrid.pdfSize < 500) failures.push('merged table did not finish exporting a PDF')

try {
  // A print preview viewport is constrained to the page's printable width.
  await send('Emulation.setDeviceMetricsOverride', {
    width: 720, height: 980, deviceScaleFactor: 1, mobile: false,
  }, sessionId)
  const printUrl = 'http://127.0.0.1:' + port + '/print'
  await send('Page.navigate', { url: printUrl }, sessionId)
  let printLoaded = false
  for (let attempt = 0; attempt < 30; attempt++) {
    printLoaded = await evaluate("document.title === 'Quarterly print review' && !!document.querySelector('article')")
    if (printLoaded) break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  if (!printLoaded) throw new Error('Chrome did not load the standalone print fixture')

  // Ordinary standalone HTML should still allow horizontal scrolling for code.
  const screen = await evaluate(`(() => {
    const code = document.querySelector('pre')
    return { codeOverflow: getComputedStyle(code).overflowX, scrolls: code.scrollWidth > code.clientWidth }
  })()`)
  await send('Emulation.setEmulatedMedia', { media: 'print' }, sessionId)
  const printLayout = await evaluate(`(() => {
    const article = document.querySelector('article')
    const code = article.querySelector('pre')
    const table = article.querySelector('table')
    const column = table.rows[1].cells[1]
    const prose = article.querySelector(':scope > p')
    const box = article.getBoundingClientRect()
    const fits = (element) => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const lines = Array.from(range.getClientRects())
      return lines.length > 0 && lines.every(line => line.left >= box.left - 1 && line.right <= box.right + 1)
    }
    return {
      heading: article.querySelector('h1').textContent,
      codeFits: fits(code.querySelector('code')),
      statusFits: fits(column.querySelector('p')),
      tableFits: table.getBoundingClientRect().right <= box.right + 1,
      proseFits: fits(prose),
    }
  })()`)
  const { data: printed } = await send('Page.printToPDF', {
    printBackground: true, displayHeaderFooter: false, paperWidth: 8.27, paperHeight: 11.69,
    marginTop: 0.39, marginBottom: 0.39, marginLeft: 0.39, marginRight: 0.39,
  }, sessionId)
  const printOutput = process.env.MDOCS_PDF_OUTPUT_DIR || join(process.cwd(), '.tmp')
  await mkdir(printOutput, { recursive: true })
  const printedPath = join(printOutput, '.tmp-native-print.pdf')
  const printedPdf = Buffer.from(printed, 'base64')
  await writeFile(printedPath, printedPdf)
  console.log('Native Print:', JSON.stringify({ screen, printLayout, bytes: printedPdf.length, printedPath }))
  if (screen.codeOverflow !== 'auto' || !screen.scrolls) failures.push('normal HTML lost horizontal code scrolling')
  if (printLayout.heading !== 'Quarterly print review') failures.push('Print lost the document title')
  if (!printLayout.codeFits || !printLayout.proseFits || !printLayout.statusFits || !printLayout.tableFits) failures.push('native Print clips content at the paper edge')
  if (printedPdf.subarray(0, 5).toString() !== '%PDF-' || printedPdf.length < 1000) failures.push('Chromium native Print did not produce a PDF')
} catch (error) {
  failures.push('native Print verification failed: ' + error.message)
}

ws.close()
chrome.kill()
server.close()
// Chrome holds its profile lock for a moment after the kill; a leftover temp
// directory is not a failure of the verification.
const closed = new Promise((resolve) => chrome.once('exit', resolve))
await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 3000))])
await rm(WORK, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => undefined)

if (failures.length) {
  console.error('FAILED:\n- ' + failures.join('\n- '))
  process.exit(1)
}
console.log('PDF export verified in Chrome: ' + report.pages + ' pages, ' + report.size + ' bytes, ' + report.elapsed + 'ms')
process.exit(0)
