/**
 * AI assistant helpers.
 *
 * Callers import this barrel, never a leaf module. The folder is deliberately
 * database- and Fastify-free so its protocol, validation and raster checks can
 * be unit-tested without a server.
 */
export {
  AI_LIMITS, MAX_REPLY_QUOTE_CHARS, cleanConversation, imagePromptFrom, lastUserText, recentMessages,
  replyQuoteSchema, replyQuoteTextSchema,
} from './messages.js'
export { selectRelevantMemories, type SelectableMemory } from './memory-selection.js'
export {
  SINGLE_VALUE_ACCOUNT_SLOTS,
  extractAutoMemoryOps,
  extractConsolidationOps,
  extractProjectBackfillOps,
  parseMemorySyncOps,
  shouldExtractAutoMemory,
  type AppliedMemoryChange,
  type ExistingMemorySummary,
  type MemorySyncOp,
} from './memory-auto-sync.js'
export {
  AI_CLASSIFIER_PROMPT, AI_SYSTEM_PROMPT, MAX_AUTO_WEB_SEARCH_QUERY_CHARS, classifierMessages,
  imageFollowupClassifierMessages, parseAutoWebSearchQuery, parseClassification, personalizedSystemPrompt,
} from './prompt.js'
export { AiFailure, abortFailure, aiFailure, isAbortError } from './errors.js'
export {
  aiStatus, chatUpstreamFor, configuredChatModels, endpointFor, resolveAiSettings, usableBaseUrl,
} from './settings.js'
export { completeChat, streamChat } from './chat.js'
export { AI_IMAGE_SIZES, editImage, generateImage, rasterKind, safeImageUrl } from './image.js'
export { safeCitationUrl, streamToolResponse } from './responses.js'
export { AI_WRITING_MARKER, AI_WRITING_PROMPT, createAiWritingStream, requestsStandaloneWriting } from './writing-presentation.js'
export {
  AI_FILE_LIMITS, AI_FILE_MIME_TYPES, decodeAiFileBase64, detectAiFileType, fileToolAttachments, safeAiFileName,
} from './files.js'
export type { AiFileMetadata, AiFileMimeType, AiOwnedImageSource, AiStoredFile } from './files.js'
export type { AiSource, AiToolAttachment } from './responses.js'
export type {
  AiChatMessage, AiCitation, AiDocumentSource, AiImageResult, AiMode, AiPersonalizationContext, AiRequestInput, AiResolvedMode,
  AiServerEvent, AiServiceStatus, AiSettings, AiTokenLimits, AiUpstream, ResolvedAiSettings,
} from './types.js'
