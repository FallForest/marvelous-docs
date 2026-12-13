/**
 * Verifies mdocs against real Fastify routes and a disposable database.
 * From the repository root:
 *   pnpm --filter @marvelous-docs/cli build
 *   pnpm --filter @marvelous-docs/server exec node --import tsx ../../scripts/verify/verify-mdocs.mjs
 * Pass --api-only to verify the REST contract without a built CLI.
 * Neither this script nor its child processes need a real server or credentials.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdtemp, readFile, readdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const repository = new URL('../../', import.meta.url)
const server = new URL('apps/server/', repository)
const requireServer = createRequire(new URL('package.json', server))
const Fastify = requireServer('fastify')
const jwt = requireServer('@fastify/jwt')
const { PGlite } = requireServer('@electric-sql/pglite')
const { PGLiteSocketServer } = requireServer('@electric-sql/pglite-socket')
const run = promisify(execFile)
const cliEntry = fileURLToPath(new URL('packages/cli/dist/index.js', repository))
const example = fileURLToPath(new URL('docs/examples/mdocs/project-weekly-review.md', repository))
const composeExample = fileURLToPath(new URL('docs/examples/mdocs/rollout-decision.json', repository))

const email = 'mdocs-fixture@example.test'
const password = randomUUID()
const workspace = randomUUID()
const user = randomUUID()
const docs = '/documents'
const app = Fastify({ logger: false })
const db = new PGlite()
const socket = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 4 })
let pool
let rooms
let work
let socketStarted = false
let token = ''
let fixtureLostAck

const paragraph = (value) => ({ type: 'paragraph', content: [{ type: 'text', text: value }] })
const cell = (type, value, attrs) => ({ type, ...(attrs ? { attrs } : {}), content: [paragraph(value)] })
const row = (...content) => ({ type: 'tableRow', content })
const envelope = (...content) => ({ schemaVersion: 1, doc: { type: 'doc', content } })
const table = (body) => body.doc.content.filter(node => node.type === 'table')
const byId = (rows, id) => rows.find(entry => entry.id === id)

async function request(method, path, { payload, code = 200, auth = true } = {}) {
  const response = await app.inject({
    method, url: '/api/v1' + path,
    ...(auth && token ? { headers: { authorization: 'Bearer ' + token } } : {}),
    ...(payload === undefined ? {} : { payload }),
  })
  assert.equal(response.statusCode, code, method + ' ' + path.replace(/\/shared\/[^/]+$/, '/shared/[fixture token]') + ' returned ' + response.statusCode)
  return response.json()
}

async function verifyApi() {
  assert.equal((await request('GET', docs, { code: 401, auth: false })).error.code, 'UNAUTHENTICATED')
  const auth = await request('POST', '/auth/login', { payload: { email, password }, auth: false })
  assert.equal(auth.user.id, user)
  assert.ok(auth.token)
  token = auth.token
  assert.equal((await request('GET', '/me')).user.id, user)

  const folder = (await request('POST', docs, { code: 201, payload: { title: 'Fixture folder', kind: 'folder' } })).document
  const native = envelope(paragraph('Synthetic paritymarker'), {
    type: 'table',
    content: [
      row(cell('tableHeader', 'Quarter summary', { colspan: 2, rowspan: 1, colwidth: [180, 120] })),
      row(cell('tableHeader', 'Metric'), cell('tableHeader', 'Value')),
      row(cell('tableCell', 'Resolved tasks', { rowspan: 2 }), cell('tableCell', '12')),
      row(cell('tableCell', '13')),
    ],
  })
  const d = (await request('POST', docs, { code: 201, payload: { title: 'Native table', parentId: folder.id, content: native } })).document
  const id = docs + '/' + d.id
  const listed = byId((await request('GET', docs)).documents, d.id)
  assert.equal(listed.parentId, folder.id)
  assert.equal(Object.hasOwn(listed, 'content'), false, 'list is a summary, not a rich document')
  assert.deepEqual((await request('GET', id + '?visit=1')).document.content, native)
  assert.equal((await request('GET', id + '/version')).version, d.version)
  assert.ok(byId((await request('GET', docs + '/recent')).documents, d.id))
  assert.ok(byId((await request('GET', docs + '/search?q=paritymarker&scope=content')).results, d.id))
  await request('PUT', id + '/favorite', { payload: { favorite: true } })
  assert.ok(byId((await request('GET', docs + '/favorites')).documents, d.id))
  await request('PUT', id + '/favorite', { payload: { favorite: false } })

  const saved = (await request('PUT', id, {
    payload: { expectedVersion: d.version, title: 'Moved and revised', parentId: null, content: envelope(paragraph('Version two')) },
  })).document
  assert.equal(saved.parentId, null)
  const stale = await request('PUT', id, { code: 409, payload: { expectedVersion: d.version, title: 'Not saved' } })
  assert.equal(stale.error.code, 'VERSION_CONFLICT')
  const version = (await request('GET', id + '/versions')).versions[0]
  assert.ok(version?.id)
  assert.deepEqual((await request('GET', id + '/versions/' + version.id)).version.content, native)
  assert.ok((await request('GET', id + '/history')).items.some(item => item.versionId === version.id))
  assert.ok((await request('GET', id + '/activity')).activity.some(item => item.action === 'move'))
  const restored = (await request('POST', id + '/versions/' + version.id + '/restore', {
    payload: { expectedVersion: saved.version },
  })).document
  assert.deepEqual(restored.content, native)

  const json = await request('GET', id + '/export?format=json')
  assert.deepEqual(JSON.parse(json.content), native, 'JSON export must preserve native table spans and widths')
  const html = await request('GET', id + '/export?format=html')
  const render = await request('POST', '/markdown/render-html', { payload: { title: restored.title, content: native } })
  for (const result of [html.content, render.html]) {
    assert.match(result, /<th colspan="2"><p>Quarter summary<\/p><\/th>/)
    assert.match(result, /<td rowspan="2"><p>Resolved tasks<\/p><\/td>/)
  }
  const md = (await request('GET', id + '/export?format=markdown')).content
  assert.match(md, /\|\s+Quarter summary/)
  const reparsed = (await request('POST', '/markdown/convert', { payload: { markdown: md } })).content
  assert.ok(table(reparsed).length > 0)
  assert.notEqual(table(reparsed)[0]?.content[0]?.content[0]?.attrs?.colspan, 2, 'GFM tables cannot represent native merges')
  console.log('REST native-table JSON preserves cell attrs; HTML preserves spans; Markdown does not carry merges')

  const imported = (await request('POST', docs + '/import', {
    code: 201, payload: { format: 'markdown', markdown: '# Fixture\n\n| Name | Status |\n| --- | --- |\n| Sample | Ready |\n' },
  })).document
  assert.equal(imported.title, 'Fixture')
  assert.equal(table(imported.content)[0].content[0].content[0].type, 'tableHeader')
  const copied = (await request('POST', id + '/duplicate', { code: 201, payload: { parentId: folder.id } })).document
  assert.deepEqual(copied.content, native)

  const comments = id + '/comments'
  const thread = (await request('POST', comments, { code: 201, payload: { body: 'Fixture discussion' } })).comment
  const reply = (await request('POST', comments, { code: 201, payload: { body: 'Fixture reply', parentId: thread.id } })).comment
  assert.equal(reply.parentId, thread.id)
  await request('PATCH', comments + '/' + thread.id, { payload: { status: 'resolved' } })
  assert.equal(byId((await request('GET', comments)).comments, thread.id).status, 'resolved')
  await request('DELETE', comments + '/' + reply.id)
  assert.ok(byId((await request('GET', comments)).comments, reply.id).deletedAt)

  const acl = await request('GET', id + '/acl')
  assert.ok(acl.permissions.some(p => p.userId === user && p.role === 'owner'))
  await request('PUT', id + '/acl', { payload: { userId: user, role: 'owner', restricted: false } })
  const link = (await request('POST', id + '/share-link', { code: 201, payload: { permission: 'viewer', expiresInDays: 1 } })).shareLink
  assert.equal((await request('GET', '/shared/' + link.token, { auth: false })).document.id, d.id)
  assert.equal(Object.hasOwn(byId((await request('GET', id + '/share-link')).shareLinks, link.id), 'token'), false)
  await request('DELETE', id + '/share-link/' + link.id)

  const copyPath = docs + '/' + copied.id
  await request('DELETE', copyPath)
  assert.ok(byId((await request('GET', docs + '/trash')).documents, copied.id)?.expiresAt)
  await request('POST', copyPath + '/restore')
  assert.equal((await request('GET', copyPath)).document.parentId, folder.id)
  await request('DELETE', copyPath)
  await request('DELETE', copyPath + '/permanent')
  await request('GET', copyPath, { code: 404 })
  console.log('REST OK: auth, documents/folders, move, read/search/recent, favorites, history/conflict, comments, sharing, formats, trash and restore/purge')
}

async function verifyCli(origin) {
  work = await mkdtemp(join(tmpdir(), 'mdocs-verify-'))
  const env = {
    ...process.env, MDOCS_CONFIG_DIR: work, MDOCS_SERVER: origin, MDOCS_PASSWORD: password,
    MDOCS_NO_UPDATE_CHECK: '1', NODE_USE_ENV_PROXY: '0', NO_PROXY: '127.0.0.1,localhost',
  }
  delete env.MDOCS_TOKEN
  delete env.MDOCS_PROFILE
  delete env.NODE_OPTIONS
  const invoke = async (args, code = 0, overrides = {}) => {
    const result = await run(process.execPath, [cliEntry, '--json', ...args], {
      env: { ...env, ...overrides }, timeout: 25_000, windowsHide: true,
    }).then(value => ({ ...value, code: 0 }), error => error)
    assert.equal(result.code, code, args.slice(0, 2).join(' ') + ' exited unexpectedly: ' + (result.stderr || result.message || ''))
    return result.stdout
  }
  const cli = async (...args) => JSON.parse(await invoke(args))
  const data = async (...args) => {
    const response = await cli(...args)
    assert.equal(response.ok, true, args[0])
    return response.data
  }
  assert.equal((await data('login', '--email', email)).user.id, user)
  assert.equal((await data('whoami')).user.id, user)
  const folder = (await data('mkdir', 'CLI verification')).document
  const report = (await data('create', '--title', 'Weekly project review', '--markdown', example, '--parent', folder.id)).document
  const read = await cli('read', report.id)
  assert.equal(read.parentId, folder.id)
  assert.ok(table(read.content).length >= 1, 'the review example becomes an editable native table')
  assert.ok(read.content.doc.content.some(node => node.type === 'heading'), 'the example retains sections')
  assert.ok(read.content.doc.content.some(node => node.type === 'taskList'), 'the example retains checkboxes')
  assert.ok(byId((await data('list', '--folder', folder.id)).documents, report.id))
  assert.equal(byId((await data('list', '--recent')).documents, report.id), undefined)
  await cli('read', report.id, '--visit')
  assert.ok(byId((await data('list', '--recent')).documents, report.id), 'read --visit explicitly records a recent view')

  console.log('CLI Markdown example OK: headings, editable table and checkboxes')

  const append = join(work, 'append-table.json')
  const plan = JSON.parse(await readFile(composeExample, 'utf8'))
  const countBeforePreview = (await data('list', '--folder', folder.id)).documents.length
  const previewPlan = await cli('compose', '--input', composeExample, '--dry-run')
  assert.ok(table(previewPlan.content).length >= 1)
  assert.match(await invoke(['compose', '--input', composeExample, '--preview', '-']), /<table>/)
  assert.equal((await data('list', '--folder', folder.id)).documents.length, countBeforePreview, 'dry run and preview never create documents')
  const column = plan.sections.find(section => section.table).table.columns[0]
  await writeFile(append, JSON.stringify({ columns: ['Item', 'Ready', 'Count'], rows: [['Follow-up', true, 3]] }), 'utf8')
  const composed = (await data('compose', '--input', composeExample, '--parent', folder.id)).document
  assert.equal(composed.parentId, folder.id)
  assert.equal(composed.title, plan.title)
  const nativeHeading = table((await cli('read', composed.id)).content)[0].content[0].content[0]
  assert.equal(nativeHeading.type, 'tableHeader')
  assert.ok(nativeHeading.content[0].content.some(node => node.text === column), 'native header retains Unicode text')
  const updated = (await data('update', composed.id, '--expected-version', String(composed.version), '--append-table-data', append)).document
  const reread = await cli('read', composed.id)
  assert.equal(table(reread.content).length, 2)
  assert.equal(table(reread.content)[1].content[1].content[0].type, 'tableCell')
  await invoke(['update', composed.id, '--expected-version', String(composed.version), '--title', 'Should not overwrite'], 5)
  assert.equal((await cli('read', composed.id)).title, composed.title)
  assert.deepEqual(await cli('export', composed.id, '--format', 'json'), reread.content)
  assert.match(await invoke(['export', composed.id, '--format', 'html']), /<table>[\s\S]*Follow-up/)
  assert.ok((await invoke(['export', composed.id, '--format', 'markdown'])).includes(column))
  const addedCells = table(reread.content)[1].content[1].content.map(cell => cell.content[0].content[0].text)
  assert.deepEqual(addedCells, ['Follow-up', 'true', '3'])
  assert.equal(table(reread.content)[1].content[1].content[2].content[0].attrs?.textAlign, 'right')
  assert.ok(nativeHeading.content[0].content[0].marks.some(mark => mark.type === 'bold'))
  const edited = (await data('table', 'set', composed.id, '--table', '2', '--row', '2', '--column', '1',
    '--value', 'Completed follow-up', '--expected-version', String(updated.version))).document
  const editedBody = (await cli('read', composed.id)).content
  assert.equal(table(editedBody)[1].content[1].content[0].content[0].content[0].text, 'Completed follow-up')
  assert.equal(table(editedBody)[1].content[1].content[2].content[0].attrs.textAlign, 'right', 'cell update preserves formatting in other cells')
  assert.deepEqual(table(editedBody)[0], table(reread.content)[0], 'cell update preserves the other table')
  const snapshot = (await data('versions', 'list', composed.id)).versions[0]
  assert.equal(table((await data('versions', 'show', composed.id, snapshot.id)).version.content).length, 1)
  const beforeAppend = (await data('versions', 'restore', composed.id, snapshot.id, '--expected-version', String(edited.version))).document
  assert.equal(table(beforeAppend.content).length, 1)
  const versionPage = await data('versions', 'list', composed.id, '--limit', '1')
  assert.equal(versionPage.versions.length, 1)
  assert.ok(versionPage.nextCursor)
  const nextVersion = await data('versions', 'list', composed.id, '--limit', '1', '--cursor', String(versionPage.nextCursor))
  assert.notEqual(nextVersion.versions[0].id, versionPage.versions[0].id)
  const historyPage = await data('history', composed.id, '--limit', '1')
  assert.equal(historyPage.items.length, 1)
  assert.ok(historyPage.nextCursor)
  const nextHistory = await data('history', composed.id, '--limit', '1', '--cursor', historyPage.nextCursor)
  assert.notEqual(nextHistory.items[0].id, historyPage.items[0].id)
  const comment = (await data('comments', 'add', report.id, '--body', 'Fixture CLI discussion')).comment
  await data('comments', 'edit', report.id, comment.id, '--body', 'Revised CLI discussion')
  assert.equal(byId((await data('comments', 'list', report.id)).comments, comment.id).body, 'Revised CLI discussion')
  await data('comments', 'resolve', report.id, comment.id)
  assert.equal(byId((await data('comments', 'list', report.id)).comments, comment.id).status, 'resolved')
  await data('comments', 'remove', report.id, comment.id, '--yes')
  assert.ok(byId((await data('comments', 'list', report.id)).comments, comment.id).deletedAt)
  assert.ok((await data('share', 'list', report.id)).permissions.some(entry => entry.userId === user))
  const publicLink = (await data('links', 'create', report.id, '--days', '3', '--yes')).shareLink
  const metadata = byId((await data('links', 'list', report.id)).shareLinks, publicLink.id)
  assert.ok(metadata)
  assert.equal(Object.hasOwn(metadata, 'token'), false)
  assert.equal((await request('GET', '/shared/' + publicLink.token, { auth: false })).document.id, report.id)
  await data('links', 'revoke', report.id, publicLink.id, '--yes')
  await request('GET', '/shared/' + publicLink.token, { code: 404, auth: false })
  const copied = (await data('duplicate', composed.id)).document
  assert.equal(copied.parentId, folder.id)
  const moved = (await data('update', copied.id, '--expected-version', String(copied.version), '--parent', 'root')).document
  assert.equal(moved.parentId, null)
  await data('favorite', copied.id, '--on')
  assert.ok(byId((await data('list', '--favorites')).documents, copied.id))
  await data('trash', copied.id)
  assert.ok(byId((await data('list', '--trash')).documents, copied.id))
  await data('restore', copied.id)
  assert.equal((await cli('read', copied.id)).parentId, null)
  await data('trash', copied.id)
  await data('purge', copied.id, '--yes')
  await invoke(['read', copied.id], 6)
  console.log('CLI OK: login, folder, example import, compose/append/table edit, version conflict/restore/history, exports, comments, public links and ACL, favorites, move and trash lifecycle')
  await verifyBatch(folder.id, { invoke, cli, data })
  await verifyBlocks(folder.id, { invoke, cli, data })
  await verifyTableAppendRows(folder.id, { invoke, cli, data })
  await verifyTextEncoding(folder.id, { invoke, cli, data })
}




async function verifyTextEncoding(folderId, { invoke, cli, data }) {
  const file = join(work, 'encoding-fixture.md')
  const validDoc = (await data('create', '--title', 'Encoding regression fixture', '--parent', folderId)).document
  const before = await cli('read', validDoc.id)
  const count = (await data('list', '--folder', folderId)).documents.length

  // Chinese text saved using the traditional Windows code page, not UTF-8.
  const gbk = Buffer.from([0x23, 0x20, 0xc4, 0xe3, 0xba, 0xc3, 0x0d, 0x0a])
  await writeFile(file, gbk)
  await invoke(['import', file, '--parent', folderId], 2)
  await invoke(['update', validDoc.id, '--expected-version', String(before.version), '--markdown', file], 2)
  assert.deepEqual(await cli('read', validDoc.id), before)
  assert.equal((await data('list', '--folder', folderId)).documents.length, count)

  // Legacy PowerShell's UTF-16LE output; no guess or silent byte replacement.
  await writeFile(file, Buffer.from('\uFEFF# \u6587\u6863\r\n', 'utf16le'))
  await invoke(['create', '--title', 'Do not create', '--markdown', file, '--parent', folderId], 2)
  assert.equal((await data('list', '--folder', folderId)).documents.length, count)

  await writeFile(file, '\uFEFF# \u4FDD\u5B58\u6B63\u786E\u7684\u4E2D\u6587\r\n\r\n- [x] \u6838\u5BF9\u5B8C\u6210\r\n', 'utf8')
  const saved = (await data('update', validDoc.id, '--expected-version', String(before.version), '--markdown', file)).document
  const blocks = saved.content.doc.content
  assert.equal(saved.version, before.version + 1)
  assert.equal(blocks[0].content[0].text, '\u4FDD\u5B58\u6B63\u786E\u7684\u4E2D\u6587')
  assert.equal(blocks[1].content[0].attrs.checked, true)
  console.log('CLI text encoding OK: legacy Chinese/UTF-16 input refused before writes; BOM/CRLF UTF-8 survives real updates')
}

async function verifyTableAppendRows(folderId, { invoke, cli, data }) {
  const independent = { type: 'table', content: [
    row(cell('tableHeader', 'Keep separate')),
    row(cell('tableCell', 'Still unchanged')),
  ] }
  const target = { type: 'table', content: [
    row(cell('tableHeader', 'Month', { colwidth: [150] }), cell('tableHeader', 'Orders'), cell('tableHeader', 'Ready')),
    row(cell('tableCell', 'Prior', { colwidth: [150] }), {
      type: 'tableCell', attrs: { colwidth: [96] },
      content: [{ type: 'paragraph', attrs: { textAlign: 'right' }, content: [{ type: 'text', text: '21', marks: [{ type: 'bold' }] }] }],
    }, cell('tableCell', 'false')),
  ] }
  const tail = paragraph('Read next')
  const original = envelope(paragraph('Document introduction'), independent, target, tail)
  const { document } = await request('POST', docs, { code: 201,
    payload: { title: 'Append data to the selected existing table', parentId: folderId, content: original } })
  const file = join(work, 'table-new-rows.json')
  const args = ['table', 'append-rows', document.id, '--table', '2', '--input', file, '--expected-version', String(document.version)]
  for (const invalid of [{ rows: [['\u5341\u6708', 24]] }, { rows: [['\u5341\u6708', 24, null]] }]) {
    await writeFile(file, JSON.stringify(invalid), 'utf8')
    await invoke(args, 2)
    assert.deepEqual((await cli('read', document.id)).content, original)
  }
  await writeFile(file, JSON.stringify({ rows: [['\u5341\u6708', 24, true], ['\u5341\u4E00\u6708', 26.5, false]] }), 'utf8')
  assert.deepEqual(await data(...args), {
    id: document.id, version: document.version + 1, table: 2, addedRows: 2, totalRows: 4,
  })
  const updated = await cli('read', document.id)
  assert.equal(updated.version, document.version + 1)
  assert.equal(updated.title, document.title)
  assert.equal(updated.parentId, folderId)
  assert.equal(table(updated.content).length, 2, 'do not add a third table')
  const [lead, before, actual, end] = updated.content.doc.content
  assert.deepEqual([lead, before, end], [original.doc.content[0], independent, tail])
  assert.deepEqual(actual.content.slice(0, 2), target.content)
  for (const [offset, expected] of [['\u5341\u6708', '24', 'true'], ['\u5341\u4E00\u6708', '26.5', 'false']].entries()) {
    const appended = actual.content[offset + 2].content
    assert.deepEqual(appended.map(cell => cell.content[0].content[0].text), expected)
    assert.deepEqual(appended[0].attrs.colwidth, [150])
    assert.deepEqual(appended[1].attrs.colwidth, [96])
    assert.equal(appended[1].content[0].attrs.textAlign, 'right')
    assert.equal(appended[1].content[0].content[0].marks, undefined)
  }
  await invoke(args, 5)
  assert.deepEqual(await cli('read', document.id), updated)

  const merged = envelope({ type: 'table', content: [
    row(cell('tableHeader', 'Merged heading', { colspan: 3, rowspan: 1, colwidth: [150, 96, 100] })),
    ...target.content,
  ] })
  const mergedDoc = (await request('POST', docs, { code: 201, payload: { content: merged } })).document
  await invoke(['table', 'append-rows', mergedDoc.id, '--table', '1', '--input', file, '--expected-version', String(mergedDoc.version)], 2)
  assert.deepEqual((await cli('read', mergedDoc.id)).content, merged)
  console.log('CLI table rows OK: appends into the selected second table, UTF-8 and typed cells, widths/alignment stable, invalid/merged/stale input unchanged')
}

async function verifyBlocks(folderId, { invoke, cli, data }) {
  const styledTable = {
    type: 'table',
    content: [
      row(cell('tableHeader', 'Merged heading', { colspan: 2, rowspan: 1, colwidth: [180, 120] })),
      row(cell('tableCell', 'Metric'), cell('tableCell', '793')),
    ],
  }
  const heading = { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '\u4F1A\u8BAE\u67B6\u6784' }] }
  const untouched = { type: 'paragraph', content: [{ type: 'text', text: 'Untouched emphasis', marks: [{ type: 'italic' }] }] }
  const source = envelope(heading, paragraph('Old checkpoint'), styledTable, untouched)
  const { document } = await request('POST', docs, { code: 201,
    payload: { title: 'Range edit fixture', parentId: folderId, content: source } })
  const page = await data('blocks', 'list', document.id, '--limit', '2')
  assert.equal(page.version, document.version)
  assert.equal(page.totalBlocks, 4)
  assert.equal(page.nextStart, 3)
  assert.deepEqual(page.blocks.map(block => [block.index, block.type, block.level, block.preview]), [
    [1, 'heading', 2, '\u4F1A\u8BAE\u67B6\u6784'], [2, 'paragraph', undefined, 'Old checkpoint'],
  ])
  const second = await data('blocks', 'list', document.id, '--start', String(page.nextStart))
  assert.equal(second.version, page.version)
  assert.equal(second.nextStart, null)
  assert.deepEqual(second.blocks.map(block => block.type), ['table', 'paragraph'])
  assert.equal(byId((await data('list', '--recent')).documents, document.id), undefined)

  const markdownFile = join(work, 'blocks-fragment.md')
  const nativeFile = join(work, 'blocks-fragment.json')
  await writeFile(markdownFile, 'Checkpoint accepted.\n\n- [x] Preserve native table\n- [ ] Verify neighboring marks', 'utf8')
  const markdownArgs = ['blocks', 'replace', document.id, '--start', '2', '--expected-version', String(page.version), '--markdown', markdownFile]
  const replacement = await data(...markdownArgs)
  assert.equal(replacement.version, document.version + 1)
  assert.deepEqual(replacement.replaced, { start: 2, end: 2 })
  assert.equal(replacement.insertedBlocks, 2)
  const afterMarkdown = await cli('read', document.id)
  const after = afterMarkdown.content.doc.content
  assert.deepEqual([after[0], after[3], after[4]], [heading, styledTable, untouched])
  assert.deepEqual(after[2].content.map(item => item.attrs.checked), [true, false])
  assert.equal(afterMarkdown.parentId, folderId)
  assert.equal(afterMarkdown.title, document.title)
  await invoke(markdownArgs, 5)
  assert.deepEqual(await cli('read', document.id), afterMarkdown)

  const nativeArgs = ['blocks', 'replace', document.id, '--start', '2', '--end', '3', '--expected-version',
    String(afterMarkdown.version), '--input', nativeFile]
  await writeFile(nativeFile, JSON.stringify(envelope({ type: 'unsupportedFixtureType' })), 'utf8')
  await invoke(nativeArgs, 2)
  const badRange = nativeArgs.map((arg, n) => nativeArgs[n - 1] === '--end' ? '100' : arg)
  await invoke(badRange, 2)
  assert.deepEqual(await cli('read', document.id), afterMarkdown)

  const typed = envelope({ type: 'paragraph', content: [{ type: 'text', text: '\u52A8\u4F5C\u5DF2\u66F4\u65B0', marks: [{ type: 'bold' }] }] })
  await writeFile(nativeFile, JSON.stringify(typed), 'utf8')
  const native = await data(...nativeArgs)
  assert.equal(native.version, afterMarkdown.version + 1)
  assert.deepEqual(native.replaced, { start: 2, end: 3 })
  assert.equal(native.insertedBlocks, 1)
  assert.deepEqual((await cli('read', document.id)).content, envelope(heading, typed.doc.content[0], styledTable, untouched))
  console.log('CLI blocks OK: paged outline without visit, Markdown and native range edits, merged table/marks preserved, stale/invalid inputs unchanged')
}

async function verifyBatch(folderId, { invoke, cli, data }) {
  const create = async title => (await data('create', '--title', title, '--parent', folderId)).document
  const first = await create('Batch fixture first')
  const stale = await create('Batch fixture stale')
  const last = await create('Batch fixture last')
  const outside = await create('Batch fixture outside plan')
  const newer = (await data('update', stale.id, '--expected-version', String(stale.version), '--title', 'Newer independent edit')).document
  const file = join(work, 'batch-update.json')
  const payload = envelope(paragraph('Native batch text'), {
    type: 'table', content: [row(cell('tableHeader', 'Progress')), row(cell('tableCell', 'Ready'))],
  })
  const firstUpdate = { id: first.id, expectedVersion: first.version, title: 'Updated by batch' }
  const staleUpdate = { id: stale.id, expectedVersion: stale.version, title: 'Never overwrite the newer edit' }
  const lastUpdate = { id: last.id, expectedVersion: last.version, parentId: null, content: payload }
  const plan = [firstUpdate, staleUpdate, lastUpdate]
  const savePlan = updates => writeFile(file, JSON.stringify({ updates }), 'utf8')
  const readAll = () => Promise.all([first.id, stale.id, last.id, outside.id].map(id => cli('read', id)))
  const before = await readAll()
  assert.equal(before[1].version, newer.version)
  assert.equal(before[1].title, newer.title)

  await savePlan(plan)
  const scratchProfile = join(work, 'offline-profile-must-not-exist')
  const dryRun = JSON.parse(await invoke(['batch', 'update', '--input', file], 0, {
    MDOCS_SERVER: '', MDOCS_PASSWORD: '', MDOCS_CONFIG_DIR: scratchProfile,
  }))
  assert.equal(dryRun.ok, true)
  assert.equal(dryRun.data.mode, 'dry-run')
  assert.deepEqual(dryRun.data.results.map(entry => [entry.id, entry.status]), plan.map(entry => [entry.id, 'planned']))
  await assert.rejects(access(scratchProfile), { code: 'ENOENT' })
  assert.deepEqual(await readAll(), before, 'default offline dry-run does not write even when the parent test has a real server')

  const invalid = [
    [firstUpdate, { ...lastUpdate, expectedVersion: String(last.version) }],
    [firstUpdate, { ...firstUpdate, id: first.id.toUpperCase() }],
    [firstUpdate, { ...lastUpdate, content: envelope({ type: 'table', content: [row(paragraph('Expected a native table cell here'))] }) }],
  ]
  for (const planThatMustFail of invalid) {
    await savePlan(planThatMustFail)
    await invoke(['batch', 'update', '--input', file, '--apply'], 2)
    assert.deepEqual(await readAll(), before, 'invalid/duplicate input after a valid item must not write any document')
  }

  await savePlan(plan)
  const applied = JSON.parse(await invoke(['batch', 'update', '--input', file, '--apply'], 5))
  assert.equal(applied.ok, false)
  assert.equal(applied.data.mode, 'apply')
  assert.equal(applied.data.atomic, false)
  assert.deepEqual(applied.data.results.map(entry => [entry.id, entry.status]), [
    [first.id, 'updated'], [stale.id, 'conflict'], [last.id, 'updated'],
  ])
  assert.equal(applied.data.results[1].exitCode, 5)
  const [updatedFirst, unchangedStale, updatedLast, unchangedOutside] = await readAll()
  assert.equal(updatedFirst.title, firstUpdate.title)
  assert.equal(updatedFirst.version, first.version + 1)
  assert.deepEqual(updatedFirst.content, before[0].content, 'title-only update must keep its existing body')
  assert.deepEqual(unchangedStale, before[1], 'a stale item must not overwrite its more recent change')
  assert.deepEqual(updatedLast.content, payload)
  assert.equal(updatedLast.parentId, null)
  assert.equal(updatedLast.version, last.version + 1)
  assert.deepEqual(unchangedOutside, before[3])
  const firstAfterLoss = { id: first.id, expectedVersion: updatedFirst.version, title: 'Committed before the acknowledgment failed' }
  const mustSkip = { id: outside.id, expectedVersion: unchangedOutside.version, title: 'Never attempted after unknown result' }
  await savePlan([firstAfterLoss, mustSkip])
  const fault = { id: first.id, puts: 0, changedReplies: 0 }
  fixtureLostAck = fault
  let afterLoss
  try { afterLoss = JSON.parse(await invoke(['batch', 'update', '--input', file, '--apply'], 3)) }
  finally { fixtureLostAck = undefined }
  assert.deepEqual(afterLoss.data.results.map(entry => [entry.id, entry.status]), [
    [first.id, 'unconfirmed'], [outside.id, 'skipped'],
  ])
  const [reconciled, skipped] = await Promise.all([cli('read', first.id), cli('read', outside.id)])
  assert.equal(reconciled.title, firstAfterLoss.title, 'the write actually committed before a failing acknowledgment')
  assert.equal(reconciled.version, updatedFirst.version + 1)
  assert.equal(fault.puts, 1, 'never automatically retry an ambiguous write')
  assert.equal(fault.changedReplies, 1)
  assert.deepEqual(skipped, unchangedOutside, 'no later write after an unknown outcome')
  console.log('CLI batch OK: offline dry-run, invalid plan preflight, partial success around a conflict, native content, and stop on a lost acknowledgment')
}

async function removeScratch(directory) {
  for (const name of ['append-table.json', 'batch-update.json', 'blocks-fragment.md', 'blocks-fragment.json', 'table-new-rows.json', 'encoding-fixture.md', 'config.json']) {
    try { await unlink(join(directory, name)) }
    catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  await rmdir(directory)
}

try {
  const migrations = new URL('migrations/', server)
  for (const name of (await readdir(migrations)).filter(name => name.endsWith('.sql')).sort()) {
    const sql = (await readFile(new URL(name, migrations), 'utf8')).replace(/CREATE EXTENSION[^;]+;/gi, '')
    await db.exec(sql)
  }
  await socket.start()
  socketStarted = true
  const { socketUrl } = await import(new URL('test/socket-url.ts', server).href)
  process.env.DATABASE_URL = socketUrl(socket)
  process.env.JWT_SECRET = randomUUID()
  process.env.NODE_ENV = 'test'
  process.env.UPDATE_MANIFEST_URL = ''
  process.env.UPDATE_AGENT_URL = ''
  const { passwordHash } = await import(new URL('src/core/security.ts', server).href)
  const { fail } = await import(new URL('src/core/http.ts', server).href)
  const { registerRoutes } = await import(new URL('src/routes/index.ts', server).href)
  pool = (await import(new URL('src/core/db.ts', server).href)).pool
  rooms = await import(new URL('src/collaboration/rooms.ts', server).href)
  await db.query('INSERT INTO workspaces(id,name) VALUES ($1,$2)', [workspace, 'CLI fixture'])
  await db.query('INSERT INTO users(id,email,name,password_hash) VALUES ($1,$2,$3,$4)', [user, email, 'CLI fixture admin', await passwordHash(password)])
  await db.query("INSERT INTO memberships(workspace_id,user_id,role) VALUES ($1,$2,'admin')", [workspace, user])
  await app.register(jwt, { secret: process.env.JWT_SECRET })
  async function authenticate(req, reply) {
    try { await req.jwtVerify() }
    catch { return fail(reply, 401, 'UNAUTHENTICATED', 'A valid bearer token is required.') }
  }
  // Model a proxy failure *after* Fastify has committed an ordinary update.
  // The fixture lets us prove the client does not retry or continue blindly.
  app.addHook('onSend', async (request, reply, payload) => {
    const fault = fixtureLostAck
    if (!fault || request.method !== 'PUT' || request.url !== '/api/v1/documents/' + fault.id) return payload
    fault.puts++
    if (reply.statusCode !== 200) return payload
    fault.changedReplies++
    reply.code(503)
    return JSON.stringify({ error: { code: 'FIXTURE_ACK_LOST', message: 'Synthetic proxy failure after write' } })
  })
  registerRoutes(app, { authenticate: { preHandler: authenticate }, rateLimit: () => async () => undefined })
  await app.ready()
  await verifyApi()
  if (!process.argv.includes('--api-only')) {
    await access(cliEntry)
    await access(example)
    await access(composeExample)
    await verifyCli(await app.listen({ host: '127.0.0.1', port: 0 }))
  }
} finally {
  for (const id of rooms?.rooms.keys() ?? []) rooms.evictRoom(id)
  await app.close()
  await pool?.end()
  if (socketStarted) await socket.stop()
  await db.close()
  if (work) await removeScratch(work)
}
