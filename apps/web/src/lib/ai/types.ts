/** Shared AI assistant types for the client. No React or DOM state. */

import type { AiWebSource } from './citations'
import type { AiExploreVisual } from './explore'
import type { AiWritingDraft } from './writing-draft'

export type AiMode = 'auto' | 'chat' | 'image'
export type AiResolvedMode = Exclude<AiMode, 'auto'>
export type AiRole = 'user' | 'assistant'

/** A bounded excerpt from a specific assistant answer, attached to a follow-up. */
export type AiReplyQuote = { messageId: string; text: string }

/** Transient provenance for an explicitly selected workspace document. */
export type AiDocumentSource = { documentId: string; title: string; truncated: boolean; citationOffsets?: number[] }

export type AiFileMetadata = {
  id: string
  name: string
  mimeType: string
  size: number
}

/**
 * One attachment carried inline by a temporary request.
 *
 * A temporary draft never uploads a file, so its attachment has no durable id:
 * `id` is the browser-only UUID the draft staged in memory and also the
 * placeholder the transcript shows. The body is canonical base64 with no
 * `data:` prefix.
 */
export type AiTemporaryFileUpload = {
  id: string
  name: string
  base64: string
}

/**
 * The one prior picture a follow-up turn may offer as the next edit source.
 *
 * A regular chat names the persisted asset; a temporary draft can only send the
 * bytes it still holds in memory. Exactly one member is ever present, never an
 * empty string, and this is a request option only: no message ever stores it.
 */
export type AiImageContext = { assetId: string } | { base64: string }

/** The pixel dimensions an explicit image request may select. */
export type AiImageSize = '1024x1024' | '1024x1536' | '1536x1024'

/** The original input of a finished edit. Image and mask bytes stay outside history. */
export type AiImageEditReplay = {
  source: 'asset' | 'upload' | 'previous'
  id: string
  masked?: true
}

/** Optional Responses-tool inputs; omitted fields keep old servers compatible. */
export type AiRequestOptions = {
  /** Ask an explicit chat turn to be presented as a writing response. */
  writingMode?: boolean
  webSearch?: boolean
  fileIds?: string[]
  /**
   * Browser-only attachments resolved from RAM for a temporary turn. Present
   * only on `/ai/respond/temporary`; a durable `fileIds` entry is never mixed
   * into it.
   */
  temporaryFiles?: AiTemporaryFileUpload[]
  imageEditAssetId?: string
  /** Optional bare PNG base64 mask for the image edit. */
  imageEditMask?: string
  /** Requested pixel dimensions for an explicit image generation. */
  imageSize?: AiImageSize
  /**
   * The immediately preceding generated image a follow-up turn may edit.
   *
   * Never persisted and never part of an `AiMessage`; the turn that produced the
   * picture is the only source, resolved fresh for each request.
   */
  imageContext?: AiImageContext
  /**
   * The one newly attached raster a text turn may offer the image-intent
   * classifier as an automatic edit source.
   *
   * Set only for an `auto` turn that carries exactly one ready PNG/JPEG/WebP
   * upload as its sole file id, when no web search was requested. The server
   * authorizes the id and may answer with an edited image instead of text.
   * Inherited follow-up context, historical assets, and explicit modes never
   * name it. It is a request option only: a temporary turn resolves `fileIds`
   * into inline `temporaryFiles` under the same id, and the flag stays with it.
   */
  autoEditFileId?: string
  /** Allowlisted operator name for ordinary chat turns only. */
  model?: string
  /** Temporary drafts keep generated images in memory instead of persisting assets. */
  temporary?: boolean
  /** Whether personalized context may be sent; regular requests default to true. */
  personalized?: boolean
  /** Ask the server to consider this fresh user submission for automatic memory capture. */
  captureMemory?: boolean
  /**
   * Whether this turn should answer in the conversation's study mode.
   *
   * Optional only because an older server does not know the field: absent and
   * `false` are equivalent there, so the client omits `false` rather than
   * sending it. It is captured on each ordinary turn, so toggling the mode
   * never rewrites a request already in flight or a retry of it.
   */
  studyMode?: boolean
  /** Marks the turn as a rewrite rather than a fresh answer. */
  purpose?: 'rewrite'
  /**
   * One bounded excerpt the user selected from a document, quoted as evidence
   * for this explicit chat turn.
   *
   * Request-only: no message, chat, or version ever stores it. The server
   * accepts it only with an explicit chat request (never auto, image, or
   * rewrite) and hands it to the text model as inert reference data, so it is
   * trimmed and clipped to the server's 3600-character ceiling before sending.
   */
  documentQuote?: string
  /** Selected assistant answer excerpt supplied as inert context for this turn. */
  replyQuote?: AiReplyQuote
  /** Workspace document ids used as request-only chat context. */
  documentIds?: string[]
  /** The persisted chat this turn continues, when it belongs to one. */
  chatId?: string
  /**
   * The project the turn's chat belongs to, when known.
   *
   * Scopes project instructions/context for the answer. It is a request option
   * only: no message stores it.
   */
  projectId?: string
}

export type AiServiceStatus = {
  available: boolean
  imageAvailable: boolean
  chatModel: string | null
  /** Operator names the chat endpoint will accept; empty when unrestricted/unknown. */
  chatModels: string[]
  imageModel: string | null
  toolsAvailable: boolean
  toolModel: string | null
  imageEditAvailable: boolean
  limits: {
    messages: number
    messageChars: number
    totalChars: number
  }
}

export type AiServiceState = AiServiceStatus & {
  checked: boolean
  loading: boolean
  error: string
}

export type AiRequestMessage = {
  role: AiRole
  content: string
}

/** The client-side attachment for an assistant image message. */
export type AiImage = {
  /**
   * A data URL for inline/base64 results. Never written to transcript JSON;
   * only an explicit temporary-chat conversion uploads it out of band.
   */
  dataUrl?: string
  /** An HTTPS result URL. Never fetched by the API server. */
  url?: string
  /** A protected asset persisted by the server for this result. */
  assetId?: string
  mimeType?: string
}

export type AiMessageStatus = 'streaming' | 'complete' | 'error' | 'stopped'
export type AiSearchKind = 'automatic' | 'manual'

export type AiMessage = {
  id: string
  role: AiRole
  content: string
  /** Reply quote metadata remains separate from the user's literal question. */
  replyQuote?: AiReplyQuote
  /** Assistant-only writing draft carried by this turn. */
  writingDraft?: AiWritingDraft
  /** Assistant text should render in the writing surface after a confirmed writing turn. */
  presentation?: 'writing'
  kind?: 'text' | 'image'
  status?: AiMessageStatus
  /** Which branch actually answered, when known. */
  resolvedMode?: AiResolvedMode
  /** Whether this completed chat used an automatic or explicitly requested web search. */
  searchKind?: AiSearchKind
  /** The request that produced an image, retained for alt text and download. */
  imagePrompt?: string
  /** Pixel dimensions this image was generated at, when one was selected. */
  imageSize?: AiImageSize
  /**
   * The provider action that produced this picture: a fresh generation or an
   * edit of a source image.
   *
   * Older histories can omit the action. A known edit uses its original input
   * on regeneration, and a generation creates an independent image again.
   */
  imageAction?: 'generate' | 'edit'
  imageEditReplay?: AiImageEditReplay
  image?: AiImage
  error?: string
  /** Uploaded inputs associated with this turn, retained for follow-ups. */
  files?: AiFileMetadata[]
  /** Hosted-search citations for this answer, retained on reload. */
  sources?: AiWebSource[]
  /** Authorized document provenance for this answer; never persisted. */
  documentSources?: AiDocumentSource[]
}

export type AiPhase = 'idle' | 'classifying' | 'searching' | 'chatting' | 'image'

export type AiStreamEvent =
  | { type: 'status'; stage: 'classifying' | 'searching' | 'chatting' | 'generating-image'; mode: AiMode | AiResolvedMode; prompt?: string; searchKind?: AiSearchKind }
  | { type: 'delta'; text: string }
  | { type: 'sources'; sources: AiWebSource[] }
  | { type: 'document-sources'; documents: AiDocumentSource[] }
  /** Presentation-only confirmation that automatic memories changed. */
  | {
      type: 'memory-update'
      count: number
      scope?: 'account' | 'project'
      projectId?: string
      items?: Array<{ op?: 'added' | 'updated' | 'deleted'; slot?: string; text: string }>
    }
  /** The following successful assistant text turn belongs in the writing surface. */
  | { type: 'writing-draft' }
  /**
   * The final picture of an image turn.
   *
   * `action` reports the provider action the server actually performed, so a
   * regeneration can replay a generation as a generation. Optional because an
   * older server never sends it; only those two exact values are honoured.
   */
  | {
      type: 'image'
      image: { base64?: string; mimeType?: string; url?: string; assetId?: string }
      assetId?: string
      prompt: string
      action?: 'generate' | 'edit'
    }
  /**
   * One in-flight raster frame of the picture an image turn is drawing.
   *
   * Presentation-only: a preview is never an `AiMessage`, never persisted, and
   * never replayed by a retry. `index` is the preview slot (0 or 1); the client
   * ignores a frame whose slot is a duplicate or an earlier one.
   */
  | { type: 'image-preview'; image: { base64: string; mimeType: string }; index: number }
  | { type: 'done'; finishReason: 'stop' | 'image' }
  | { type: 'error'; code: string; message: string }

/* ---- projects ---- */

/**
 * How a project's chats may draw on past conversation.
 *
 * `project-only` keeps recall inside the same project; `default` also allows
 * opted-in saved account memories; `off` stops cross-chat recall entirely
 * while leaving explicitly uploaded sources usable.
 */
export type AiProjectMemoryMode = 'off' | 'project-only' | 'default'

/** One AI project: a named set of standing instructions for its chats. */
export type AiProject = {
  id: string
  name: string
  instructions: string
  updatedAt: string
  /** When this project was pinned by the caller; absent on older servers. */
  pinnedAt?: string | null
  /**
   * The project's cross-chat memory choice.
   *
   * Optional only for older servers: an absent field means `off`, which is why
   * the client treats silence as the most restrictive mode rather than
   * assuming project-wide recall.
   */
  memoryMode?: AiProjectMemoryMode
  /**
   * The caller's role on this project: owner, editor, or chat-only.
   *
   * Optional only for older servers: an absent role means `owner`, because a
   * project from before sharing belonged to exactly one caller. New servers
   * always send it.
   */
  role?: 'owner' | 'chat' | 'edit'
  /**
   * Whether this project has been shared with at least one other member.
   *
   * Optional only for older servers, where a project was never shared. New
   * servers always send it, so a missing field is read as `false` and only an
   * explicit `true` enables the shared-project surfaces.
   */
  isShared?: boolean
}

/** The writable fields of a project, for both create and update. */
export type AiProjectInput = {
  name: string
  instructions: string
  /** Omitted only by older callers; the server keeps its own default then. */
  memoryMode?: AiProjectMemoryMode
}

/**
 * One input a project keeps for reuse across its chats.
 *
 * `size` is the stored byte count the server reports, not the decoded length a
 * caller guesses from base64. A reply source has no bytes of its own, so the
 * server decides which text and type it carries.
 */
export type AiProjectSource = {
  id: string
  name: string
  kind: 'file' | 'text' | 'reply' | 'document'
  /** Present only for snapshots copied from a workspace document. */
  documentId?: string | null
  mimeType: string
  size: number
  createdAt: string
}

/** The three ways a caller can add a project source. */
export type AiProjectSourceInput =
  | { kind: 'file'; name: string; base64: string }
  | { kind: 'text'; name: string; text: string }
  | { kind: 'reply'; chatId: string; messageId: string }
  | { kind: 'document'; documentId: string }

/** One person with access to a shared project, as the members list reports them. */
export type AiProjectMember = {
  id: string
  name: string
  email: string
  role: 'owner' | 'chat' | 'edit'
  /** Whether this member is the caller, so a row can mark "you" without guessing. */
  isSelf: boolean
}

/* ---- persisted chat history ---- */

export type AiChatSummary = {
  id: string
  title: string
  archived: boolean
  updatedAt: string
  version: number
  /**
   * When this chat was pinned, or null when it is not pinned.
   *
   * Optional only for older servers: an absent field means "not pinned", which
   * is why the client normalises it to null instead of treating silence as an
   * error. Pinned chats sort ahead of ordinary ones while not archived.
   */
  pinnedAt?: string | null
  /**
   * The project this chat belongs to, or null when it belongs to none.
   *
   * Optional only for older servers: absent and malformed both mean "no
   * project", which is why `chatSummary` normalises it to null instead of
   * treating silence as an error.
   */
  projectId?: string | null
  /**
   * Whether the caller owns this chat.
   *
   * Optional only for older servers: absent means `true`, because every chat a
   * pre-sharing server returned belonged to its caller. A shared chat reports
   * `false` and carries `ownerName` with it.
   */
  owned?: boolean
  /** The owner's display name, present on a chat shared with the caller. */
  ownerName?: string
}

/** A persisted chat and, when present, the matching message excerpt. */
export type AiChatSearchHit = {
  id: string
  title: string
  archived: boolean
  updatedAt: string
  projectId: string | null
  projectName: string | null
  match: { messageId: string; before: string; text: string; after: string } | null
}

/** An alternative snapshot of the whole conversation. */
export type AiChatVersion = {
  id: string
  messages: AiMessage[]
}

export type AiChat = AiChatSummary & {
  mode: AiMode
  /**
   * The conversation's study mode.
   *
   * Optional only for older servers and test fixtures: an absent field reads as
   * off, which is also the default of a conversation that never turned it on.
   */
  studyMode?: boolean
  messages: AiMessage[]
  versions: AiChatVersion[]
}

export type AiChatSavePayload = {
  title: string
  mode: AiMode
  /**
   * The conversation's study mode.
   *
   * Optional only for older servers and test fixtures: absent reads as off. The
   * client always writes it, so a save, branch, or copy carries the mode the
   * conversation was in instead of silently resetting it.
   */
  studyMode?: boolean
  messages: AiMessage[]
  versions: AiChatVersion[]
  /**
   * The project a newly created chat joins, when one was chosen.
   *
   * Create-only: the update contract is strict, and moving a chat between
   * projects has its own endpoint (`/ai/chats/:id/project`), so
   * `AiChatUpdatePayload` omits this field rather than sending it on PUT.
   */
  projectId?: string
}

/** PUT /ai/chats/:id: the strict update body never carries `projectId`. */
export type AiChatUpdatePayload = Omit<AiChatSavePayload, 'projectId'> & {
  version: number
  archived: boolean
}

/* ---- generated image gallery ---- */

/** One persisted generated picture and the turn that produced it. */
export type AiImageGalleryItem = {
  /** Always a durable asset: an inline-only temporary result never enters the gallery. */
  image: AiImage & { assetId: string }
  chatId: string
  chatTitle: string
  messageId: string
  prompt: string
  createdAt: string
}

/** One cursor page of the gallery; `nextCursor` is null on the last page. */
export type AiImageGalleryPage = {
  items: AiImageGalleryItem[]
  nextCursor: string | null
}

/** One inline image an explicit temporary-chat conversion asks the server to persist. */
export type AiTemporaryImageUpload = {
  /** Opaque UUID placeholder written into image.assetId; the server rewrites it. */
  key: string
  /** Base64 body with the `data:` prefix removed. */
  base64: string
}

/**
 * One inline file a temporary-chat conversion asks the server to persist.
 *
 * The wire shape is identical to the streaming one: `id` is the browser-only
 * UUID the draft already wrote into `message.files[].id`, so the same staged
 * body can be replayed without a translation step.
 */
export type AiTemporaryFileUploadPayload = AiTemporaryFileUpload

/** POST /ai/chats/import-temporary: one transactional conversion of a temporary draft. */
export type AiChatImportTemporaryPayload = {
  /** Client-generated UUID, stable across retries of the same failed draft. */
  id: string
  /**
   * The draft transcript. Deliberately without `projectId`: a temporary import
   * is not a create-with-project path, so its chat body keeps the original
   * fields and cannot accept one.
   */
  chat: Omit<AiChatSavePayload, 'projectId'>
  /**
   * Inline generated images. Empty when the draft only carries staged files;
   * the server accepts `images: []` for a file-only conversion.
   */
  images: AiTemporaryImageUpload[]
  /** Staged attachments referenced by a message or version snapshot. */
  files?: AiTemporaryFileUploadPayload[]
}

export type AiChatSaveState = 'idle' | 'saving' | 'saved' | 'error' | 'conflict'

/** One node of a `tree` visual; `children`, when present, keep source order. */
export type AiVisualTreeNode = {
  label: string
  note?: string
  children?: AiVisualTreeNode[]
}

export type AiVisual =
  | { type: 'flow'; title: string; steps: string[] }
  | { type: 'bar'; title: string; items: Array<{ label: string; value: number }>; unit?: string }
  | { type: 'line'; title: string; items: Array<{ label: string; value: number }>; unit?: string }
  | { type: 'pie'; title: string; items: Array<{ label: string; value: number }>; unit?: string }
  | { type: 'scatter'; title: string; xLabel: string; yLabel: string; items: Array<{ label: string; x: number; y: number }> }
  | { type: 'tree'; title: string; root: AiVisualTreeNode }
  /** A fixed-topic exploration; its table and validation live in `explore.ts`. */
  | AiExploreVisual

export type AssistantSegment =
  | { kind: 'markdown'; html: string }
  | { kind: 'visual'; visual: AiVisual }

/* ---- operator provider settings ---- */

/** The two assistant surfaces, configured and reported independently. */
export type AiProviderKind = 'chat' | 'image'

/**
 * One surface's effective provider configuration.
 *
 * `source` says where the values came from: `workspace` for an override saved
 * through the settings endpoints, `environment` for the deployment's own
 * configuration, and `none` when nothing is configured at all. A settings
 * screen reads it to tell an inherited surface from an overridden one, or from
 * one that has no provider it could reach.
 *
 * The API key is deliberately not a field here. `hasKey` is the only thing the
 * browser is told about the secret, so a stored credential can be replaced but
 * never read back out.
 */
export type AiProviderEntry = {
  source: 'workspace' | 'environment' | 'none'
  baseUrl: string
  model: string
  hasKey: boolean
  /** The Responses-tool model, when this surface reports one. */
  responsesModel?: string
  /** Whether the image upstream's edit endpoint is enabled, when reported. */
  imageEditEnabled?: boolean
}

/**
 * Both surfaces together, plus whether the caller may change them.
 *
 * `writable` is false for a caller allowed to read the configuration but not to
 * save or reset it; the settings screen hides its controls then rather than
 * offering a button that is certain to fail.
 */
export type AiProviderSettings = {
  writable: boolean
  chat: AiProviderEntry
  image: AiProviderEntry
}

/**
 * The fields one save may write.
 *
 * `apiKey` is write-only: the reply can only report `hasKey`, so a save that
 * omits the key keeps the secret already stored and a present value replaces
 * it. The remaining fields replace the surface configuration as a whole, which
 * is why they are not individually optional.
 */
export type AiProviderInput = {
  baseUrl: string
  model: string
  apiKey?: string
  responsesModel?: string
  imageEditEnabled?: boolean
}
