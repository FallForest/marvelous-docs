import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { AiFailure } from '../src/lib/ai/errors.js';
import { generateImage } from '../src/lib/ai/image.js';

/** Same 1×1 PNG fixture used by the temporary-image import tests. */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2r8AAAAASUVORK5CYII=';

/** Valid base64 that decodes to bytes with no raster signature. */
const NOT_A_RASTER_BASE64 = Buffer.from('not a raster').toString('base64');

const UPSTREAM = {
  baseUrl: 'https://example.test/v1',
  apiKey: 'synthetic-key',
  model: 'gpt-image-fixture',
};

async function raster(format: 'png' | 'jpeg', background: string): Promise<string> {
  const image = sharp({
    create: { width: 2, height: 2, channels: 3, background },
  });
  const bytes = await (format === 'png' ? image.png() : image.jpeg()).toBuffer();
  return bytes.toString('base64');
}

function sseResponse(lines: Array<Record<string, unknown> | string>): Response {
  const body = lines
    .map((line) => `data: ${typeof line === 'string' ? line : JSON.stringify(line)}\n\n`)
    .join('');
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function callGenerate(onPreview?: (image: { base64: string; mimeType: string }, index: number) => void) {
  return generateImage({
    upstream: UPSTREAM,
    prompt: 'A single red dot',
    signal: new AbortController().signal,
    ...(onPreview ? { onPreview } : {}),
  });
}

async function assertTruncated(promise: Promise<unknown>): Promise<void> {
  await assert.rejects(promise, (error: unknown) => {
    assert.ok(error instanceof AiFailure, 'expected the real AiFailure class');
    assert.equal(error.name, 'AiFailure');
    assert.equal(error.code, 'AI_TRUNCATED');
    assert.equal(error.httpStatus, 502);
    assert.equal(error.clientMessage, 'AI 输出不完整，请重试。');
    return true;
  });
}

test('generateImage asks for streaming previews and returns only the completed frame', async (t) => {
  const previewFrame = await raster('png', '#00ff00');
  const completedFrame = await raster('jpeg', '#0000ff');
  const frames = [
    { type: 'image_generation.partial_image', partial_image_index: 0, b64_json: NOT_A_RASTER_BASE64 },
    { type: 'image_generation.partial_image', partial_image_index: 0, b64_json: PNG_BASE64 },
    { type: 'image_generation.partial_image', partial_image_index: 1, b64_json: previewFrame },
    { type: 'image_generation.partial_image', partial_image_index: 0, b64_json: PNG_BASE64 },
    { type: 'image_generation.completed', b64_json: completedFrame },
  ];
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => sseResponse(frames));

  const previews: Array<{ base64: string; mimeType: string; index: number }> = [];
  const result = await callGenerate((image, index) => previews.push({ ...image, index }));

  assert.equal(fetchMock.mock.callCount(), 1);
  const [url, init] = fetchMock.mock.calls[0].arguments as [string, RequestInit];
  assert.equal(url, 'https://example.test/v1/images/generations');
  assert.equal(init.method, 'POST');
  assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer synthetic-key');
  assert.match(String((init.headers as Record<string, string>).Accept), /text\/event-stream/);
  const body = JSON.parse(String(init.body));
  assert.equal(body.model, 'gpt-image-fixture');
  assert.equal(body.prompt, 'A single red dot');
  assert.equal(body.stream, true);
  assert.equal(body.partial_images, 2);

  // The invalid frame, the stale repeat of index 0, and duplicates are dropped.
  assert.deepEqual(
    previews.map((preview) => preview.index),
    [0, 1],
  );
  assert.equal(previews[0].base64, PNG_BASE64);
  assert.equal(previews[0].mimeType, 'image/png');
  assert.equal(previews[1].base64, previewFrame);
  assert.equal(previews[1].mimeType, 'image/png');

  // Only the completed frame is returned, never the last partial preview.
  assert.deepEqual(result, { base64: completedFrame, mimeType: 'image/jpeg' });
});

test('generateImage rejects a preview stream without a completed frame', async (t) => {
  const previewFrame = await raster('png', '#00ff00');
  const partial = { type: 'image_generation.partial_image', partial_image_index: 0, b64_json: previewFrame };
  const responses = [
    sseResponse([partial]),
    sseResponse([partial, '[DONE]']),
  ];
  const fetchMock = t.mock.method(globalThis, 'fetch', async () => {
    const next = responses.shift();
    assert.ok(next, 'unexpected extra fetch call');
    return next;
  });

  await assertTruncated(callGenerate(() => undefined));
  await assertTruncated(callGenerate(() => undefined));
  assert.equal(fetchMock.mock.callCount(), 2);
});

test('generateImage parses a plain JSON answer to a streaming request without previews', async (t) => {
  let previewCalls = 0;
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ data: [{ b64_json: PNG_BASE64 }] }),
  );

  const result = await callGenerate(() => {
    previewCalls += 1;
  });

  assert.equal(fetchMock.mock.callCount(), 1);
  const [, init] = fetchMock.mock.calls[0].arguments as [string, RequestInit];
  const body = JSON.parse(String(init.body));
  assert.equal(body.stream, true);
  assert.equal(body.partial_images, 2);
  assert.equal(previewCalls, 0);
  assert.deepEqual(result, { base64: PNG_BASE64, mimeType: 'image/png' });
});

test('generateImage omits streaming fields when no preview callback is given', async (t) => {
  const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
    Response.json({ data: [{ b64_json: PNG_BASE64 }] }),
  );

  const result = await callGenerate();

  assert.equal(fetchMock.mock.callCount(), 1);
  const [, init] = fetchMock.mock.calls[0].arguments as [string, RequestInit];
  assert.equal((init.headers as Record<string, string>).Accept, 'application/json');
  const body = JSON.parse(String(init.body));
  assert.equal('stream' in body, false);
  assert.equal('partial_images' in body, false);
  assert.deepEqual(result, { base64: PNG_BASE64, mimeType: 'image/png' });
});