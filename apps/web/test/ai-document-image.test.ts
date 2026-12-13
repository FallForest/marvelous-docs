import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import {
  fetchAiChatAsset,
  loadAiDocumentImageFile,
  loadDocumentImageReferenceFile,
} from '../src/lib/ai/assets.ts'

/**
 * Document insertion must apply the 20 MiB ceiling while the body is still
 * streaming. These tests use synthetic bytes and a mocked fetch only: no
 * provider, no network.
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const pngBytes = (...payload: number[]) => new Uint8Array([...PNG_SIGNATURE, ...payload])
const pngDataUrl = (bytes: Uint8Array) => 'data:image/png;base64,' + Buffer.from(bytes).toString('base64')

/** Replace global fetch for one test and always restore it. */
async function withFetch<T>(mock: typeof fetch, run: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch
  globalThis.fetch = mock
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

/** A body that never reports completion; only cancellation stops it. */
function endlessStream(bytes: Uint8Array, onCancel?: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(bytes)
    },
    cancel() {
      onCancel?.()
    },
  })
}

test('a temporary inline PNG becomes a File with the same bytes and a generated safe name', async () => {
  const bytes = pngBytes(0x11, 0x22, 0x33, 0x44)
  const file = await loadAiDocumentImageFile('', { dataUrl: pngDataUrl(bytes) }, new AbortController().signal)

  assert.equal(file.type, 'image/png')
  assert.equal(file.size, bytes.length)
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes, 'the upload must carry the provider bytes unchanged')
  assert.match(file.name, /^ai-image-[0-9a-z]+\.png$/, 'the name is generated, never taken from the provider')
})

test('a declared MIME that does not match the signature is refused', async () => {
  const bytes = pngBytes(0x01, 0x02)
  const dataUrl = 'data:image/jpeg;base64,' + Buffer.from(bytes).toString('base64')

  await assert.rejects(
    loadAiDocumentImageFile('', { dataUrl }, new AbortController().signal),
    /内联图片与声明格式不一致/,
  )
})

test('an SVG data URL is refused even though it claims to be an image', async () => {
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const dataUrl = 'data:image/svg+xml;base64,' + svg.toString('base64')

  await assert.rejects(
    loadAiDocumentImageFile('', { dataUrl }, new AbortController().signal),
    /内联图片格式无效/,
  )
})

test('an endless asset body is cancelled once it exceeds the 20 MiB ceiling', { timeout: 10_000 }, async () => {
  const chunk = new Uint8Array(5 * 1024 * 1024)
  let cancels = 0
  const mock = (async () => new Response(endlessStream(chunk, () => { cancels += 1 }), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })) as unknown as typeof fetch

  await withFetch(mock, async () => {
    await assert.rejects(
      loadAiDocumentImageFile('token', { assetId: 'asset-1' }, new AbortController().signal),
      /图片超过 20 MB/,
    )
  })

  // 5 MiB per pull: the fifth chunk crosses the limit. Completing at all (rather
  // than hanging on a body that never ends) is itself the assertion.
  assert.equal(cancels, 1, 'the oversized transfer is cancelled, not left draining')
})

test('an advertised Content-Length over the ceiling rejects before reading the body', async () => {
  let cancels = 0
  const mock = (async () => new Response(endlessStream(new Uint8Array(1), () => { cancels += 1 }), {
    status: 200,
    headers: { 'content-type': 'image/png', 'content-length': String(21 * 1024 * 1024) },
  })) as unknown as typeof fetch

  await withFetch(mock, async () => {
    await assert.rejects(
      loadAiDocumentImageFile('token', { assetId: 'asset-1' }, new AbortController().signal),
      /图片超过 20 MB/,
    )
  })
  assert.equal(cancels, 1)
})

test('streaming respects the limit exactly: equal is accepted, one byte over is rejected', async () => {
  const exact = new Uint8Array([1, 2, 3, 4])
  const exactResponse = (async () => new Response(new Blob([exact]).stream(), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })) as unknown as typeof fetch
  const accepted = await withFetch(exactResponse, () => fetchAiChatAsset('t', 'a', undefined, false, 4))
  assert.equal(accepted.size, 4)
  assert.deepEqual(new Uint8Array(await accepted.arrayBuffer()), exact)

  let cancels = 0
  const overResponse = (async () => new Response(endlessStream(new Uint8Array([1, 2, 3, 4, 5]), () => { cancels += 1 }), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })) as unknown as typeof fetch
  await withFetch(overResponse, async () => {
    await assert.rejects(fetchAiChatAsset('t', 'a', undefined, false, 4), /图片超过 20 MB/)
  })
  assert.equal(cancels, 1)
})

test('the remote fallback carries no Authorization header and still validates bytes', async () => {
  const bytes = pngBytes(0x51, 0x52, 0x53)
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const mock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    if (calls.length === 1) return new Response('missing', { status: 404 })
    return new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } })
  }) as unknown as typeof fetch

  const file = await withFetch(mock, () => loadAiDocumentImageFile(
    'secret-token',
    { assetId: 'asset-1', url: 'https://cdn.example.com/generated.png' },
    new AbortController().signal,
  ))

  assert.equal(calls.length, 2)
  const assetHeaders = new Headers(calls[0]?.init?.headers)
  assert.equal(assetHeaders.get('Authorization'), 'Bearer secret-token', 'the stored asset read is authenticated')
  assert.equal(calls[1]?.init?.headers, undefined, 'the provider fallback must not receive the bearer token')
  assert.equal(calls[1]?.init?.credentials, 'omit')
  assert.equal(calls[1]?.init?.referrerPolicy, 'no-referrer')
  assert.equal(file.type, 'image/png')
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes)
})

test('a relative upload path resolves to http://localhost and keeps the PNG bytes', async () => {
  const bytes = pngBytes(0x21, 0x22, 0x23)
  const calls: Array<{ url: string; init?: RequestInit }> = []
  const mock = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return new Response(bytes, { status: 200, headers: { 'content-type': 'image/png' } })
  }) as unknown as typeof fetch

  const file = await withFetch(mock, () => loadDocumentImageReferenceFile(
    '/api/v1/uploads/photo.png',
    new AbortController().signal,
  ))

  assert.equal(calls.length, 1)
  assert.equal(calls[0]?.url, 'http://localhost/api/v1/uploads/photo.png', 'the relative path uses the no-DOM base')
  assert.equal(calls[0]?.init?.credentials, 'omit')
  assert.equal(calls[0]?.init?.referrerPolicy, 'no-referrer')
  assert.equal(new Headers(calls[0]?.init?.headers).get('Authorization'), null, 'a public document image sends no bearer token')
  assert.equal(file.name, '文档图片.png')
  assert.equal(file.type, 'image/png')
  assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes)
})

test('non-raster inline data, unsafe URLs, and empty sources are refused before fetch', async () => {
  let fetches = 0
  const mock = (async () => {
    fetches += 1
    throw new Error('a refused source must never reach fetch')
  }) as unknown as typeof fetch
  const gif = Buffer.from('GIF89a\u0001\u0000\u0001\u0000', 'binary')
  const signal = new AbortController().signal

  await withFetch(mock, async () => {
    await assert.rejects(
      loadDocumentImageReferenceFile('data:image/gif;base64,' + gif.toString('base64'), signal),
      /内联图片格式无效/,
    )
    await assert.rejects(
      loadDocumentImageReferenceFile('javascript:alert(1)', signal),
      /文档图片地址不受支持/,
    )
    await assert.rejects(
      loadDocumentImageReferenceFile('   ', signal),
      /文档图片地址为空/,
    )
  })
  assert.equal(fetches, 0, 'invalid sources are rejected locally')
})

test('an endless reference body is cancelled once it exceeds 8 MiB', { timeout: 10_000 }, async () => {
  const chunk = new Uint8Array(1024 * 1024)
  let cancels = 0
  const mock = (async () => new Response(endlessStream(chunk, () => { cancels += 1 }), {
    status: 200,
    headers: { 'content-type': 'image/png' },
  })) as unknown as typeof fetch

  await withFetch(mock, async () => {
    await assert.rejects(
      loadDocumentImageReferenceFile('http://localhost/api/v1/uploads/endless.png', new AbortController().signal),
      /文档图片超过 8 MiB/,
    )
  })
  assert.equal(cancels, 1, 'the oversized reference transfer is cancelled, not left draining')
})

test('an already-aborted signal stops insertion before any fetch', async () => {
  const controller = new AbortController()
  controller.abort()
  let fetches = 0
  const mock = (async () => {
    fetches += 1
    return new Response(pngBytes(0x01), { status: 200 })
  }) as unknown as typeof fetch

  await withFetch(mock, async () => {
    await assert.rejects(
      loadAiDocumentImageFile('token', { assetId: 'asset-1' }, controller.signal),
      (error: unknown) => (error as { name?: string }).name === 'AbortError',
    )
  })
  assert.equal(fetches, 0, 'a cancelled turn never starts a download')
})