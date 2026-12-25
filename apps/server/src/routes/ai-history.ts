import { Buffer } from 'node:buffer'
import type { FastifyInstance, FastifyReply } from 'fastify'
import sharp from 'sharp'
import { z } from 'zod'
import { pool } from '../core/db.js'
import { fail, parse } from '../core/http.js'
import type { AuthRequest } from '../core/types.js'
import {
  AI_ASSET_LIMITS, assertOwnedAiAssets, listAiImageGallery, persistAiImageAsset,
  setAiImageGalleryHidden,
} from '../domain/ai-assets.js'
import { assertOwnedAiChatFiles, createAiChatFile } from '../domain/ai-files.js'
import { loadSharedChatImage } from '../domain/ai-shared-chat-assets.js'
import {
  AI_FILE_LIMITS, AI_FILE_MIME_TYPES, AI_IMAGE_SIZES, AI_LIMITS, rasterKind, replyQuoteSchema, safeCitationUrl, safeImageUrl,
} from '../lib/ai/index.js'
import { parseAiInlineFile, type AiFileMetadata, type AiStoredFile } from '../lib/ai/files.js'
import type { AiMode } from '../lib/ai/types.js'
import { schema } from '../lib/schema.js'
import { contentSchema } from './schemas.js'
import type { RouteDeps } from './deps.js'

/**
 * ChatGPT-style chat history.
 *
 * Unassigned conversations are still private to their author: every statement
 * that touches one filters on both `workspace_id` and `user_id`, with no
 * administrator bypass. A conversation filed under a shared project is readable
 * by every member of that project (see `ai_project_access`); writes stay with
 * the author, who must still hold current access to the project. Message bodies
 * and titles never leave the rows those rules expose, and the only image payload
 * accepted in a transcript is a reference to an already-owned asset or a bounded
 * HTTPS URL. Base64 never enters the transcript.
 */
const CHAT_LIMITS = {
  titleChars: 500,
  idChars: 128,
  messages: 160,
  versions: 12,
  errorChars: 2_000,
  // The route's 2 MiB body limit is the outer cap; this keeps a valid-looking
  // request from filling a row with far more transcript than the UI can use.
  totalChars: 1_800_000,
} as const

const CHAT_BODY_LIMIT = 2 * 1024 * 1024

/**
 * Serialized ceiling for one writing draft's editor JSON.
 *
 * A draft is the editor document an assistant turn proposes, stored with the
 * message that produced it. It is not a saved document of its own, so this is
 * the only cap it gets; the transcript budget below counts it as well.
 */
const WRITING_DRAFT_CHARS = 240_000

/**
 * Temporary-chat conversion.
 *
 * A temporary draft keeps its generated images inline as `data:` URLs, because
 * it never reaches the asset table; input files it attached are inline there
 * too. Saving it therefore has to carry those bytes once, in a single request,
 * and either store the conversation with every image and file or store nothing.
 * `nginx` raises `client_max_body_size` to 90 MiB for exactly this path
 * (`apps/web/nginx.conf`); the two numbers are one contract — the body limit
 * below is the smaller of the two, so nginx never answers 413 first.
 */
const IMPORT_BODY_LIMIT = 90 * 1024 * 1024
/** Metadata ceiling: title, transcript, and JSON envelope, without byte payloads. */
const IMPORT_METADATA_LIMIT = 2 * 1024 * 1024
/** Aggregate decoded image ceiling, checked from base64 lengths before decoding. */
const IMPORT_IMAGE_BYTES = 32 * 1024 * 1024
const IMPORT_IMAGE_MAX = 64
/**
 * File ceilings mirror `AI_FILE_LIMITS` (8 MiB each) but allow one import to
 * carry the 64 files a temporary draft can hold in total.
 */
const IMPORT_FILE_BYTES = 32 * 1024 * 1024
const IMPORT_FILE_MAX = 64

const idSchema = z.string().trim().min(1).max(CHAT_LIMITS.idChars)
const modeSchema = z.enum(['auto', 'chat', 'image'])
const mimeSchema = z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif'])
const imageUrlSchema = z.string().max(AI_ASSET_LIMITS.maxUrlChars).refine(
  (value) => safeImageUrl(value) !== null,
  { message: 'Image URL must be a credential-free HTTPS URL.' },
)

const imageSchema = z.object({
  assetId: z.string().uuid().optional(),
  url: imageUrlSchema.optional(),
  mimeType: mimeSchema.optional(),
}).strict()

const imageEditReplaySchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('asset'), id: z.string().uuid(), masked: z.literal(true).optional() }).strict(),
  z.object({ source: z.literal('upload'), id: z.string().uuid(), masked: z.literal(true).optional() }).strict(),
  z.object({ source: z.literal('previous'), id: idSchema, masked: z.literal(true).optional() }).strict(),
])

/**
 * Optional tool metadata persisted with a message. Sources are validated as
 * credential-free HTTP(S) URLs and file ids are checked against the owner's
 * rows before the transcript is written.
 */
const sourceSchema = z.object({
  url: z.string().max(4_096).refine(
    (value) => safeCitationUrl(value) !== null,
    { message: 'Citation URL must be a credential-free HTTP(S) URL.' },
  ),
  title: z.string().trim().min(1).max(4_096),
  startIndex: z.number().int().nonnegative(),
  endIndex: z.number().int().nonnegative(),
}).strict().refine((value) => value.endIndex > value.startIndex, {
  message: 'Citation endIndex must be greater than startIndex.',
  path: ['endIndex'],
})

const fileMimeSchema = z.enum(AI_FILE_MIME_TYPES as unknown as [string, ...string[]])
const fileSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(AI_FILE_LIMITS.maxNameChars),
  mimeType: fileMimeSchema,
  size: z.number().int().positive().max(AI_FILE_LIMITS.maxBytes),
}).strict()

/**
 * The editor document an assistant turn proposed, persisted alongside the
 * message that produced it. Private editor revisions travel with the draft so
 * the owner can revisit earlier work after reopening the conversation.
 *
 * `content` is the same `{ schemaVersion: 1, doc }` envelope every document
 * route stores, so it reuses `contentSchema` instead of re-declaring it: the
 * envelope stays `passthrough` there, while this outer wrapper is strict so no
 * unknown field rides along with a draft. The title may be blank, because a
 * draft is written into the message before it has a title.
 */
const writingDraftRevisionSchema = z.object({
  id: idSchema,
  createdAt: z.string().datetime(),
  title: z.string().max(CHAT_LIMITS.titleChars),
  content: contentSchema,
}).strict().superRefine((value, context) => {
  if (JSON.stringify(value.content).length > WRITING_DRAFT_CHARS) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: `A writing draft revision is limited to ${WRITING_DRAFT_CHARS} characters of editor JSON.`,
      path: ['content'],
    })
  }

  try {
    schema.nodeFromJSON(value.content.doc).check()
  } catch {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A writing draft revision must be a valid editor document.',
      path: ['content', 'doc'],
    })
  }
})

const writingDraftSchema = z.object({
  title: z.string().max(CHAT_LIMITS.titleChars),
  content: contentSchema,
  history: z.array(writingDraftRevisionSchema).max(5).optional(),
}).strict().superRefine((value, context) => {
  const currentContentChars = JSON.stringify(value.content).length
  const historyContentChars = value.history?.reduce(
    (total, revision) => total + revision.title.length + JSON.stringify(revision.content).length,
    0,
  ) ?? 0
  if (currentContentChars + historyContentChars > WRITING_DRAFT_CHARS) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: `A writing draft and its revisions are limited to ${WRITING_DRAFT_CHARS} characters of editor JSON and titles.`,
      path: ['history'],
    })
  }

  const revisionIds = value.history?.map((revision) => revision.id) ?? []
  if (new Set(revisionIds).size !== revisionIds.length) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Writing draft revision ids must be unique.',
      path: ['history'],
    })
  }
  if (value.history?.some((revision, index, revisions) => index > 0
    && Date.parse(revision.createdAt) < Date.parse(revisions[index - 1]!.createdAt))) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Writing draft revisions must be ordered from oldest to newest.',
      path: ['history'],
    })
  }

  // The outer envelope check proves the fields, while this checks the node
  // tree. Reopening a malformed snapshot would crash the draft editor.
  try {
    schema.nodeFromJSON(value.content.doc).check()
  } catch {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'A writing draft must be a valid editor document.',
      path: ['content', 'doc'],
    })
  }
})

const messageSchema = z.object({
  id: idSchema,
  role: z.enum(['user', 'assistant']),
  // The assistant can stream up to 60k characters; a saved transcript may also
  // contain an empty assistant shell while a branch is stopped.
  content: z.string().max(AI_LIMITS.outputChars),
  /** User-supplied excerpt of a prior assistant reply; the id is opaque metadata. */
  replyQuote: replyQuoteSchema.optional(),
  kind: z.enum(['text', 'image']).optional(),
  status: z.enum(['streaming', 'complete', 'error', 'stopped']).optional(),
  resolvedMode: z.enum(['chat', 'image']).optional(),
  searchKind: z.enum(['automatic', 'manual']).optional(),
  imagePrompt: z.string().max(AI_LIMITS.imagePromptChars).optional(),
  /**
   * The output size the image turn was generated or edited with, when the client
   * asked for one. It describes an image result, so it is only valid on an
   * assistant image message; anything else would record a request parameter on a
   * turn that could never have produced an image with it.
   */
  imageSize: z.enum(AI_IMAGE_SIZES).optional(),
  /**
   * Whether the assistant image turn generated an independent image or edited
   * its source. Like `imageSize`, it describes an image result and is refused on
   * any other turn. Optional, so a transcript written before this field existed
   * still loads and saves unchanged.
   */
  imageAction: z.enum(['generate', 'edit']).optional(),
  imageEditReplay: imageEditReplaySchema.optional(),
  image: imageSchema.optional(),
  error: z.string().max(CHAT_LIMITS.errorChars).optional(),
  sources: z.array(sourceSchema).max(30).optional(),
  files: z.array(fileSchema).max(AI_FILE_LIMITS.maxFilesPerResponse).optional(),
  writingDraft: writingDraftSchema.optional(),
  /** Presentation hint for a completed assistant manuscript; preserved by save and share projections. */
  presentation: z.enum(['writing']).optional(),
}).strict().superRefine((message, context) => {
  if (message.presentation && !(message.role === 'assistant' && message.kind !== 'image' && message.status === 'complete')) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Writing presentation requires a completed assistant text message.',
      path: ['presentation'],
    })
  }
  if (message.replyQuote && (message.role !== 'user' || message.kind === 'image')) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Only a user text message can carry a reply quote.',
      path: ['replyQuote'],
    })
  }
  // An output size belongs to the image result it produced, so it only makes
  // sense on an assistant image turn. This is checked before the draft return
  // below, because an invalid size must be refused even when no draft is present.
  if (message.imageSize && !(message.role === 'assistant' && message.kind === 'image')) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Only an assistant image message can carry an image size.',
      path: ['imageSize'],
    })
  }
  // The action describes how the recorded image was produced, so it follows the
  // same rule as the size: an assistant image turn only, on no other message.
  if (message.imageAction && !(message.role === 'assistant' && message.kind === 'image')) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Only an assistant image message can carry an image action.',
      path: ['imageAction'],
    })
  }
  if (message.imageEditReplay && !(message.role === 'assistant'
    && message.kind === 'image'
    && message.status === 'complete'
    && message.image
    && message.imageAction === 'edit')) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Image edit replay metadata requires a completed assistant edit image.',
      path: ['imageEditReplay'],
    })
  }
  if (message.searchKind && (message.role !== 'assistant' || message.kind === 'image' || message.resolvedMode === 'image')) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Search metadata belongs to an assistant text message.',
      path: ['searchKind'],
    })
  }
  // A draft is the assistant's proposal to write a document, so it only belongs
  // on an assistant text turn. A user message or an image result carrying one
  // would never be rendered and would only consume the transcript budget.
  if (!message.writingDraft) return
  if (message.role !== 'assistant') {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'Only an assistant message can carry a writing draft.',
      path: ['writingDraft'],
    })
  } else if (message.kind === 'image') {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'An image message cannot carry a writing draft.',
      path: ['writingDraft'],
    })
  }
})

const messageListSchema = z.array(messageSchema).max(CHAT_LIMITS.messages).superRefine((messages, context) => {
  const earlierImages = new Set<string>()
  messages.forEach((message, index) => {
    if (message.imageEditReplay?.source === 'previous' && !earlierImages.has(message.imageEditReplay.id)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'A previous-image replay must reference an earlier finished assistant image in this branch.',
        path: [index, 'imageEditReplay', 'id'],
      })
    }
    if (message.role === 'assistant' && (message.status === 'complete' || message.status === undefined)
      && (message.image?.assetId || message.image?.url)) earlierImages.add(message.id)
  })
})

const versionSchema = z.object({
  id: idSchema,
  messages: messageListSchema,
}).strict()

type ChatMessage = z.infer<typeof messageSchema>
type ChatVersion = z.infer<typeof versionSchema>

/** Characters one message contributes to the transcript budget. */
function messageChars(message: ChatMessage): number {
  const draft = message.writingDraft
  return message.content.length
    + (message.replyQuote ? message.replyQuote.messageId.length + message.replyQuote.text.length : 0)
    + (message.imagePrompt?.length ?? 0)
    + (message.error?.length ?? 0)
    + (message.imageEditReplay?.id.length ?? 0)
    // The draft's title and its serialized editor JSON count toward the budget;
    // `JSON.stringify` is safe here because the schema already proved the value
    // is a plain JSON object and bounded it above.
    + (draft ? draft.title.length + JSON.stringify(draft.content).length
      + (draft.history?.reduce((total, revision) => total
        + revision.id.length
        + revision.createdAt.length
        + revision.title.length
        + JSON.stringify(revision.content).length, 0) ?? 0) : 0)
}

/**
 * Budget spent by the live transcript and every saved version together. Both
 * lists are walked here rather than concatenated, because this runs on every
 * write and the copies would be wasted; {@link allMessages} exists for the call
 * sites that genuinely need one flat list.
 */
function totalChars(messages: readonly ChatMessage[], versions: readonly ChatVersion[]): number {
  let total = 0
  for (const message of messages) total += messageChars(message)
  for (const version of versions) {
    for (const message of version.messages) total += messageChars(message)
  }
  return total
}

function transcriptLimit(
  value: { messages: ChatMessage[]; versions: ChatVersion[] },
  context: z.RefinementCtx,
): void {
  if (totalChars(value.messages, value.versions) > CHAT_LIMITS.totalChars) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Chat transcript is too large.', path: ['messages'] })
  }
}

/**
 * The transcript fields shared by both create bodies.
 *
 * `createSchema` is also the `chat` member of a temporary import, which must
 * never choose a project: a temporary draft has no project at all, and its
 * conversion always leaves the new row unassigned.
 */
const createChatShape = {
  title: z.string().trim().max(CHAT_LIMITS.titleChars),
  mode: modeSchema,
  /**
   * Whether the new conversation is a study session. Optional so a client that
   * predates Study Mode keeps working; the route stores `false` when it is
   * absent. The flag is a chat property, not a per-message one.
   */
  studyMode: z.boolean().optional(),
  messages: messageListSchema,
  versions: z.array(versionSchema).max(CHAT_LIMITS.versions),
}

const createSchema = z.object(createChatShape).strict().superRefine(transcriptLimit)

/**
 * The create route's body: the same strict transcript contract plus an optional
 * project to file the new chat under. It is a separate schema so the import
 * body keeps refusing `projectId` at the shape level.
 */
const createWithProjectSchema = z.object({
  ...createChatShape,
  projectId: z.string().uuid().optional(),
}).strict().superRefine(transcriptLimit)

/**
 * One image body carried by a temporary-chat conversion. `key` is the opaque
 * UUID placeholder the draft already put in `image.assetId`; the server maps it
 * to a real asset id in the same transaction.
 */
const importImageSchema = z.object({
  key: z.string().uuid(),
  base64: z.string().min(1).max(AI_LIMITS.imageBase64Chars),
}).strict()

/**
 * One input file carried by a temporary-chat conversion. `id` is the opaque
 * UUID placeholder the draft already wrote into `files[].id`; the server maps it
 * to the durable row created for this import. The shape here is only the
 * envelope — `parseAiInlineFile` owns filename sanitising, base64 decoding and
 * magic-byte typing, so no client MIME label is trusted.
 */
const importFileSchema = z.object({
  id: z.string().uuid(),
  name: z.string().max(1_024),
  base64: z.string().min(1).max(AI_FILE_LIMITS.uploadBodyLimit),
}).strict()

const importSchema = z.object({
  id: z.string().uuid(),
  chat: createSchema,
  images: z.array(importImageSchema).max(IMPORT_IMAGE_MAX),
  files: z.array(importFileSchema).max(IMPORT_FILE_MAX).optional(),
}).strict().refine(
  (value) => value.images.length > 0 || (value.files?.length ?? 0) > 0,
  { message: 'An import needs at least one inline image or file.', path: ['images'] },
)

const updateSchema = z.object({
  version: z.number().int().positive().max(2_147_483_646),
  title: z.string().trim().max(CHAT_LIMITS.titleChars),
  archived: z.boolean(),
  mode: modeSchema,
  /**
   * Optional so an older client that omits it keeps the stored value instead of
   * turning Study Mode off on every save; see the PUT statement's COALESCE.
   */
  studyMode: z.boolean().optional(),
  messages: messageListSchema,
  versions: z.array(versionSchema).max(CHAT_LIMITS.versions),
}).strict().superRefine(transcriptLimit)

const listQuerySchema = z.object({
  q: z.string().trim().max(CHAT_LIMITS.titleChars).optional(),
  archived: z.enum(['true', 'false']).default('false'),
  /** Narrows the list to one project; absent means the unassigned chats. */
  projectId: z.string().uuid().optional(),
  pinned: z.enum(['true', 'false']).optional(),
})

const globalSearchQuerySchema = z.object({ q: z.string().trim().max(CHAT_LIMITS.titleChars).optional() }).strict()

/** The detail route's access rule, shared with global search. */
function chatReadPredicate(workspace: string, user: string): string {
  return `c.workspace_id = ${workspace} AND (
    (c.project_id IS NULL AND c.user_id = ${user})
    OR (
      c.project_id IS NOT NULL AND (
        (NOT c.archived AND EXISTS (
          SELECT 1 FROM ai_project_access AS access
          WHERE access.project_id = c.project_id
            AND access.workspace_id = c.workspace_id
            AND access.user_id = ${user}
        ))
        OR (c.archived AND c.user_id = ${user})
      )
    )
  )`
}

const idParamsSchema = z.object({ id: z.string().uuid() }).strict()

/**
 * `?thumbnail=1` asks the asset route for a downscaled preview instead of the
 * original bytes. Anything else — a repeated parameter that became an array, a
 * stray value — is ignored, so an odd query string still yields the full image
 * rather than an error the gallery could not recover from. Unknown keys are
 * simply dropped, which keeps a cache-busting parameter harmless.
 */
const assetQuerySchema = z.object({ thumbnail: z.string().optional() })

/**
 * The gallery cursor is the asset id of the last tile already shown. A value
 * that is not a UUID is refused up front: passing it through would reach the
 * query as an uncastable parameter rather than as a plain miss.
 *
 * `hidden` picks the visible tiles (absent or `false`) or the tiles the owner
 * hid from the gallery (`true`); any other value is refused rather than
 * guessed at.
 */
const galleryQuerySchema = z.object({
  cursor: z.string().uuid().optional(),
  hidden: z.enum(['true', 'false']).optional(),
}).strict()

/** The only accepted body for the gallery visibility switch. */
const galleryVisibilitySchema = z.object({ hidden: z.boolean() }).strict()

/** The only accepted body for the chat pin switch. */
const pinSchema = z.object({ pinned: z.boolean() }).strict()

/** The only accepted body for the chat project switch. */
const chatProjectSchema = z.object({ projectId: z.string().uuid().nullable() }).strict()

/** One decoded thumbnail may not exceed this many source pixels (8 MP). */
const THUMBNAIL_INPUT_PIXELS = 8_388_608
const THUMBNAIL_SIZE = 320
const THUMBNAIL_QUALITY = 78

type ChatSummary = {
  id: string
  title: string
  archived: boolean
  updatedAt: Date
  pinnedAt: Date | null
  version: number
  projectId: string | null
  /**
   * Whether the caller authored this conversation.
   *
   * Only list and detail resolve it; a create, update, pin, move or import
   * response omits it, and the client treats an absent value as `true`.
   */
  owned?: boolean
  /**
   * The author's display name.
   *
   * Resolved by the same authorized query that returns the row, never by a
   * follow-up lookup of an arbitrary user id. Absent from write responses.
   */
  ownerName?: string | null
}

type ChatRecord = ChatSummary & {
  mode: AiMode
  /** Chat-level Study Mode flag; always resolved from `ai_chats.study_mode`. */
  studyMode: boolean
  messages: ChatMessage[]
  versions: ChatVersion[]
}

type AssetRow = {
  mimeType: string | null
  data: Buffer | null
  url: string | null
}

function chatJson(row: ChatRecord): ChatRecord {
  const messages = row.owned === false ? withoutPrivateConversationMetadata(row.messages) : row.messages
  const versions = row.owned === false
    ? row.versions.map((version) => ({ ...version, messages: withoutPrivateConversationMetadata(version.messages) }))
    : row.versions
  return {
    id: row.id,
    title: row.title,
    archived: row.archived,
    updatedAt: row.updatedAt,
    pinnedAt: row.pinnedAt,
    version: row.version,
    projectId: row.projectId,
    // Ownership metadata exists only on rows selected through the authorized
    // list/detail projections. Write responses leave both fields absent, which
    // the client already reads as "owned by me".
    ...(row.owned === undefined ? {} : { owned: row.owned }),
    ...(row.ownerName === undefined ? {} : { ownerName: row.ownerName }),
    mode: row.mode,
    studyMode: row.studyMode,
    messages,
    versions,
  }
}

function withoutPrivateConversationMetadata(messages: readonly ChatMessage[]): ChatMessage[] {
  return messages.map(({ imageEditReplay: _privateReplay, writingDraft, ...message }) => ({
    ...message,
    ...(writingDraft
      ? { writingDraft: { title: writingDraft.title, content: writingDraft.content } }
      : {}),
  }))
}

function collectAssetIds(messages: readonly ChatMessage[], versions: readonly ChatVersion[]): string[] {
  const ids: string[] = []
  const add = (list: readonly ChatMessage[]) => {
    for (const message of list) {
      const assetId = message.image?.assetId
      if (assetId) ids.push(assetId)
      if (message.imageEditReplay?.source === 'asset') ids.push(message.imageEditReplay.id)
    }
  }
  add(messages)
  for (const version of versions) add(version.messages)
  return ids
}

/** Every file id referenced by either the live transcript or a saved version. */
function collectFileIds(messages: readonly ChatMessage[], versions: readonly ChatVersion[]): string[] {
  const ids: string[] = []
  for (const message of allMessages(messages, versions)) {
    for (const file of message.files ?? []) ids.push(file.id)
    if (message.imageEditReplay?.source === 'upload') ids.push(message.imageEditReplay.id)
  }
  return ids
}

/** Live messages first, then every saved version's messages. */
function allMessages(
  messages: readonly ChatMessage[],
  versions: readonly ChatVersion[],
): ChatMessage[] {
  const all = [...messages]
  for (const version of versions) all.push(...version.messages)
  return all
}

/**
 * Decoded byte count implied by a base64 string, computed from its length so an
 * oversized batch is refused before anything is allocated or decoded.
 */
function base64Bytes(value: string): number {
  const payload = value.trim().replace(/\s+/g, '')
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding)
}

function noStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'no-store')
}

/**
 * A project deleted between an access check and the write that names it
 * arrives as the foreign key's violation rather than as a missing row. It is
 * answered with the same generic 404 a missing project gets, so the response
 * never depends on which side of the race the request landed.
 *
 * `ai_chats_project_owner` is the pre-sharing constraint still present on a
 * database that has not replayed migration 018 yet; the narrowed
 * `ai_chats_project_workspace` is the one today's schema uses.
 */
function isProjectForeignKeyViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  if (code !== '23503') return false
  const constraint = (error as { constraint?: unknown }).constraint
  return constraint === 'ai_chats_project_workspace' || constraint === 'ai_chats_project_owner'
}

/**
 * Rewrites the per-request placeholder keys of one message list to the durable
 * asset and file rows created for this import.
 *
 * An imported image placeholder is canonicalized to `{ assetId }` alone:
 * whatever `url` or `mimeType` the temporary draft carried described the
 * placeholder, not the stored bytes, and `AiImageResult` prefers `url` over
 * `assetId`, so a surviving placeholder URL would hide the asset that was just
 * persisted. The stored asset's sniffed `Content-Type` reaches the browser
 * through the asset GET instead.
 *
 * An imported file placeholder is replaced by the stored row's metadata
 * (`id`, `name`, `mimeType`, `size`) — never by the bytes, and never with the
 * client's own labels, which the temporary draft may have made up. Anything
 * whose key has no stored row — a plain asset/file id, or a link built
 * earlier — is passed through untouched rather than invented or dropped.
 */
function rewriteInlineKeys(
  messages: readonly ChatMessage[],
  assets: ReadonlyMap<string, string>,
  files: ReadonlyMap<string, AiFileMetadata>,
): ChatMessage[] {
  return messages.map((message) => {
    const fileList = message.files
    // A placeholder id is canonicalized to the stored row's metadata, so the
    // transcript never repeats a client-supplied name, mime type or size. Only
    // id/name/mimeType/size survive — the bytes stay in the file table.
    const rewritten = fileList?.map((file) => files.get(file.id) ?? file)
    const filesChanged = rewritten !== undefined
      && rewritten.some((file, index) => file !== fileList![index])
    const image = message.image
    const mapped = image?.assetId ? assets.get(image.assetId) : undefined
    const replay = message.imageEditReplay
    const mappedReplay = replay?.source === 'asset'
      ? assets.get(replay.id)
      : replay?.source === 'upload' ? files.get(replay.id)?.id : undefined
    if (!mapped && !filesChanged && !mappedReplay) return message
    return {
      ...message,
      ...(filesChanged ? { files: rewritten } : {}),
      ...(mapped ? { image: { assetId: mapped } } : {}),
      ...(mappedReplay && replay ? { imageEditReplay: { ...replay, id: mappedReplay } } : {}),
    }
  })
}

export function registerAiHistoryRoutes(app: FastifyInstance, deps: RouteDeps) {
  const readHandlers = [deps.authenticate.preHandler, deps.rateLimit(300, 60_000)]
  const writeHandlers = [deps.authenticate.preHandler, deps.rateLimit(120, 60_000)]

  // Registered before `/chats/:id`; a literal segment wins in Fastify anyway,
  // but keeping it first makes the route table read in matching order.
  app.get(
    '/api/v1/ai/chats/assets/:id',
    { preHandler: [deps.authenticate.preHandler, deps.rateLimit(600, 60_000)] },
    async (request, reply) => {
      noStore(reply)
      reply.header('X-Content-Type-Options', 'nosniff')
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Asset id must be a UUID.')
      const query = parse(assetQuerySchema, request.query)
      const auth = request as AuthRequest

      const result = await pool.query<AssetRow>(
        `SELECT mime_type AS "mimeType", data, url FROM ai_chat_assets
         WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
        [params.id, auth.user.workspaceId, auth.user.sub],
      )
      // Owner rows are always served first. Only another owner's row can reach
      // the read-only project-sharing fallback.
      let asset: AssetRow | null = result.rows[0] ?? null
      if (!asset) {
        asset = await loadSharedChatImage({
          workspaceId: auth.user.workspaceId,
          userId: auth.user.sub,
          id: params.id,
        })
      }
      if (!asset) return fail(reply, 404, 'ASSET_NOT_FOUND', 'Image asset was not found.')
      if (asset.url) {
        const safe = safeImageUrl(asset.url)
        if (!safe) return fail(reply, 404, 'ASSET_NOT_FOUND', 'Image asset was not found.')
        // A remote URL has no bytes here to re-encode, and proxying it would
        // mean this server fetching a third-party host. The redirect is the same
        // answer for both the tile and the full-size view; the browser scales it.
        return reply.redirect(safe, 302)
      }
      if (!asset.data || !asset.mimeType) return fail(reply, 404, 'ASSET_NOT_FOUND', 'Image asset was not found.')

      // `?thumbnail=1` always enters this branch: a request that asked for a
      // preview is answered with a preview or an error, never with the original
      // bytes wearing thumbnail headers.
      if (query?.thumbnail === '1') {
        // Only a validated raster is decoded by sharp. The MIME label came from
        // magic-byte sniffing at write time, but if the bytes no longer sniff as
        // that same type the row is refused here rather than handed to the
        // decoder as something else.
        if (rasterKind(asset.data)?.mimeType !== asset.mimeType) {
          return fail(reply, 422, 'THUMBNAIL_UNAVAILABLE', 'A preview could not be generated for this image.')
        }
        let thumbnail: Buffer
        try {
          thumbnail = await sharp(asset.data, {
            // A decompression bomb is refused before sharp allocates for it.
            limitInputPixels: THUMBNAIL_INPUT_PIXELS,
            animated: false,
          })
            .autoOrient()
            .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: 'inside', withoutEnlargement: true })
            .webp({ quality: THUMBNAIL_QUALITY })
            .toBuffer()
        } catch {
          // A generic 422 (the JSON error envelope from `fail`): never the
          // original bytes wearing a thumbnail's headers, and never a decoder
          // message that leaks details.
          return fail(reply, 422, 'THUMBNAIL_UNAVAILABLE', 'A preview could not be generated for this image.')
        }
        reply.header('Content-Type', 'image/webp')
        reply.header('Content-Length', String(thumbnail.length))
        reply.header('Content-Disposition', 'inline')
        return reply.send(thumbnail)
      }

      reply.header('Content-Type', asset.mimeType)
      reply.header('Content-Length', String(asset.data.length))
      reply.header('Content-Disposition', 'inline')
      return reply.send(asset.data)
    },
  )

  /**
   * Private image gallery: every owned asset reachable from a live assistant
   * turn, newest first, one page at a time.
   *
   * Declared before the dynamic `/chats/:id` route so the literal `images`
   * segment can never be mistaken for a chat id. Only metadata is returned —
   * asset id, MIME label, stored URL, chat and message ids, the prompt and the
   * asset's creation time. The pixels come from the asset route above, which
   * serves a `?thumbnail=1` preview on demand. `?hidden=true` lists the tiles
   * the owner hid instead of the visible ones; the cursor still resolves
   * against the asset row itself, so it keeps working across a visibility
   * change.
   */
  app.get('/api/v1/ai/chats/images', { preHandler: readHandlers }, async (request, reply) => {
    noStore(reply)
    const query = parse(galleryQuerySchema, request.query)
    if (!query) return fail(reply, 400, 'INVALID_CURSOR', 'cursor must be a UUID.')
    const auth = request as AuthRequest

    const page = await listAiImageGallery({
      workspaceId: auth.user.workspaceId,
      userId: auth.user.sub,
      ...(query.cursor ? { cursor: query.cursor } : {}),
      hidden: query.hidden === 'true',
    })
    return { items: page.items, nextCursor: page.nextCursor }
  })

  /**
   * Hides one owned asset from the gallery, or brings it back.
   *
   * The body is only `{ hidden }`; the asset id in the path is matched against
   * id, workspace and user together, so an unknown asset and somebody else's
   * asset both answer the same 404. Nothing but the visibility column changes —
   * bytes stay stored and chats keep rendering the image — and repeating the
   * same request is harmless, which is what makes the switch safe to retry.
   */
  app.put(
    '/api/v1/ai/chats/images/:id/visibility',
    { preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Asset id must be a UUID.')
      const input = parse(galleryVisibilitySchema, request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', 'hidden must be a boolean.')
      const auth = request as AuthRequest

      const matched = await setAiImageGalleryHidden({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        assetId: params.id,
        hidden: input.hidden,
      })
      if (!matched) return fail(reply, 404, 'ASSET_NOT_FOUND', 'Image asset was not found.')
      return { hidden: input.hidden }
    },
  )

  app.get('/api/v1/ai/chats', { preHandler: readHandlers }, async (request, reply) => {
    noStore(reply)
    const query = parse(listQuerySchema, request.query)
    if (!query) {
      return fail(reply, 400, 'INVALID_INPUT', 'q must be at most 500 characters, archived and pinned must be true or false, and projectId must be a UUID.')
    }
    const auth = request as AuthRequest
    const pinnedOnly = query.pinned === 'true'
    const archived = pinnedOnly ? false : query.archived === 'true'
    const search = query.q && query.q.length ? query.q : null
    // Absent means the caller's own unassigned chats, exactly as before
    // projects existed. A concrete id asks for one project scope: every
    // ongoing chat in it when the caller can access the project, but only the
    // caller's own rows once the archived view is requested.
    const projectId = query.projectId ?? null

    // `strpos(lower(...))` is a case-insensitive literal search: `%` and `_` in
    // the query are ordinary characters, not LIKE wildcards. The access view is
    // part of the WHERE clause, so a project id the caller cannot access
    // matches no rows instead of leaking another member's conversations. The
    // author's name is read from the same authorized row set, never by a
    // separate lookup.
    const result = await pool.query<ChatSummary>(
      `SELECT c.id, c.title, c.archived, c.updated_at AS "updatedAt",
              CASE WHEN c.user_id = $2 THEN c.pinned_at ELSE NULL END AS "pinnedAt",
              c.version, c.project_id AS "projectId",
              c.user_id = $2 AS owned, author.name AS "ownerName"
       FROM ai_chats AS c
       JOIN users AS author ON author.id = c.user_id
       WHERE c.workspace_id = $1 AND c.archived = $3
         AND (
           (c.project_id IS NULL AND c.user_id = $2)
           OR (
             c.project_id IS NOT NULL
             AND EXISTS (
               SELECT 1 FROM ai_project_access AS access
               WHERE access.project_id = c.project_id
                 AND access.workspace_id = c.workspace_id
                 AND access.user_id = $2
             )
             AND (NOT $3::boolean OR c.user_id = $2)
           )
         )
         AND (
           ($6::boolean AND c.user_id = $2 AND c.pinned_at IS NOT NULL)
           OR (NOT $6::boolean AND (
             ($5::uuid IS NULL AND c.project_id IS NULL)
             OR ($5::uuid IS NOT NULL AND c.project_id = $5)
           ))
         )
         AND ($4::text IS NULL
           OR strpos(lower(c.title), lower($4)) > 0
           OR EXISTS (
             SELECT 1 FROM jsonb_array_elements(c.messages) AS message
             WHERE strpos(lower(message->>'content'), lower($4)) > 0
           ))
       ORDER BY CASE WHEN $6::boolean THEN c.pinned_at END DESC NULLS LAST,
                CASE WHEN NOT $6::boolean AND NOT c.archived AND c.user_id = $2 THEN c.pinned_at END DESC NULLS LAST,
                c.updated_at DESC, c.id DESC
       LIMIT 100`,
      [auth.user.workspaceId, auth.user.sub, archived, search, projectId, pinnedOnly],
    )
    return { chats: result.rows }
  })

  app.get('/api/v1/ai/chats/search', { preHandler: readHandlers }, async (request, reply) => {
    noStore(reply)
    const query = parse(globalSearchQuerySchema, request.query)
    if (!query) return fail(reply, 400, 'INVALID_INPUT', 'q must be at most 500 characters.')
    const auth = request as AuthRequest
    const phrase = query.q ?? ''
    const result = await pool.query<{
      id: string; title: string; archived: boolean; updatedAt: Date; projectId: string | null
      projectName: string | null; messageId: string | null
      before: string | null; text: string | null; after: string | null
    }>(
      `SELECT c.id, c.title, c.archived, c.updated_at AS "updatedAt",
              c.project_id AS "projectId", project.name AS "projectName",
              matched.id AS "messageId", matched."before", matched.text, matched."after"
       FROM ai_chats AS c
       LEFT JOIN ai_projects AS project
         ON project.id = c.project_id AND project.workspace_id = c.workspace_id
        AND EXISTS (
          SELECT 1 FROM ai_project_access AS project_access
          WHERE project_access.project_id = c.project_id
            AND project_access.workspace_id = c.workspace_id
            AND project_access.user_id = $2
        )
       LEFT JOIN LATERAL (
         SELECT message->>'id' AS id,
                (CASE WHEN strpos(lower(message->>'content'), lower($3)) > 81 THEN '…' ELSE '' END)
                  || substr(message->>'content', greatest(1, strpos(lower(message->>'content'), lower($3)) - 80),
                            least(80, strpos(lower(message->>'content'), lower($3)) - 1)) AS "before",
                substr(message->>'content', strpos(lower(message->>'content'), lower($3)), char_length($3)) AS text,
                substr(message->>'content', strpos(lower(message->>'content'), lower($3)) + char_length($3), 80)
                  || CASE WHEN strpos(lower(message->>'content'), lower($3)) + char_length($3) + 79 < char_length(message->>'content') THEN '…' ELSE '' END AS "after"
         FROM jsonb_array_elements(c.messages) WITH ORDINALITY AS messages(message, ordinal)
         WHERE $3::text <> '' AND strpos(lower(message->>'content'), lower($3)) > 0
         ORDER BY ordinal
         LIMIT 1
       ) AS matched ON true
       WHERE ${chatReadPredicate('$1', '$2')}
         AND ($3::text <> '' OR NOT c.archived)
         AND ($3::text = '' OR strpos(lower(c.title), lower($3)) > 0 OR matched.id IS NOT NULL)
       ORDER BY c.updated_at DESC, c.id DESC
       LIMIT 30`,
      [auth.user.workspaceId, auth.user.sub, phrase],
    )
    return {
      hits: result.rows.map((row) => ({
          id: row.id,
          title: row.title,
          archived: row.archived,
          updatedAt: row.updatedAt,
          projectId: row.projectId,
          projectName: row.projectName,
          match: phrase && row.messageId
            ? { messageId: row.messageId, before: row.before ?? '', text: row.text ?? '', after: row.after ?? '' }
            : null,
        })),
    }
  })

  app.get('/api/v1/ai/chats/:id', { preHandler: readHandlers }, async (request, reply) => {
    noStore(reply)
    const params = parse(idParamsSchema, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Chat id must be a UUID.')
    const auth = request as AuthRequest

    // An unassigned chat is author-only. A project chat is readable by anyone
    // with current access while it is ongoing; once archived it returns to
    // being the author's alone. The author's name comes from the row that the
    // same WHERE clause already authorized.
    const result = await pool.query<ChatRecord>(
      `SELECT c.id, c.title, c.archived, c.updated_at AS "updatedAt",
              CASE WHEN c.user_id = $3 THEN c.pinned_at ELSE NULL END AS "pinnedAt",
              c.version, c.project_id AS "projectId",
              c.user_id = $3 AS owned, author.name AS "ownerName",
              c.mode, c.study_mode AS "studyMode", c.messages, c.versions
       FROM ai_chats AS c
       JOIN users AS author ON author.id = c.user_id
       WHERE c.id = $1 AND ${chatReadPredicate('$2', '$3')}`,
      [params.id, auth.user.workspaceId, auth.user.sub],
    )
    if (!result.rowCount) return fail(reply, 404, 'CHAT_NOT_FOUND', 'Chat was not found.')
    return { chat: chatJson(result.rows[0]!) }
  })

  /**
   * Turns one temporary draft into a stored conversation.
   *
   * A temporary chat never touched the asset or file tables: its generated
   * images and its attached input files live inline in the transcript. Saving it
   * has to create those assets, those files and the chat row together — a chat
   * pointing at a row that was never written, or rows orphaned by a failed
   * insert, are both worse than an error — so everything below runs in one
   * transaction on a single client.
   *
   * The routing constraint is the pool: it can be configured with `max: 1`, so a
   * nested statement issued through `pool` while this transaction holds the only
   * connection would deadlock. Every read that can fail the request therefore
   * happens *before* `connect()`, and everything inside the transaction uses
   * `client`.
   *
   * Idempotency: the client sends the id it already tried. A retry after a
   * response was lost must not create a second conversation, so a conflict on
   * the primary key returns the existing row (200) when the caller owns it and a
   * generic conflict (409) when somebody else does. The latter never reveals
   * whether the id exists.
   */
  app.post(
    '/api/v1/ai/chats/import-temporary',
    { bodyLimit: IMPORT_BODY_LIMIT, onRequest: [deps.authenticate.preHandler, deps.rateLimit(12, 60_000)] },
    async (request, reply) => {
      noStore(reply)
      const input = parse(importSchema, request.body)
      if (!input) {
        return fail(
          reply,
          400,
          'INVALID_INPUT',
          'A UUID id, a valid chat, and at least one inline image or file (up to 64 each) are required.',
        )
      }
      const { chat } = input
      const images = input.images
      const files = input.files ?? []
      // An empty shell is not a conversation the client could ever reopen.
      if (!chat.messages.some((message) => message.role === 'user')) {
        return fail(reply, 400, 'INVALID_INPUT', 'A saved conversation needs at least one user message.')
      }

      // Metadata is bounded by the ordinary chat limit even though this route
      // admits a much larger body: the extra headroom is for payload bytes only.
      const metadataBytes = Buffer.byteLength(JSON.stringify({ id: input.id, chat }))
      if (metadataBytes > IMPORT_METADATA_LIMIT) {
        return fail(reply, 413, 'INVALID_INPUT', 'Chat transcript is too large to save.')
      }
      // Decoded sizes are derived from the base64 lengths before anything is
      // allocated, so an oversized batch is refused without decoding it.
      let decodedImages = 0
      for (const image of images) decodedImages += base64Bytes(image.base64)
      if (decodedImages > IMPORT_IMAGE_BYTES) {
        return fail(reply, 413, 'INVALID_INPUT', 'Inline images are limited to 32 MiB in total.')
      }
      let decodedFiles = 0
      for (const file of files) {
        const bytes = base64Bytes(file.base64)
        if (bytes > AI_FILE_LIMITS.maxBytes) {
          return fail(reply, 413, 'INVALID_INPUT', 'Each inline file is limited to 8 MiB.')
        }
        decodedFiles += bytes
      }
      if (decodedFiles > IMPORT_FILE_BYTES) {
        return fail(reply, 413, 'INVALID_INPUT', 'Inline files are limited to 32 MiB in total.')
      }

      // A key identifies one image and must be used exactly once; a repeated key
      // would silently overwrite the first mapping and lose a picture.
      const keySet = new Set<string>()
      for (const image of images) {
        if (keySet.has(image.key)) {
          return fail(reply, 400, 'INVALID_INPUT', 'An inline image key is repeated.')
        }
        keySet.add(image.key)
      }
      // Every inline body must be reachable from the transcript. A body no
      // message can display would store bytes nobody can ever open, and an
      // unreferenced or repeating file id makes the placeholder mapping
      // ambiguous, so both are refused here.
      const referenced = new Set(collectAssetIds(chat.messages, chat.versions))
      const fileIds = collectFileIds(chat.messages, chat.versions)
      const inlineFileIds = new Set<string>()
      for (const file of files) {
        if (inlineFileIds.has(file.id)) {
          return fail(reply, 400, 'INVALID_INPUT', 'An inline file id is repeated.')
        }
        inlineFileIds.add(file.id)
      }
      const referencedFiles = new Set(fileIds)
      for (const key of keySet) {
        if (!referenced.has(key)) {
          return fail(reply, 400, 'INVALID_INPUT', 'An inline image is not referenced by the chat.')
        }
      }
      for (const id of inlineFileIds) {
        if (!referencedFiles.has(id)) {
          return fail(reply, 400, 'INVALID_INPUT', 'An inline file is not referenced by the chat.')
        }
      }

      // Canonical decoding lives in `parseAiInlineFile`: it sanitises the name,
      // decodes strict base64 and re-types the bytes by extension + magic
      // number, so a client MIME label is never trusted. Bad bytes fail here,
      // before the transaction and before the ownership read.
      const parsedFiles: { id: string; file: AiStoredFile }[] = []
      for (const file of files) {
        const parsed = parseAiInlineFile({ id: file.id, name: file.name, base64: file.base64 })
        if (!parsed) {
          return fail(reply, 400, 'INVALID_INPUT', 'One or more inline files are not a supported file type.')
        }
        parsedFiles.push({ id: file.id, file: parsed })
      }

      const auth = request as AuthRequest
      // The placeholders are client-minted UUIDs that no row owns yet, so they
      // are removed from the ownership check; every other reference still has to
      // name an asset or file this exact user already owns.
      const assetIds = [...referenced].filter((assetId) => !keySet.has(assetId))
      if (!await assertOwnedAiAssets({ workspaceId: auth.user.workspaceId, userId: auth.user.sub, assetIds })) {
        return fail(reply, 400, 'INVALID_INPUT', 'One or more image assets are not available.')
      }
      const existingFileIds = fileIds.filter((fileId) => !inlineFileIds.has(fileId))
      if (!await assertOwnedAiChatFiles({
        workspaceId: auth.user.workspaceId,
        userId: auth.user.sub,
        fileIds: existingFileIds,
      })) {
        return fail(reply, 400, 'INVALID_INPUT', 'One or more input files are not available.')
      }

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        // Insert the row first so its id is reserved exactly once. The transcript
        // is written after the images and files exist, so no reader can ever see
        // a message that references a row outside the transaction that created it.
        const inserted = await client.query<{ id: string }>(
          `INSERT INTO ai_chats(id, workspace_id, user_id, title, mode, study_mode)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [
            input.id,
            auth.user.workspaceId,
            auth.user.sub,
            chat.title,
            chat.mode,
            chat.studyMode ?? false,
          ],
        )
        if (!inserted.rowCount) {
          // The id is taken. It is the caller's own conversation only if all
          // three owner columns match; anything else is reported generically.
          const existing = await client.query<ChatRecord>(
            `SELECT id, title, archived, updated_at AS "updatedAt", pinned_at AS "pinnedAt", version,
                    project_id AS "projectId", mode, study_mode AS "studyMode", messages, versions
             FROM ai_chats WHERE id = $1 AND workspace_id = $2 AND user_id = $3`,
            [input.id, auth.user.workspaceId, auth.user.sub],
          )
          await client.query('COMMIT')
          if (!existing.rowCount) {
            return fail(reply, 409, 'CHAT_ID_CONFLICT', 'That chat id is already in use.')
          }
          return reply.code(200).send({ chat: chatJson(existing.rows[0]!) })
        }

        // Placeholders map to durable ids; every other message field is kept.
        const stored = new Map<string, string>()
        for (const image of images) {
          // Real bytes: the asset layer re-sniffs the raster and refuses
          // anything that is not a supported image, whatever the client said.
          const assetId = await persistAiImageAsset({
            workspaceId: auth.user.workspaceId,
            userId: auth.user.sub,
            image: { base64: image.base64 },
          }, client)
          if (!assetId) {
            await client.query('ROLLBACK')
            return fail(reply, 400, 'INVALID_INPUT', 'One or more inline images are not a supported raster image.')
          }
          stored.set(image.key, assetId)
        }

        // Files use the same transaction client, so a chat row can never point at
        // file rows that a later failure rolled back. Only metadata is kept here.
        const storedFiles = new Map<string, AiFileMetadata>()
        for (const { id, file } of parsedFiles) {
          const metadata = await createAiChatFile({
            workspaceId: auth.user.workspaceId,
            userId: auth.user.sub,
            name: file.name,
            mimeType: file.mimeType,
            data: file.data,
          }, client)
          storedFiles.set(id, metadata)
        }

        // Placeholders are replaced in place in both the live transcript and
        // every saved version; no other message field is invented or dropped.
        const messages = rewriteInlineKeys(chat.messages, stored, storedFiles)
        const versions = chat.versions.map((version) => ({
          ...version,
          messages: rewriteInlineKeys(version.messages, stored, storedFiles),
        }))
        const updated = await client.query<ChatRecord>(
          `UPDATE ai_chats
           SET messages = $4::jsonb, versions = $5::jsonb
           WHERE id = $1 AND workspace_id = $2 AND user_id = $3
           RETURNING id, title, archived, updated_at AS "updatedAt", pinned_at AS "pinnedAt", version,
                     project_id AS "projectId", mode, study_mode AS "studyMode", messages, versions`,
          [
            input.id,
            auth.user.workspaceId,
            auth.user.sub,
            JSON.stringify(messages),
            JSON.stringify(versions),
          ],
        )
        await client.query('COMMIT')
        return reply.code(201).send({ chat: chatJson(updated.rows[0]!) })
      } catch (error) {
        // Rolls back whatever part succeeded and lets the shared error handler
        // turn an unexpected failure into a generic 500.
        await client.query('ROLLBACK')
        throw error
      } finally {
        client.release()
      }
    },
  )

  app.post(
    '/api/v1/ai/chats',
    { bodyLimit: CHAT_BODY_LIMIT, preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const input = parse(createWithProjectSchema, request.body)
      if (!input) {
        return fail(reply, 400, 'INVALID_INPUT', 'A valid title, mode, messages, versions, and optional projectId are required.')
      }
      const auth = request as AuthRequest
      const assetIds = collectAssetIds(input.messages, input.versions)
      if (!await assertOwnedAiAssets({ workspaceId: auth.user.workspaceId, userId: auth.user.sub, assetIds })) {
        return fail(reply, 400, 'INVALID_INPUT', 'One or more image assets are not available.')
      }
      const fileIds = collectFileIds(input.messages, input.versions)
      if (!await assertOwnedAiChatFiles({ workspaceId: auth.user.workspaceId, userId: auth.user.sub, fileIds })) {
        return fail(reply, 400, 'INVALID_INPUT', 'One or more input files are not available.')
      }

      /*
       * A chosen project is part of the insert rather than a second write, and
       * the access view decides whether the caller may use it: the INSERT ...
       * SELECT yields a row only when the named project is in this workspace
       * and the caller is one of its owners or members. A missing project and
       * one the caller cannot access are therefore the same generic 404, and
       * the author of the new chat is always the caller — never the project
       * owner — so adding a conversation to a shared project grants nobody
       * else write access to it. The FK still guards the narrow race where the
       * project is deleted between the SELECT and its check, and that violation
       * is reported as the same 404.
       */
      if (input.projectId) {
        try {
          const scoped = await pool.query<ChatRecord>(
            `INSERT INTO ai_chats(workspace_id, user_id, project_id, title, archived, mode, study_mode, messages, versions, version)
             SELECT $1, $2, project.id, $3, false, $4, $8::boolean, $5::jsonb, $6::jsonb, 1
             FROM ai_projects AS project
             WHERE project.id = $7 AND project.workspace_id = $1
               AND EXISTS (
                 SELECT 1 FROM ai_project_access AS access
                 WHERE access.project_id = project.id
                   AND access.workspace_id = project.workspace_id
                   AND access.user_id = $2
               )
             RETURNING id, title, archived, updated_at AS "updatedAt", pinned_at AS "pinnedAt", version,
                       project_id AS "projectId", mode, study_mode AS "studyMode", messages, versions`,
            [
              auth.user.workspaceId,
              auth.user.sub,
              input.title,
              input.mode,
              JSON.stringify(input.messages),
              JSON.stringify(input.versions),
              input.projectId,
              input.studyMode ?? false,
            ],
          )
          if (!scoped.rowCount) return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
          return reply.code(201).send({ chat: chatJson(scoped.rows[0]!) })
        } catch (error) {
          if (isProjectForeignKeyViolation(error)) {
            return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
          }
          throw error
        }
      }

      // No project chosen: the row stays unassigned, exactly like a chat that
      // predates projects.
      const result = await pool.query<ChatRecord>(
        `INSERT INTO ai_chats(workspace_id, user_id, title, archived, mode, study_mode, messages, versions, version)
         VALUES ($1, $2, $3, false, $4, $7::boolean, $5::jsonb, $6::jsonb, 1)
         RETURNING id, title, archived, updated_at AS "updatedAt", pinned_at AS "pinnedAt", version,
                     project_id AS "projectId", mode, study_mode AS "studyMode", messages, versions`,
        [
          auth.user.workspaceId,
          auth.user.sub,
          input.title,
          input.mode,
          JSON.stringify(input.messages),
          JSON.stringify(input.versions),
          input.studyMode ?? false,
        ],
      )
      return reply.code(201).send({ chat: chatJson(result.rows[0]!) })
    },
  )

  app.put(
    '/api/v1/ai/chats/:id',
    { bodyLimit: CHAT_BODY_LIMIT, preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Chat id must be a UUID.')
      const input = parse(updateSchema, request.body)
      if (!input) {
        return fail(reply, 400, 'INVALID_INPUT', 'A valid version, title, archived flag, mode, messages, and versions are required.')
      }
      const auth = request as AuthRequest
      const assetIds = collectAssetIds(input.messages, input.versions)
      if (!await assertOwnedAiAssets({ workspaceId: auth.user.workspaceId, userId: auth.user.sub, assetIds })) {
        return fail(reply, 400, 'INVALID_INPUT', 'One or more image assets are not available.')
      }
      const fileIds = collectFileIds(input.messages, input.versions)
      if (!await assertOwnedAiChatFiles({ workspaceId: auth.user.workspaceId, userId: auth.user.sub, fileIds })) {
        return fail(reply, 400, 'INVALID_INPUT', 'One or more input files are not available.')
      }

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        // Author-only, and for a project chat the caller must still hold
        // access to that project at the moment of the write. The access test is
        // part of this locking read rather than a check against a list the UI
        // fetched earlier, so a revoked member cannot keep autosaving.
        const current = await client.query<{ version: number }>(
          `SELECT c.version FROM ai_chats AS c
           WHERE c.id = $1 AND c.workspace_id = $2 AND c.user_id = $3
             AND (
               c.project_id IS NULL
               OR EXISTS (
                 SELECT 1 FROM ai_project_access AS access
                 WHERE access.project_id = c.project_id
                   AND access.workspace_id = c.workspace_id
                   AND access.user_id = $3
               )
             )
           FOR UPDATE`,
          [params.id, auth.user.workspaceId, auth.user.sub],
        )
        if (!current.rowCount) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'CHAT_NOT_FOUND', 'Chat was not found.')
        }
        const currentVersion = current.rows[0]!.version
        if (currentVersion !== input.version) {
          await client.query('ROLLBACK')
          return fail(reply, 409, 'VERSION_CONFLICT', `Chat is at version ${currentVersion}; reload and retry.`)
        }

        // The project-access predicate is repeated in the UPDATE itself: under
        // READ COMMITTED each statement takes a fresh snapshot, so a membership
        // removed between the locking read and this write still fails the
        // update instead of being missed.
        const updated = await client.query<ChatRecord>(
          `UPDATE ai_chats AS c
           SET title = $4, archived = $5, mode = $6,
               study_mode = COALESCE($10::boolean, c.study_mode),
               messages = $7::jsonb, versions = $8::jsonb,
               version = c.version + 1, updated_at = now()
           WHERE c.id = $1 AND c.workspace_id = $2 AND c.user_id = $3 AND c.version = $9
             AND (
               c.project_id IS NULL
               OR EXISTS (
                 SELECT 1 FROM ai_project_access AS access
                 WHERE access.project_id = c.project_id
                   AND access.workspace_id = c.workspace_id
                   AND access.user_id = $3
               )
             )
           RETURNING c.id, c.title, c.archived, c.updated_at AS "updatedAt",
                     c.pinned_at AS "pinnedAt", c.version, c.project_id AS "projectId",
                     c.mode, c.study_mode AS "studyMode", c.messages, c.versions`,
          [
            params.id,
            auth.user.workspaceId,
            auth.user.sub,
            input.title,
            input.archived,
            input.mode,
            JSON.stringify(input.messages),
            JSON.stringify(input.versions),
            input.version,
            input.studyMode ?? null,
          ],
        )
        if (!updated.rowCount) {
          await client.query('ROLLBACK')
          return fail(reply, 409, 'VERSION_CONFLICT', 'Chat changed; reload and retry.')
        }
        await client.query('COMMIT')
        return { chat: chatJson(updated.rows[0]!) }
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {})
        throw error
      } finally {
        client.release()
      }
    },
  )

  /**
   * Pins one of the caller's chats to the top of the list, or releases it.
   *
   * The body is only `{ pinned }`; the id in the path must name a chat the
   * caller authored. When that chat belongs to a project the caller must also
   * still hold current access to it, checked in the same UPDATE, so leaving a
   * project ends the ability to pin its conversations. An unknown chat, a chat
   * authored by somebody else and a chat whose project is no longer accessible
   * all answer the same 404. Only `pinned_at` is written — never the
   * transcript, its version or `updated_at` — so a pin cannot collide with a
   * pending write and cannot be mistaken for activity. Repeating a pin keeps
   * the timestamp the chat was first pinned at, which is what makes the switch
   * safe to retry.
   */
  app.put(
    '/api/v1/ai/chats/:id/pin',
    { preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Chat id must be a UUID.')
      const input = parse(pinSchema, request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', 'pinned must be a boolean.')
      const auth = request as AuthRequest

      const result = await pool.query<{ pinnedAt: Date | null }>(
        `UPDATE ai_chats AS c
         SET pinned_at = CASE WHEN $4::boolean THEN COALESCE(c.pinned_at, now()) ELSE NULL END
         WHERE c.id = $1 AND c.workspace_id = $2 AND c.user_id = $3
           AND (
             c.project_id IS NULL
             OR EXISTS (
               SELECT 1 FROM ai_project_access AS access
               WHERE access.project_id = c.project_id
                 AND access.workspace_id = c.workspace_id
                 AND access.user_id = $3
             )
           )
         RETURNING c.pinned_at AS "pinnedAt"`,
        [params.id, auth.user.workspaceId, auth.user.sub, input.pinned],
      )
      if (!result.rowCount) return fail(reply, 404, 'CHAT_NOT_FOUND', 'Chat was not found.')
      return { pinnedAt: result.rows[0]!.pinnedAt }
    },
  )

  /**
   * Files one of the caller's chats under an accessible project, or clears its
   * project.
   *
   * The body is only `{ projectId }` — a UUID or null. The chat must have been
   * authored by the caller, and when it currently belongs to a project the
   * caller must still hold current access to that project; both checks run
   * inside the locking read, not against a list the UI fetched earlier. A
   * destination is accepted only when the caller can access it in this
   * workspace, and a missing or inaccessible project is the same 404. Passing
   * null returns the chat to the unassigned list.
   *
   * Only `project_id` changes: the pin, the transcript, its version and the
   * timestamps are left exactly as they were, so moving a chat is not
   * mistakable for activity and cannot collide with a pending autosave. The
   * workspace-scoped FK is the final guard against a project deleted between
   * the check and the update, and that race is the same 404.
   */
  app.put(
    '/api/v1/ai/chats/:id/project',
    { preHandler: writeHandlers },
    async (request, reply) => {
      noStore(reply)
      const params = parse(idParamsSchema, request.params)
      if (!params) return fail(reply, 400, 'INVALID_ID', 'Chat id must be a UUID.')
      const input = parse(chatProjectSchema, request.body)
      if (!input) return fail(reply, 400, 'INVALID_INPUT', 'projectId must be a UUID or null.')
      const auth = request as AuthRequest

      const client = await pool.connect()
      try {
        await client.query('BEGIN')
        // Author-only, plus current access to the chat's existing project.
        const current = await client.query(
          `SELECT c.id FROM ai_chats AS c
           WHERE c.id = $1 AND c.workspace_id = $2 AND c.user_id = $3
             AND (
               c.project_id IS NULL
               OR EXISTS (
                 SELECT 1 FROM ai_project_access AS access
                 WHERE access.project_id = c.project_id
                   AND access.workspace_id = c.workspace_id
                   AND access.user_id = $3
               )
             )
           FOR UPDATE`,
          [params.id, auth.user.workspaceId, auth.user.sub],
        )
        if (!current.rowCount) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'CHAT_NOT_FOUND', 'Chat was not found.')
        }

        if (input.projectId !== null) {
          const project = await client.query(
            `SELECT 1 FROM ai_project_access
             WHERE project_id = $1 AND workspace_id = $2 AND user_id = $3`,
            [input.projectId, auth.user.workspaceId, auth.user.sub],
          )
          if (!project.rowCount) {
            await client.query('ROLLBACK')
            return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
          }
        }

        // Current access is repeated so a membership revoked between the
        // locking read and the update cannot slip through; destination access
        // is repeated for the same reason. A null destination needs neither.
        const updated = await client.query<{ projectId: string | null }>(
          `UPDATE ai_chats AS c
           SET project_id = $4
           WHERE c.id = $1 AND c.workspace_id = $2 AND c.user_id = $3
             AND (
               c.project_id IS NULL
               OR EXISTS (
                 SELECT 1 FROM ai_project_access AS access
                 WHERE access.project_id = c.project_id
                   AND access.workspace_id = c.workspace_id
                   AND access.user_id = $3
               )
             )
             AND (
               $4::uuid IS NULL
               OR EXISTS (
                 SELECT 1 FROM ai_project_access AS destination
                 WHERE destination.project_id = $4
                   AND destination.workspace_id = $2
                   AND destination.user_id = $3
               )
             )
           RETURNING c.project_id AS "projectId"`,
          [params.id, auth.user.workspaceId, auth.user.sub, input.projectId],
        )
        if (!updated.rowCount) {
          await client.query('ROLLBACK')
          return fail(reply, 404, 'CHAT_NOT_FOUND', 'Chat was not found.')
        }
        await client.query('COMMIT')
        return { projectId: updated.rows[0]!.projectId }
      } catch (error) {
        await client.query('ROLLBACK')
        if (isProjectForeignKeyViolation(error)) {
          return fail(reply, 404, 'PROJECT_NOT_FOUND', 'Project was not found.')
        }
        throw error
      } finally {
        client.release()
      }
    },
  )

  app.delete('/api/v1/ai/chats/:id', { preHandler: writeHandlers }, async (request, reply) => {
    noStore(reply)
    const params = parse(idParamsSchema, request.params)
    if (!params) return fail(reply, 400, 'INVALID_ID', 'Chat id must be a UUID.')
    const auth = request as AuthRequest

    // Author-only. A project chat additionally requires current access to that
    // project, and the predicate is part of the DELETE itself, so a foreign row
    // or a project the caller has left can neither be deleted nor discovered.
    const result = await pool.query(
      `DELETE FROM ai_chats AS c
       WHERE c.id = $1 AND c.workspace_id = $2 AND c.user_id = $3
         AND (
           c.project_id IS NULL
           OR EXISTS (
             SELECT 1 FROM ai_project_access AS access
             WHERE access.project_id = c.project_id
               AND access.workspace_id = c.workspace_id
               AND access.user_id = $3
           )
         )
       RETURNING c.id`,
      [params.id, auth.user.workspaceId, auth.user.sub],
    )
    if (!result.rowCount) return fail(reply, 404, 'CHAT_NOT_FOUND', 'Chat was not found.')
    return reply.code(204).send()
  })
}
