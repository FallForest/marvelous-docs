/**
 * Public AI-assistant helpers.
 *
 * Components and hooks import this barrel; the leaf modules stay free to split
 * transport, Markdown and validation without turning every call site into an
 * internal-path dependency.
 */
export {
  AiClientError, MAX_TEMPORARY_FILE_BYTES, MAX_TEMPORARY_FILE_TOTAL_BYTES, TemporaryFileStore,
  downloadAiFile, downloadAiImage, downloadStagedFile, fetchAiFileBlob, stagedFileBlob, streamAiResponse,
} from './client'
export {
  copyAiImage, fetchAiChatAsset, fetchRemoteImage, loadAiDocumentImageFile, loadAiImageBlob,
  loadDocumentImageReferenceFile, sanitizeHttpsImageUrl,
} from './assets'
export { appendInlineCitations, normalizeSources, sourceHostname } from './citations'
export { appendDocumentSourceLinks, appendWebSourceLinks, documentSourceHref } from './document-sources'
export {
  AiSaveQueue, MAX_CHAT_TITLE, MAX_CHAT_VERSIONS, MAX_TEMPORARY_IMAGE_BYTES, branchTitle,
  buildTemporaryChatSavePayload, chatSummary, clipTitle, compareChatSummaries, imageContextFrom, isConflictError,
  messagesForPersistence, newAiId, newSafeUuid, normalizeChat, normalizeMessages, normalizeVersions, pushVersion,
  readLastChatId, rememberLastChatId, sortChatSummaries, temporaryInlineImageBytes, titleFromMessages,
  versionsForBranchContinuation, versionsForPersistence,
} from './history'
export {
  MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_FILES, MAX_ATTACHMENT_TOTAL_BYTES, MAX_AI_DOCUMENT_REFS,
  MAX_AI_REPLY_QUOTE_CHARS, normalizeAiDocumentIds, normalizeAiReplyQuote,
} from './limits'
export { parseAssistantMarkdown } from './markdown'
export { buildAiMessageVersions } from './message-versions'
export type { AiMessageVersionItem, AiMessageVersions } from './message-versions'
export { MAX_VISUAL_ITEMS, MAX_VISUAL_JSON_CHARS, MAX_VISUAL_STEPS, parseVisualSpec, visualDocumentContent } from './visual'
export type {
  AiChat, AiChatImportTemporaryPayload, AiChatSavePayload, AiChatSaveState, AiChatSummary, AiDocumentSource,
  AiChatUpdatePayload, AiChatVersion, AiFileMetadata, AiImage, AiImageContext, AiImageGalleryItem,
  AiImageGalleryPage, AiImageSize, AiMessage, AiMessageStatus,
  AiMode, AiPhase, AiProject, AiProjectInput, AiProjectMember, AiProjectMemoryMode, AiProjectSource, AiReplyQuote,
  AiProjectSourceInput,
  AiRequestMessage, AiRequestOptions, AiResolvedMode, AiRole, AiServiceState, AiServiceStatus, AiStreamEvent,
  AiTemporaryFileUpload, AiTemporaryFileUploadPayload, AiTemporaryImageUpload, AiVisual, AssistantSegment,
} from './types'
export type { AiWebSource } from './citations'
