/**
 * Shared AI assistant contracts.
 *
 * These types describe what crosses the API boundary and what the server sends
 * to an OpenAI-compatible provider. They intentionally contain no transport or
 * framework types, so the pure modules in this folder can be tested without a
 * database, Fastify, or network access.
 */

export type AiMode = 'auto' | 'chat' | 'image'
export type AiResolvedMode = Exclude<AiMode, 'auto'>
export type AiRole = 'user' | 'assistant'

export type AiChatMessage = {
  role: AiRole
  content: string
}

export type AiProviderMessage = AiChatMessage | {
  role: 'system'
  content: string
}

export type AiTokenLimits = {
  messages: number
  messageChars: number
  totalChars: number
}

export type AiServiceStatus = {
  available: boolean
  imageAvailable: boolean
  chatModel: string | null
  /** Operator-configured chat model allowlist; the default is included first. */
  chatModels: string[]
  imageModel: string | null
  /** Responses API tools (hosted search and file input) are configured. */
  toolsAvailable: boolean
  /** The Responses-capable model name, or null when tools are not enabled. */
  toolModel: string | null
  /** The image upstream may be used for `/images/edits`. */
  imageEditAvailable: boolean
  limits: AiTokenLimits
}

/**
 * The shape the browser may send. Nothing else is accepted.
 *
 * A client cannot choose an upstream URL, API key, arbitrary model, image size,
 * response format, or system message. A chat model may only be one exact name
 * from the operator allowlist. That is the whole security boundary for this
 * endpoint.
 */
export type AiRequestInput = {
  mode: AiMode
  messages: AiChatMessage[]
  /** One exact name from the operator allowlist; absent keeps AI_CHAT_MODEL. */
  model?: string
  webSearch?: boolean
  fileIds?: string[]
  imageEditAssetId?: string
  persistImage?: boolean
  /** Opt-in private instructions/memories for text answers only. */
  personalized?: boolean
  /** Allow automatic memory extraction on this newly submitted text turn. */
  captureMemory?: boolean
  /** Never persist generated images or write chat history server-side. */
  temporary?: boolean
}

/** Private context a signed-in user explicitly opted into sharing with chat. */
export type AiPersonalizationContext = {
  instructions: string
  memories: readonly string[]
}

/** The environment-derived values, before capability checks. */
export type AiSettings = {
  baseUrl: string
  apiKey: string
  chatModel: string
  /**
   * Extra exact model names from AI_CHAT_MODELS. They reuse the chat base URL
   * and key; the default AI_CHAT_MODEL is always part of the effective list.
   */
  chatModels?: string[]
  responsesModel: string
  imageBaseUrl: string
  imageApiKey: string
  imageModel: string
  imageEditEnabled: boolean
  timeoutMs: number
  classifierTimeoutMs: number
  /**
   * The chat pair came from a workspace rather than the environment. Absent is
   * the environment default, so an environment-only deployment changes shape
   * neither here nor on the resolved upstream.
   */
  workspaceManagedChat?: boolean
  /** The image pair came from a workspace rather than the environment. */
  workspaceManagedImage?: boolean
  /**
   * The image URL/key inherit the chat pair when they are blank. False opts out
   * of that inheritance; absent keeps the environment default (inherit).
   */
  imageInheritChat?: boolean
  /** Streaming previews are enabled for the image upstream. */
  imagePreviewEnabled?: boolean
}

/** One resolved OpenAI-compatible upstream. */
export type AiUpstream = {
  baseUrl: string
  apiKey: string
  model: string
  /**
   * The pair was supplied by a workspace instead of the environment. Only ever
   * present when true; an environment upstream has no such key.
   */
  workspaceManaged?: boolean
}

export type ResolvedAiSettings = {
  chat: AiUpstream | null
  /** Responses tools reuse the chat base URL/key with a separate model name. */
  tools: AiUpstream | null
  image: AiUpstream | null
  /** Edit capability requires both the opt-in and a configured image upstream. */
  imageEdit: boolean
}

/** A raster image returned to the browser. At most one payload field is populated. */
export type AiImageResult = {
  base64?: string
  mimeType?: string
  url?: string
  /**
   * Private server-side asset id, present only when the caller asked for
   * `persistImage`. The transcript links images through this id; the base64
   * payload is never written to history.
   */
  assetId?: string
}

/** Internal SSE event protocol. The event name is also `type`. */
export type AiServerEvent =
  | { type: 'status'; stage: 'classifying' | 'chatting' | 'searching' | 'generating-image'; mode: AiMode | AiResolvedMode; prompt?: string; searchKind?: 'automatic' | 'manual' }
  | { type: 'delta'; text: string }
  | {
      type: 'image'
      image: AiImageResult
      prompt: string
      /**
       * How this image was produced: `'generate'` for an independent image,
       * `'edit'` when a source image was used. The client records it with the
       * turn; the raster payload itself is unchanged.
       */
      action?: 'generate' | 'edit'
    }
  /**
   * One partial, disposable frame from a streaming image upstream. It carries
   * no prompt and no asset id: previews are never persisted, and the final
   * `image` event remains the only result. `index` is the upstream frame number.
   */
  | { type: 'image-preview'; image: { base64: string; mimeType: string }; index: number }
  | { type: 'sources'; sources: AiCitation[] }
  | { type: 'document-sources'; documents: AiDocumentSource[] }
  | { type: 'writing-draft' }
  | {
      type: 'memory-update'
      count: number
      scope?: 'account' | 'project'
      projectId?: string
      items?: Array<{ op?: 'added' | 'updated' | 'deleted'; slot?: string; text: string }>
    }
  | { type: 'done'; finishReason: 'stop' | 'image' }
  | { type: 'error'; code: string; message: string }

/** A validated inline citation with offsets into the rendered completion. */
export type AiCitation = {
  url: string
  title: string
  startIndex: number
  endIndex: number
}

/** A workplace document whose text was included in this response's context. */
export type AiDocumentSource = { documentId: string; title: string; truncated: boolean; citationOffsets?: number[] }
