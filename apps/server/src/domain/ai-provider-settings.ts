import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { config } from '../core/config.js'
import { pool } from '../core/db.js'
import { normalizeManagedAiBaseUrl } from '../lib/ai/provider-fetch.js'
import { configuredImagePair, usableBaseUrl } from '../lib/ai/settings.js'
import type { AiSettings } from '../lib/ai/types.js'

export type AiProviderKind = 'chat' | 'image'

export type AiProviderInput = {
  baseUrl: string
  model: string
  apiKey?: string
  responsesModel?: string
  imageEditEnabled?: boolean
}

type Profile = {
  kind: AiProviderKind
  base_url: string
  model: string
  api_key_envelope: string | null
  responses_model: string | null
  image_edit_enabled: boolean
}

type ProviderEntry = {
  source: 'workspace' | 'environment' | 'none'
  baseUrl: string
  model: string
  hasKey: boolean
  responsesModel?: string
  imageEditEnabled?: boolean
}

const key = config.hasStrongJwtSecret
  ? Buffer.from(hkdfSync('sha256', config.jwtSecret, 'marvelous-docs', 'workspace-ai-provider/v1', 32))
  : null

export function canStoreAiProviderKeys(): boolean {
  return key !== null
}

function associatedData(workspaceId: string, kind: AiProviderKind, baseUrl: string): Buffer {
  return Buffer.from(JSON.stringify([workspaceId, kind, baseUrl]))
}

function seal(workspaceId: string, kind: AiProviderKind, baseUrl: string, apiKey: string): string {
  if (!key) throw new Error('Workspace AI provider key storage is unavailable')
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce)
  cipher.setAAD(associatedData(workspaceId, kind, baseUrl))
  const ciphertext = Buffer.concat([cipher.update(apiKey, 'utf8'), cipher.final()])
  return ['v1', nonce.toString('base64url'), cipher.getAuthTag().toString('base64url'), ciphertext.toString('base64url')].join('.')
}

function unseal(workspaceId: string, profile: Profile): string {
  if (!key || !profile.api_key_envelope) return ''
  const [version, nonce, tag, ciphertext, extra] = profile.api_key_envelope.split('.')
  if (version !== 'v1' || !nonce || !tag || !ciphertext || extra !== undefined) return ''
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(nonce, 'base64url'), { authTagLength: 16 })
    decipher.setAAD(associatedData(workspaceId, profile.kind, profile.base_url))
    decipher.setAuthTag(Buffer.from(tag, 'base64url'))
    return Buffer.concat([decipher.update(Buffer.from(ciphertext, 'base64url')), decipher.final()]).toString('utf8')
  } catch {
    // A rotated server secret or a changed row makes this override unavailable.
    return ''
  }
}

async function profilesFor(workspaceId: string) {
  const result = await pool.query<Profile>(
    'SELECT kind, base_url, model, api_key_envelope, responses_model, image_edit_enabled FROM ai_provider_profiles WHERE workspace_id = $1',
    [workspaceId],
  )
  return {
    chat: result.rows.find(profile => profile.kind === 'chat'),
    image: result.rows.find(profile => profile.kind === 'image'),
  }
}

function entryFor(workspaceId: string, kind: AiProviderKind, profile?: Profile): ProviderEntry {
  const ai = config.ai
  const { imageBaseUrl, imageApiKey } = configuredImagePair(ai)
  const environment = kind === 'chat'
    ? { baseUrl: ai.baseUrl, model: ai.chatModel, apiKey: ai.apiKey, responsesModel: ai.responsesModel ?? '' }
    : {
        baseUrl: imageBaseUrl,
        model: ai.imageModel,
        apiKey: imageApiKey,
        imageEditEnabled: ai.imageEditEnabled === true,
      }
  const { apiKey, ...entry } = environment
  if (!profile) {
    return {
      ...entry,
      source: entry.baseUrl || entry.model || apiKey ? 'environment' : 'none',
      baseUrl: usableBaseUrl(entry.baseUrl) ? entry.baseUrl.trim().replace(/\/+$/, '') : '',
      hasKey: Boolean(apiKey.trim()),
    }
  }
  return {
    source: 'workspace',
    baseUrl: profile.base_url,
    model: profile.model,
    hasKey: Boolean(unseal(workspaceId, profile)),
    ...(kind === 'chat' ? { responsesModel: profile.responses_model ?? '' } : { imageEditEnabled: profile.image_edit_enabled }),
  }
}

export async function listAiProviderSettings(workspaceId: string) {
  const { chat, image } = await profilesFor(workspaceId)
  return {
    writable: canStoreAiProviderKeys(),
    chat: entryFor(workspaceId, 'chat', chat),
    image: entryFor(workspaceId, 'image', image),
  }
}

/** True when `baseUrl` matches the deployment operator's configured .env upstream for `kind`. */
export function isEnvironmentAiBaseUrl(kind: AiProviderKind, baseUrl: string): boolean {
  const ai = config.ai
  const envBase = kind === 'chat' ? ai.baseUrl : configuredImagePair(ai).imageBaseUrl
  return usableBaseUrl(envBase) && envBase.trim().replace(/\/+$/, '') === baseUrl
}

/** Return a saved credential only for an exact normalized kind and base URL match. */
export async function aiProviderKeyForDiscovery(workspaceId: string, kind: AiProviderKind, baseUrl: string): Promise<string> {
  const profile = (await profilesFor(workspaceId))[kind]
  return profile?.base_url === baseUrl ? unseal(workspaceId, profile) : ''
}

export async function saveAiProviderSettings(workspaceId: string, kind: AiProviderKind, input: AiProviderInput): Promise<boolean> {
  const baseUrl = normalizeManagedAiBaseUrl(input.baseUrl)
  if (!baseUrl) return false
  const responsesModel = kind === 'chat' ? input.responsesModel || null : null
  const imageEditEnabled = kind === 'image' && input.imageEditEnabled === true
  if (input.apiKey) {
    const envelope = seal(workspaceId, kind, baseUrl, input.apiKey)
    await pool.query(
      'INSERT INTO ai_provider_profiles (workspace_id, kind, base_url, model, api_key_envelope, responses_model, image_edit_enabled)' +
      ' VALUES ($1, $2, $3, $4, $5, $6, $7)' +
      ' ON CONFLICT (workspace_id, kind) DO UPDATE SET base_url = EXCLUDED.base_url, model = EXCLUDED.model,' +
      ' api_key_envelope = EXCLUDED.api_key_envelope, responses_model = EXCLUDED.responses_model,' +
      ' image_edit_enabled = EXCLUDED.image_edit_enabled, updated_at = now()',
      [workspaceId, kind, baseUrl, input.model, envelope, responsesModel, imageEditEnabled],
    )
    return true
  }

  const profile = (await profilesFor(workspaceId))[kind]
  if (!profile || profile.base_url !== baseUrl || !unseal(workspaceId, profile)) return false
  // Compare the observed key envelope so a concurrent credential change wins.
  const result = await pool.query(
    'UPDATE ai_provider_profiles SET model = $5, responses_model = $6, image_edit_enabled = $7, updated_at = now()' +
    ' WHERE workspace_id = $1 AND kind = $2 AND base_url = $3 AND api_key_envelope = $4',
    [workspaceId, kind, baseUrl, profile.api_key_envelope, input.model, responsesModel, imageEditEnabled],
  )
  return result.rowCount === 1
}

export async function resetAiProviderSettings(workspaceId: string, kind: AiProviderKind): Promise<void> {
  await pool.query('DELETE FROM ai_provider_profiles WHERE workspace_id = $1 AND kind = $2', [workspaceId, kind])
}

export async function effectiveAiSettings(workspaceId: string): Promise<AiSettings> {
  const ai = config.ai
  const { chat, image } = await profilesFor(workspaceId)
  if (!chat && !image) return ai
  return {
    ...ai,
    // Anchor the deployment image fallback before replacing the chat credentials.
    ...configuredImagePair(ai),
    imageInheritChat: false,
    ...(chat && {
      baseUrl: chat.base_url,
      apiKey: unseal(workspaceId, chat),
      chatModel: chat.model,
      chatModels: [],
      responsesModel: chat.responses_model ?? '',
      workspaceManagedChat: !isEnvironmentAiBaseUrl('chat', chat.base_url),
    }),
    ...(image && {
      imageBaseUrl: image.base_url,
      imageApiKey: unseal(workspaceId, image),
      imageModel: image.model,
      imageEditEnabled: image.image_edit_enabled,
      workspaceManagedImage: !isEnvironmentAiBaseUrl('image', image.base_url),
    }),
  }
}
