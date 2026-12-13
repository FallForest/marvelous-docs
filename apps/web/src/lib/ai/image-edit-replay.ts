import type { AiImageEditReplay, AiRequestOptions } from './types'

const STORAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MESSAGE_ID_LIMIT = 128

/** Keep only the replay identity that the chat API accepts. */
export function normalizeImageEditReplay(value: unknown): AiImageEditReplay | undefined {
  if (!value || typeof value !== 'object') return undefined
  const { source, id, masked } = value as Partial<AiImageEditReplay>
  if (source !== 'asset' && source !== 'upload' && source !== 'previous') return undefined
  if (typeof id !== 'string' || !id.trim() || id.length > MESSAGE_ID_LIMIT) return undefined
  if (source !== 'previous' && !STORAGE_ID.test(id)) return undefined
  return { source, id, ...(masked === true ? { masked: true } : {}) }
}

/** Capture request metadata before temporary uploads are replaced with inline bytes. */
export function imageEditReplayForRequest(
  options: AiRequestOptions,
  previousMessageId?: string,
): AiImageEditReplay | undefined {
  const context = options.imageContext
  const assetId = options.imageEditAssetId ?? (context && 'assetId' in context ? context.assetId : undefined)
  const masked = Boolean(options.imageEditMask?.trim())
  if (assetId) return normalizeImageEditReplay({ source: 'asset', id: assetId, masked })
  if (context && 'base64' in context) {
    return normalizeImageEditReplay({ source: 'previous', id: previousMessageId, masked })
  }
  if (options.fileIds?.length === 1) {
    return normalizeImageEditReplay({ source: 'upload', id: options.fileIds[0], masked })
  }
  return undefined
}
