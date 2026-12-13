import assert from 'node:assert/strict'
import { test } from 'node:test'

import { imageEditReplayForRequest, normalizeImageEditReplay } from '../src/lib/ai/image-edit-replay.ts'
import { messagesForPersistence } from '../src/lib/ai/history.ts'
import type { AiMessage } from '../src/lib/ai/types.ts'

/** The one durable id an explicit asset edit names. */
const ASSET_ID = '12345678-1234-4123-8123-123456789abc'

/** Stand-ins for the bytes a request may carry but history must never keep. */
const MASK_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
const SOURCE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

test('an explicit asset edit with a mask replays only its identity, and persistence drops the PNG bytes', () => {
  const replay = imageEditReplayForRequest({ imageEditAssetId: ASSET_ID, imageEditMask: MASK_BASE64 })
  assert.deepEqual(replay, { source: 'asset', id: ASSET_ID, masked: true })
  assert.deepEqual(
    Object.keys(replay ?? {}).sort(),
    ['id', 'masked', 'source'],
    'a replay carries identity only, never the mask or the picture bytes',
  )

  const live: AiMessage = {
    id: 'assistant-edit',
    role: 'assistant',
    kind: 'image',
    status: 'complete',
    imageAction: 'edit',
    content: 'edited picture',
    imageEditReplay: replay,
    image: { dataUrl: SOURCE_PNG, mimeType: 'image/png' },
  }

  const saved = messagesForPersistence([live])
  assert.equal(saved.length, 1, 'the finished image turn must survive persistence')
  const persisted = saved[0]!
  assert.deepEqual(persisted.imageEditReplay, { source: 'asset', id: ASSET_ID, masked: true })
  assert.deepEqual(persisted.image, { mimeType: 'image/png' })
  assert.equal(persisted.image?.dataUrl, undefined, 'an inline data URL never reaches stored history')
  assert.ok(!JSON.stringify(persisted).includes('iVBORw0KGgo'), 'the persisted message must not carry PNG bytes')
  assert.ok(!JSON.stringify(persisted).includes(MASK_BASE64), 'the persisted message must not carry mask bytes')
})

test('a temporary image context replays the previous message id instead of the base64 body', () => {
  const replay = imageEditReplayForRequest(
    { imageContext: { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' } },
    'prior-message',
  )

  assert.deepEqual(replay, { source: 'previous', id: 'prior-message' })
  assert.deepEqual(
    Object.keys(replay ?? {}).sort(),
    ['id', 'source'],
    'the inline bytes are identified by the message they came from, not copied',
  )
})

test('a temporary image context without a previous message id replays nothing', () => {
  assert.equal(imageEditReplayForRequest({ imageContext: { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' } }), undefined)
  assert.equal(
    imageEditReplayForRequest({ imageContext: { base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' } }, ''),
    undefined,
    'an empty message id is not a previous picture',
  )
})

test('an upload replay whose id is not a storage UUID normalizes to undefined', () => {
  assert.equal(normalizeImageEditReplay({ source: 'upload', id: 'upload-1' }), undefined)
  assert.equal(
    normalizeImageEditReplay({ source: 'upload', id: '12345678-1234-4123-8123-123456789ab' }),
    undefined,
    'a truncated UUID is not an asset id',
  )
  assert.equal(
    imageEditReplayForRequest({ fileIds: ['upload-1'] }),
    undefined,
    'the request helper refuses an id normalization would reject',
  )
})
