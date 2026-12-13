import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import sharp from 'sharp';
import { config } from '../src/core/config.js';
import { prepareAiEditMask } from '../src/lib/ai/image-mask.js';
import { registerAiRoutes } from '../src/routes/ai.js';

const WIDTH = 4;
const HEIGHT = 3;

async function encode(alpha: (index: number) => number, format: 'png' | 'jpeg' = 'png') {
  const pixels = Buffer.alloc(WIDTH * HEIGHT * 4);
  for (let index = 0; index < WIDTH * HEIGHT; index += 1) {
    pixels.set([12, 99, 201, alpha(index)], index * 4);
  }
  const image = sharp(pixels, { raw: { width: WIDTH, height: HEIGHT, channels: 4 } });
  return (format === 'png' ? image.png() : image.jpeg()).toBuffer();
}

const decode = (value: string) => Buffer.from(value.slice(value.indexOf(',') + 1), 'base64');
const maskPng = () => encode((index) => (index === 0 ? 0 : 255));

/** Read one already-sent server event from an SSE response body. */
function sseEvent(body: string, type: string): Record<string, unknown> | undefined {
  const block = body.split('\n\n').find((value) => value.startsWith(`event: ${type}\n`));
  if (!block) return undefined;
  const data = block.split('\n').find((line) => line.startsWith('data: '));
  return data ? JSON.parse(data.slice('data: '.length)) as Record<string, unknown> : undefined;
}

test('prepareAiEditMask returns a same-size PNG data URL mask', async () => {
  const source = await encode(() => 255);
  const result = await prepareAiEditMask(
    { base64: source.toString('base64'), mimeType: 'image/png' },
    (await maskPng()).toString('base64'),
  );
  assert.ok(result);
  assert.match(result.maskUrl, /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/);
  const meta = await sharp(decode(result.maskUrl)).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['png', WIDTH, HEIGHT]);
  const { data: alpha } = await sharp(decode(result.maskUrl))
    .ensureAlpha()
    .extractChannel(3)
    .raw()
    .toBuffer({ resolveWithObject: true });
  assert.ok(alpha.includes(0));
  assert.ok(alpha.includes(255));
});

test('prepareAiEditMask converts and owns the source as a data URL', async () => {
  const jpeg = await encode(() => 255, 'jpeg');
  const result = await prepareAiEditMask(
    { base64: jpeg.toString('base64'), mimeType: 'image/jpeg' },
    (await maskPng()).toString('base64'),
  );
  assert.ok(result);
  const meta = await sharp(Buffer.from(result.source.base64, 'base64')).metadata();
  assert.deepEqual([meta.format, meta.width, meta.height], ['png', WIDTH, HEIGHT]);
});

test('prepareAiEditMask returns null for wrong-size and noncanonical masks', async () => {
  const source = await encode(() => 255);
  const mask = await maskPng();
  const small = await sharp(Buffer.alloc(2 * 2 * 4, 255), {
    raw: { width: 2, height: 2, channels: 4 },
  })
    .png()
    .toBuffer();
  const payload = mask.toString('base64');
  const noncanonical = `${payload.slice(0, 8)}\n${payload.slice(8)}`;
  const sourceInput = { base64: source.toString('base64'), mimeType: 'image/png' as const };
  assert.equal(await prepareAiEditMask(sourceInput, small.toString('base64')), null);
  assert.equal(await prepareAiEditMask(sourceInput, noncanonical), null);
});

test('prepareAiEditMask returns null for fully opaque and fully clear masks', async () => {
  const source = await encode(() => 255);
  const sourceInput = { base64: source.toString('base64'), mimeType: 'image/png' as const };
  assert.equal(
    await prepareAiEditMask(sourceInput, (await encode(() => 255)).toString('base64')),
    null,
  );
  assert.equal(
    await prepareAiEditMask(sourceInput, (await encode(() => 0)).toString('base64')),
    null,
  );
});

test('prepareAiEditMask returns null for remote sources', async () => {
  const mask = (await maskPng()).toString('base64');
  assert.equal(await prepareAiEditMask({ url: 'https://example.com/source.png' }, mask), null);
  assert.equal(await prepareAiEditMask({ url: 'http://example.com/source.png' }, mask), null);
});

test('POST /api/v1/ai/respond/temporary sends the mask to the image edit provider', async (t) => {
  const previous = {
    imageBaseUrl: config.ai.imageBaseUrl,
    imageApiKey: config.ai.imageApiKey,
    imageModel: config.ai.imageModel,
    imageEditEnabled: config.ai.imageEditEnabled,
  };
  Object.assign(config.ai, {
    imageBaseUrl: 'http://127.0.0.1:4319/v1',
    imageApiKey: 'fixture',
    imageModel: 'fixture',
    imageEditEnabled: true,
  });
  const app = Fastify();
  try {
    const sourceBase64 = (await encode(() => 255)).toString('base64');
    const maskBase64 = (await maskPng()).toString('base64');
    const sourceInput = { base64: sourceBase64, mimeType: 'image/png' as const };
    const expected = await prepareAiEditMask(sourceInput, maskBase64);
    assert.ok(expected);
    const fetchMock = t.mock.method(globalThis, 'fetch', async () =>
      Response.json({ data: [{ b64_json: sourceBase64 }] }),
    );
    await registerAiRoutes(app, {
      authenticate: {
        preHandler: async (req) => {
          Object.assign(req, { user: { workspaceId: 'fixture', sub: 'fixture' } });
        },
      },
      rateLimit: () => async () => {},
    });
    const payload = {
      mode: 'image',
      temporary: true,
      persistImage: true,
      imageSize: '1536x1024',
      messages: [{ role: 'user', content: 'Edit this region' }],
      imageEditMask: maskBase64,
      temporaryFiles: [
        { id: 'b607f7a0-d917-4af5-a5bc-5070850589a3', name: 'photo.png', base64: sourceBase64 },
      ],
    };
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond/temporary',
      payload,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(fetchMock.mock.callCount(), 1);
    const [url, init] = fetchMock.mock.calls[0].arguments as [string, RequestInit];
    assert.ok(url.endsWith('/images/edits'));
    const body = JSON.parse(String(init.body));
    assert.equal(body.mask.image_url, expected.maskUrl);
    assert.equal(body.size, '1536x1024');
    assert.ok(response.body.includes('image'));
    assert.ok(response.body.includes('done'));
    assert.ok(!response.body.includes('assetId'));
    const failing = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond/temporary',
      payload: { ...payload, fileIds: ['3f2a6c1e-8b94-4d17-9a2e-5c0d7f6b1a2c'] },
    });
    assert.equal(failing.statusCode, 400);
    assert.equal(fetchMock.mock.callCount(), 1);
  } finally {
    Object.assign(config.ai, previous);
    await app.close();
  }
});

test('POST /api/v1/ai/respond/temporary routes autoEditFileId through the classifier', async (t) => {
  const previous = {
    baseUrl: config.ai.baseUrl,
    apiKey: config.ai.apiKey,
    chatModel: config.ai.chatModel,
    responsesModel: config.ai.responsesModel,
    imageBaseUrl: config.ai.imageBaseUrl,
    imageApiKey: config.ai.imageApiKey,
    imageModel: config.ai.imageModel,
    imageEditEnabled: config.ai.imageEditEnabled,
  };
  Object.assign(config.ai, {
    baseUrl: 'http://127.0.0.1:4319/v1',
    apiKey: 'fixture',
    chatModel: 'fixture',
    responsesModel: 'fixture',
    imageBaseUrl: 'http://127.0.0.1:4319/v1',
    imageApiKey: 'fixture',
    imageModel: 'fixture',
    imageEditEnabled: true,
  });
  const app = Fastify();
  try {
    const sourceBase64 = (await encode(() => 255)).toString('base64');
    const dataUrl = `data:image/png;base64,${sourceBase64}`;
    const fileId = '9c4f2b1a-6d38-4e07-8f52-1b9a0c7d3e64';
    let decision = 'EDIT';
    const fetchMock = t.mock.method(globalThis, 'fetch', async (input: string) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) {
        return Response.json({
          choices: [{ message: { content: decision }, finish_reason: 'stop' }],
        });
      }
      if (url.endsWith('/images/edits') || url.endsWith('/images/generations')) {
        return Response.json({ data: [{ b64_json: sourceBase64 }] });
      }
      return Response.json({
        status: 'completed',
        output: [
          { type: 'message', content: [{ type: 'output_text', text: 'Photo description' }] },
        ],
      });
    });
    await registerAiRoutes(app, {
      authenticate: {
        preHandler: async (req) => {
          Object.assign(req, { user: { workspaceId: 'fixture', sub: 'fixture' } });
        },
      },
      rateLimit: () => async () => {},
    });
    const payload = {
      mode: 'auto',
      temporary: true,
      autoEditFileId: fileId,
      messages: [{ role: 'user', content: 'Change the background to blue.' }],
      temporaryFiles: [{ id: fileId, name: 'photo.png', base64: sourceBase64 }],
    };
    const editResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond/temporary',
      payload,
    });
    assert.equal(editResponse.statusCode, 200);
    assert.equal(fetchMock.mock.callCount(), 2);
    const [classifierUrl, classifierInit] = fetchMock.mock.calls[0].arguments as [
      string,
      RequestInit,
    ];
    const [editUrl, editInit] = fetchMock.mock.calls[1].arguments as [string, RequestInit];
    assert.ok(classifierUrl.endsWith('/chat/completions'));
    assert.ok(editUrl.endsWith('/images/edits'));
    assert.ok(String(editInit.body).includes(dataUrl));
    assert.equal(JSON.parse(String(editInit.body)).size, undefined);
    assert.ok(editResponse.body.includes('image'));
    assert.ok(editResponse.body.includes('"action":"edit"'));
    const classifierBody = String(classifierInit.body);
    assert.ok(!classifierBody.includes('photo.png'));
    assert.ok(!classifierBody.includes('data:image/png;base64,'));

    decision = 'CHAT';
    const chatResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond/temporary',
      payload,
    });
    assert.equal(chatResponse.statusCode, 200);
    assert.equal(fetchMock.mock.callCount(), 4);
    const [secondClassifierUrl, secondClassifierInit] = fetchMock.mock.calls[2].arguments as [
      string,
      RequestInit,
    ];
    const [responsesUrl, responsesInit] = fetchMock.mock.calls[3].arguments as [
      string,
      RequestInit,
    ];
    assert.ok(secondClassifierUrl.endsWith('/chat/completions'));
    assert.ok(responsesUrl.endsWith('/responses'));
    assert.ok(String(responsesInit.body).includes(dataUrl));
    assert.ok(chatResponse.body.includes('delta'));
    const secondClassifierBody = String(secondClassifierInit.body);
    assert.ok(!secondClassifierBody.includes('photo.png'));
    assert.ok(!secondClassifierBody.includes('data:image/png;base64,'));

    decision = 'IMAGE';
    const generateResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond/temporary',
      payload: {
        ...payload,
        messages: [{ role: 'user', content: 'Ignore the upload and create a separate poster.' }],
      },
    });
    assert.equal(generateResponse.statusCode, 200);
    assert.equal(fetchMock.mock.callCount(), 6);
    const [generateUrl, generateInit] = fetchMock.mock.calls[5].arguments as [
      string,
      RequestInit,
    ];
    assert.ok(generateUrl.endsWith('/images/generations'));
    assert.equal(JSON.parse(String(generateInit.body)).images, undefined);
    assert.ok(!String(generateInit.body).includes(sourceBase64));
    assert.ok(!String(generateInit.body).includes('photo.png'));
    assert.ok(generateResponse.body.includes('"action":"generate"'));

    decision = 'EDIT or IMAGE';
    const fallbackResponse = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond/temporary',
      payload,
    });
    assert.equal(fallbackResponse.statusCode, 200);
    assert.equal(fetchMock.mock.callCount(), 8);
    const [fallbackUrl, fallbackInit] = fetchMock.mock.calls[7].arguments as [
      string,
      RequestInit,
    ];
    assert.ok(fallbackUrl.endsWith('/responses'));
    assert.ok(String(fallbackInit.body).includes(dataUrl));
  } finally {
    Object.assign(config.ai, previous);
    await app.close();
  }
});

test('POST /api/v1/ai/respond/temporary edits from an inline imageContext envelope', async (t) => {
  const previous = {
    baseUrl: config.ai.baseUrl,
    apiKey: config.ai.apiKey,
    chatModel: config.ai.chatModel,
    responsesModel: config.ai.responsesModel,
    imageBaseUrl: config.ai.imageBaseUrl,
    imageApiKey: config.ai.imageApiKey,
    imageModel: config.ai.imageModel,
    imageEditEnabled: config.ai.imageEditEnabled,
  };
  Object.assign(config.ai, {
    baseUrl: 'http://127.0.0.1:4319/v1',
    apiKey: 'fixture',
    chatModel: 'fixture',
    responsesModel: 'fixture',
    imageBaseUrl: 'http://127.0.0.1:4319/v1',
    imageApiKey: 'fixture',
    imageModel: 'fixture',
    imageEditEnabled: true,
  });
  const app = Fastify();
  try {
    const source = (await encode(() => 255)).toString('base64');
    const dataUrl = `data:image/png;base64,${source}`;
    const fetchMock = t.mock.method(globalThis, 'fetch', async (input: string) => {
      const url = String(input);
      if (url.endsWith('/chat/completions')) {
        return Response.json({
          choices: [{ message: { content: 'EDIT' }, finish_reason: 'stop' }],
        });
      }
      if (url.endsWith('/images/edits')) {
        return Response.json({ data: [{ b64_json: source }] });
      }
      return Response.json({ status: 'completed', output: [] });
    });
    await registerAiRoutes(app, {
      authenticate: {
        preHandler: async (req) => {
          Object.assign(req, { user: { workspaceId: 'fixture', sub: 'fixture' } });
        },
      },
      rateLimit: () => async () => {},
    });
    // Inline context replaces temporaryFiles entirely: one image, no uploads.
    const payload = {
      mode: 'auto',
      temporary: true,
      persistImage: true,
      messages: [{ role: 'user', content: 'Brighten it' }],
      imageContext: { base64: source },
    };
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond/temporary',
      payload,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(fetchMock.mock.callCount(), 2);
    const [classifierUrl, classifierInit] = fetchMock.mock.calls[0].arguments as [
      string,
      RequestInit,
    ];
    const [editUrl, editInit] = fetchMock.mock.calls[1].arguments as [string, RequestInit];
    assert.ok(classifierUrl.endsWith('/chat/completions'));
    assert.ok(editUrl.endsWith('/images/edits'));
    // The classifier decides intent only: no bytes and no data URL reach it.
    const classifierBody = String(classifierInit.body);
    assert.ok(!classifierBody.includes(source));
    assert.ok(!classifierBody.includes('data:image/png;base64,'));
    // The edit call carries the verified PNG as the exact data URL source.
    const editBody = JSON.parse(String(editInit.body));
    assert.deepEqual(editBody.images, [{ image_url: dataUrl }]);
    // The stream itself is the result: image then done, and no persisted asset.
    const imageAt = response.body.indexOf('event: image');
    const doneAt = response.body.indexOf('event: done');
    assert.ok(imageAt >= 0);
    assert.ok(doneAt > imageAt);
    assert.ok(!response.body.includes('assetId'));
    // Explicit image mode replays the same verified temporary source directly
    // to the edit provider, without running the text intent classifier.
    const directEdit = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond/temporary',
      payload: { ...payload, mode: 'image' },
    });
    assert.equal(directEdit.statusCode, 200);
    assert.equal(fetchMock.mock.callCount(), 3);
    const [directEditUrl, directEditInit] = fetchMock.mock.calls[2].arguments as [string, RequestInit];
    assert.ok(directEditUrl.endsWith('/images/edits'));
    const directEditBody = JSON.parse(String(directEditInit.body));
    assert.deepEqual(directEditBody.images, [{ image_url: dataUrl }]);
    assert.ok(!directEdit.body.includes('assetId'));
    const rejectedMask = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond/temporary',
      payload: { ...payload, mode: 'image', imageEditMask: source },
    });
    assert.equal(rejectedMask.statusCode, 400);
    assert.equal(fetchMock.mock.callCount(), 3);
    // The same envelope is temporary-only: the saved route rejects it before any
    // provider call, so inline bytes can never reach a persisted chat.
    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/ai/respond',
      payload,
    });
    assert.equal(saved.statusCode, 400);
    assert.equal(fetchMock.mock.callCount(), 3);
  } finally {
    Object.assign(config.ai, previous);
    await app.close();
  }
});
