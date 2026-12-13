import { AI_LIMITS } from './messages.js'
import type { AiServiceStatus, AiSettings, AiUpstream, ResolvedAiSettings } from './types.js'

/**
 * Validate an operator-configured base URL.
 *
 * This runs on environment values, not request values. Credentials embedded in
 * a URL are rejected so a misconfiguration cannot quietly authenticate to one
 * host while the operator believes it is pointing at another. A trailing slash
 * is irrelevant because endpoints are appended by `endpointFor`.
 */
export function usableBaseUrl(value: string): boolean {
  const text = value.trim()
  if (!text || text.length > 2_000) return false
  try {
    const url = new URL(text)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return false
    if (url.username || url.password) return false
    if (url.search || url.hash) return false
    return Boolean(url.hostname)
  } catch {
    return false
  }
}

export function endpointFor(baseUrl: string, path: string): string {
  return baseUrl.trim().replace(/\/+$/, '') + '/' + path.replace(/^\/+/, '')
}

export function configuredImagePair(settings: AiSettings) {
  const inheritChat = settings.imageInheritChat !== false
  return {
    imageBaseUrl: settings.imageBaseUrl.trim() || (inheritChat ? settings.baseUrl : ''),
    imageApiKey: settings.imageApiKey.trim() || (inheritChat ? settings.apiKey : ''),
  }
}

function upstream(
  baseUrl: string,
  apiKey: string,
  model: string,
  workspaceManaged = false,
): AiUpstream | null {
  if (!usableBaseUrl(baseUrl) || !apiKey.trim() || !model.trim()) return null
  return {
    baseUrl: baseUrl.trim().replace(/\/+$/, ''),
    apiKey: apiKey.trim(),
    model: model.trim(),
    // Environment-derived upstreams keep their previous shape: the key exists
    // only when the pair really came from a workspace.
    ...(workspaceManaged ? { workspaceManaged: true } : {}),
  }
}

/**
 * The exact chat model names this deployment allows.
 *
 * AI_CHAT_MODEL is the default and always first; AI_CHAT_MODELS adds the
 * operator's picker entries. Duplicates and blanks are removed so the list can
 * be compared directly with an incoming `model`.
 */
export function configuredChatModels(settings: AiSettings): string[] {
  const seen = new Set<string>()
  const models: string[] = []
  for (const value of [settings.chatModel, ...(settings.chatModels ?? [])]) {
    const model = value.trim()
    if (!model || seen.has(model)) continue
    seen.add(model)
    models.push(model)
  }
  return models
}

/**
 * Build the chat upstream for one allowlisted model, or the default when the
 * browser did not choose one. The caller validates `model` first; URL and key
 * always come from configuration and never from the request.
 */
export function chatUpstreamFor(settings: AiSettings, model?: string): AiUpstream | null {
  const selected = model?.trim() || settings.chatModel.trim()
  return upstream(
    settings.baseUrl,
    settings.apiKey,
    selected,
    settings.workspaceManagedChat === true,
  )
}

/**
 * Resolve the optional image upstream with the documented fallback:
 * image URL falls back to the chat URL, image key falls back to the chat key.
 * `imageInheritChat: false` opts out of that fallback, in which case the image
 * pair must be fully configured on its own. The image model has no fallback
 * because chat and image model names are not interchangeable.
 *
 * The Responses tools upstream also inherits the chat URL and key, but keeps its
 * own model: `AI_RESPONSES_MODEL` is the only switch that opts in. No upstream
 * request is made here; every label in `/ai/status` comes from configuration.
 */
export function resolveAiSettings(settings: AiSettings): ResolvedAiSettings {
  const chat = chatUpstreamFor(settings)
  const tools = upstream(
    settings.baseUrl,
    settings.apiKey,
    settings.responsesModel?.trim() ?? '',
    settings.workspaceManagedChat === true,
  )
  const { imageBaseUrl, imageApiKey } = configuredImagePair(settings)
  const image = upstream(
    imageBaseUrl,
    imageApiKey,
    settings.imageModel,
    settings.workspaceManagedImage === true,
  )
  return {
    chat,
    tools,
    image,
    imageEdit: settings.imageEditEnabled === true && image !== null,
  }
}

export function aiStatus(settings: AiSettings): AiServiceStatus {
  const resolved = resolveAiSettings(settings)
  return {
    available: resolved.chat !== null,
    imageAvailable: resolved.image !== null,
    // Model names are useful to the interface and are not credentials. Base
    // URLs and keys stay server-side.
    chatModel: resolved.chat?.model ?? null,
    chatModels: configuredChatModels(settings),
    imageModel: resolved.image?.model ?? null,
    toolsAvailable: resolved.tools !== null,
    toolModel: resolved.tools?.model ?? null,
    imageEditAvailable: resolved.imageEdit,
    limits: {
      messages: AI_LIMITS.messages,
      messageChars: AI_LIMITS.messageChars,
      totalChars: AI_LIMITS.totalChars,
    },
  }
}
