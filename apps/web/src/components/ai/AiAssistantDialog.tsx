import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { ComponentProps, DragEvent, FormEvent, ReactNode } from 'react'
import {
  AlertCircle, Archive, ArchiveRestore, ArrowDown, Check, ChevronDown, ChevronLeft, ChevronRight, Clock, Copy, Download, FilePlus,
  FileText, Folder, FolderMinus, FolderOpen, FolderPlus, GitBranch, History, Image as ImageIcon, LayoutGrid, Lightbulb, Link2,
  Maximize2, Mic, MoreHorizontal, MoveRight, Pause, PanelLeftClose, PanelLeftOpen, PanelRight, Pencil, Pin, Play, Plus, RefreshCw, Search, Send, Settings2,
  Share2, SlidersHorizontal, Sparkles, Square, Table2, Trash2, Users, Volume2, X,
} from 'lucide-react'
import ArtIcon from '../ui/ArtIcon'
import Popover from '../ui/Popover'
import Select from '../ui/Select'
import { copyText } from '../../lib/clipboard'
import { compositionGuard } from '../../lib/editor/ime'
import { api } from '../../lib/endpoints'
import { createFocusReturn } from '../../lib/focus'
import { relativeTime } from '../../lib/format'
import {
  appendInlineCitations, documentSourceHref, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_FILES, MAX_ATTACHMENT_TOTAL_BYTES, MAX_AI_DOCUMENT_REFS, newAiId,
  sanitizeHttpsImageUrl, normalizeAiReplyQuote,
} from '../../lib/ai'
import { buildConversationOutline } from '../../lib/ai/conversation-outline'
import { isAiRasterMime, isAiRasterName } from '../../lib/ai/assets'
import { groupChatsByRecency } from '../../lib/ai/history-groups'
import { buildAiMessageVersions } from '../../lib/ai/message-versions'
import { MAX_AI_MEMORY_CHARS, parseMemoryCommand, type AiMemoryCommandOutcome } from '../../lib/ai/memory-command'
import { visualDocumentContent } from '../../lib/ai/visual'
import type { AiVisual } from '../../lib/ai'
import type {
  AiChatSaveState, AiChatSummary, AiFileMetadata, AiImage, AiImageGalleryItem, AiImageSize, AiMessage, AiMode,
  AiDocumentSource, AiProject, AiProjectInput, AiWebSource,
  AiReplyQuote,
} from '../../lib/ai'
import type { AiChatSearchHit } from '../../lib/ai/types'
import { canRequestStarterSuggestions, filterStarterSuggestions } from '../../lib/ai/starter-suggestions'
import type { StarterKind, StarterSuggestion } from '../../lib/ai/starter-suggestions'
import { draftTitle } from '../../lib/ai/writing-draft'
import { assistantSpeechText } from '../../lib/ai/markdown'
import type { AiAssistantDocumentContent, AiDocumentSave, AiWritingDraft } from '../../lib/ai/writing-draft'
import type { DocJson } from '../../lib/types'
import type { AssistantPresentation } from '../../lib/settings-preferences'
import type { AiAssistantController } from '../../hooks/useAiAssistant'
import { useAiReadAloud } from '../../hooks/useAiReadAloud'
import { useAiMemoryCommand } from '../../hooks/useAiMemoryCommand'
import { useAiStarterSuggestions } from '../../hooks/useAiStarterSuggestions'
import AiCitationList from './AiCitationList'
import AiChatSearchDialog from './AiChatSearchDialog'
import AiConversationOutline from './AiConversationOutline'
import AiCsvPreviewDialog from './AiCsvPreviewDialog'
import AiImageGalleryDialog from './AiImageGalleryDialog'
import AiImageMaskDialog from './AiImageMaskDialog'
import AiImageResult from './AiImageResult'
import AiImageWaiting from './AiImageWaiting'
import AiFileLibraryPicker from './AiFileLibraryPicker'
import AiMarkdown from './AiMarkdown'
import AiProjectDialog from './AiProjectDialog'
import { AiChatDocumentPicker } from './AiProjectDocumentPicker'
import AiProjectMemoryDialog from './AiProjectMemoryDialog'
import AiProjectShareDialog from './AiProjectShareDialog'
import AiProjectSourcesDialog from './AiProjectSourcesDialog'
import AiSharePanel from './AiSharePanel'
import AiReplySelectionAction from './AiReplySelectionAction'
import AiTextQuote from './AiTextQuote'
import AiToolsComposer from './AiToolsComposer'
import type { AiComposerAttachment, AiEditReference } from './AiToolsComposer'
import AiVoicePanel from './AiVoicePanel'
import type { AiVoicePanelHandle } from './AiVoicePanel'
import AiWritingDialog from './AiWritingDialog'
import type { AiWritingDialogHandle } from './AiWritingDialog'

/** One document picture handed to the composer from the parent shell. */
export type AssistantDocumentImage = {
  documentId: string
  requestId: string
  file: File
}

type AiAssistantDialogProps = {
  assistant: AiAssistantController
  token: string
  userName: string
  onClose: () => void
  /**
   * Store one settled reply — text or generated picture — as a NEW document.
   * Unlike insertion this needs no open document, so it also works from home.
   */
  onSaveAssistantDocument: (input: AiDocumentSave) => Promise<void>
  /**
   * Side-panel presentation. A docked assistant is a non-modal dialog so the
   * document stays editable beside it; the default is the full modal.
   */
  docked?: boolean
  /** Preferred presentation; omitted callers retain the original modal default. */
  presentation?: AssistantPresentation
  /** Shell viewport state used to compact the conversation header. */
  compactViewport?: boolean
  /** The shell's wide-editor breakpoint; side-by-side writing is desktop only. */
  wideViewport?: boolean
  /** Whether the current workspace can place the assistant beside a document. */
  dockAvailable?: boolean
  /** Parent-owned presentation preference. */
  onPresentationChange?: (next: AssistantPresentation) => void
  /** Title of the document the assistant is docked beside, if any. */
  documentTitle?: string
  /** Persisted document shown in the shell while the assistant is open. */
  activeDocumentId?: string | null
  /** Text the writer selected in that document, queued as this turn's context. */
  documentQuote?: string
  /** A picture picked in that document, waiting to be staged by the composer. */
  documentImage?: AssistantDocumentImage | null
  /** The parent owns the pending request, so only it can clear the exact one. */
  onConsumeDocumentImage?: (requestId: string) => void
  /** The parent owns the selection, so only it can drop the queued quote. */
  onClearDocumentQuote?: () => void
  /** Write one reply — raw markdown or structured editor content — into the current document. */
  onInsertContent?: (content: AiAssistantDocumentContent) => Promise<void>
  /** Insert one settled generated image into the current document. */
  onInsertImage?: (image: AiImage, prompt: string) => Promise<void>
  /** Parent-owned dock switch; without it the header offers no dock row. */
  onToggleDock?: () => void
  /** Switch from docked AI side panel to the unified right workbench panel. */
  onOpenWorkbench?: () => void
  /**
   * Parent-owned entry to the app's settings surface. The dialog keeps no copy:
   * it only closes its menu, returns focus, and asks the parent to raise it.
   */
  onOpenPersonalization: () => void
  onOpenModelSettings: () => void
  /** One-shot shell request to reveal the existing archived-chat history. */
  archivedChatsRequest: number | null
  onConsumeArchivedChatsRequest: (request: number) => void
  /** Canvas a fresh conversation starts from; `''` keeps the server's default. */
  defaultImageSize?: AiImageSize | ''
  /** Offer the wait-time game inside the in-flight illustration card. */
  showWaitingGame?: boolean
}

const STARTER_ICONS: Record<StarterKind, ReactNode> = {
  clarify: <ArtIcon name="idea-bulb" fallback={<Lightbulb size={18} />} />,
  outline: <ArtIcon name="table" fallback={<GitBranch size={18} />} />,
  search: <ArtIcon name="web-globe" fallback={<Search size={18} />} />,
  image: <ArtIcon name="ai-create-image" fallback={<ImageIcon size={18} />} />,
}

const MODE_LABEL: Record<AiMode, string> = { auto: '自动', chat: '对话', image: '插图' }
type ShortcutPanel = 'voice' | 'share'
const SHORTCUT_LABEL: Record<ShortcutPanel, string> = {
  voice: '语音对话',
  share: '分享对话',
}
const SAVE_LABEL: Record<AiChatSaveState, string> = {
  idle: '',
  saving: '保存中…',
  saved: '已保存',
  error: '未保存',
  conflict: '有冲突',
}

/**
 * One voice conversation bound to the chat that was active when the user opened
 * the panel. The member types are inferred from the controller contract so this
 * dialog never grows a second copy of the transcript shape.
 */
type VoiceConversation = NonNullable<ReturnType<AiAssistantController['openVoiceConversation']>>
/** Prior turns handed to the panel; mutable because the controller owns it. */
type VoiceHistory = VoiceConversation['history']
type VoiceTranscript = Parameters<VoiceConversation['commit']>[0]

const IMAGE_ACCEPT = '.png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp'
const SUPPORTED_MIME = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'text/plain', 'text/markdown', 'text/csv',
  'application/json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
])
const SUPPORTED_EXT = /\.(png|jpe?g|webp|pdf|txt|md|markdown|csv|json|docx|pptx|xlsx)$/i
/** Only a real CSV opens the table preview; plain text is never tabulated. */
const CSV_MIME = 'text/csv'
const CSV_EXT = /\.csv$/i
/** Formats the mask canvas can decode; an absent MIME is accepted for own assets. */
const MASK_MIME = new Set(['image/png', 'image/jpeg', 'image/webp'])

type ComposerAttachment = AiComposerAttachment & {
  file?: AiFileMetadata
  /** Already-owned personal library asset; removing it must not discard it. */
  libraryOwned?: boolean
  /** Composer-only: the original picked raster, kept for an in-place area pick. */
  imageSource?: File
  /** Composer-only: the painted mask for this attachment's own upload. */
  imageEditMask?: string
}
type ComposerEditReference = AiEditReference & { assetId: string; imageEditMask?: string }
/**
 * One open area picker. Both members are captured when it opens, so the picker
 * never re-resolves its source against later composer or chat state.
 *
 * `kind` keeps the two entrances apart: the brush only paints a mask for the
 * composer, while the annotation picker also submits a prompt as an explicit
 * edit turn. The union keeps each `apply` signature honest.
 */
type MaskTarget = {
  loadImage: (signal: AbortSignal) => Promise<Blob>
} & (
  | { kind: 'brush'; apply: (mask: string) => void }
  | { kind: 'annotation'; apply: (mask: string, prompt: string) => Promise<boolean> }
)
/**
 * One open spreadsheet preview. The name and loader are captured when it opens,
 * so the dialog never re-resolves its source against later composer state.
 */
type CsvTarget = {
  name: string
  loadFile: (signal: AbortSignal) => Promise<Blob>
}
/**
 * The one project modal that may be open. Creating is independent of the
 * conversation; settings and sharing are bound to the project they were opened
 * for; moving is bound to one saved chat id, so a later list refresh cannot
 * retarget it.
 */
type ProjectDialogState =
  | { kind: 'create' }
  | { kind: 'settings'; project: AiProject }
  | { kind: 'share'; project: AiProject }
  | { kind: 'move'; chatId: string; chatTitle: string }
/** Private drag payload: only a chat id minted by one of our own rows is moved. */
const PROJECT_DRAG_MIME = 'application/x-mdocs-ai-chat'
/** Drop-target key for the unassigned ("no project") row. */
const ALL_PROJECTS_KEY = '__mdocs-ai-all-projects__'

function isSupportedFile(file: File | AiFileMetadata): boolean {
  const mimeType = 'type' in file ? file.type : file.mimeType
  return SUPPORTED_MIME.has(mimeType) || SUPPORTED_EXT.test(file.name)
}

/** A CSV by metadata MIME or by its own name; plain text never matches. */
function isCsvFile(file: File | AiFileMetadata): boolean {
  const mimeType = 'type' in file ? file.type : file.mimeType
  return (mimeType || '').trim().toLowerCase() === CSV_MIME || CSV_EXT.test(file.name)
}

function isRasterFile(file: File | AiFileMetadata): boolean {
  return 'type' in file
    ? isAiRasterMime(file.type) || isAiRasterName(file.name)
    : isAiRasterMime(file.mimeType)
}

function readFileBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const result = reader.result
      if (typeof result !== 'string') {
        reject(new Error('无法读取文件，请重试。'))
        return
      }
      const comma = result.indexOf(',')
      resolve(comma >= 0 ? result.slice(comma + 1) : result)
    }
    reader.onerror = () => reject(new Error('无法读取文件，请重试。'))
    reader.readAsDataURL(file)
  })
}

function uploadErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return '附件上传失败，请重试。'
}

/** Only a settled text reply can seed a writing session. */
function isWritingSource(message: AiMessage): boolean {
  if (message.role !== 'assistant' || message.kind === 'image' || message.image) return false
  if (!message.content.trim()) return false
  // Persisted replies may predate `status`; streaming and failed ones never do.
  return message.status === 'complete' || message.status === undefined
}

/** Same text the transcript shows, so the draft starts from what was read. */
function writingMarkdown(message: AiMessage): string {
  return message.sources?.length ? appendInlineCitations(message.content, message.sources) : message.content
}

function replyDocumentContent(message: AiMessage, includeSources: boolean): AiAssistantDocumentContent {
  const markdown = writingMarkdown(message)
  return includeSources && message.documentSources?.length
    ? { content: markdown, documentSources: message.documentSources }
    : markdown
}

function selectedVisualContent(message: AiMessage, visual: AiVisual, includeSources: boolean): AiAssistantDocumentContent {
  const content = visualDocumentContent(visual)
  return includeSources ? { content, documentSources: message.documentSources, webSources: message.sources } : content
}

const MEMORY_COMMAND_FEEDBACK: Record<AiMemoryCommandOutcome, string> = {
  saved: '已保存到全局记忆。',
  'already-saved': '这条内容已在全局记忆中。',
  forgotten: '已删除匹配的全局记忆。',
  'not-found': '请在全局记忆中复制要删除的原文，再用「忘记：」发送。',
  disabled: '请先在个性化设置中开启「参考我保存的记忆」。',
  limit: '全局记忆已满。删除一条后可以继续添加。',
  'scope-unavailable': '请在普通对话或使用默认记忆的私人项目中管理全局记忆。',
}

/**
 * Only a settled assistant text reply is a candidate project source.
 *
 * A user turn, a generated picture, a failed or stopped answer, and the turn
 * that is still streaming stay out: the server snapshots the persisted reply
 * it already owns, so the row must be one it can read back unchanged.
 */
function isProjectSourceReply(message: AiMessage): boolean {
  if (message.role !== 'assistant' || message.kind === 'image' || message.image) return false
  if (!message.content.trim()) return false
  // Persisted replies may predate `status`; streaming and failed ones never do.
  return message.status === 'complete' || message.status === undefined
}

/** Only a persisted raster asset with no remote URL can be edited. */
function isOwnedMaskableImage(image: AiImage | undefined): image is AiImage {
  if (!image?.assetId || image.url) return false
  // An absent MIME is still maskable: the asset is our own and already loaded.
  return !image.mimeType || MASK_MIME.has(image.mimeType)
}

function canMaskImage(message: AiMessage): boolean {
  return isOwnedMaskableImage(message.image)
}

/**
 * Only a settled assistant image with a usable source may enter a document.
 *
 * A persisted asset, a sanitized HTTPS result, or an ephemeral inline data URL
 * all carry real pixels; a still-streaming or failed turn does not, so the row
 * never offers a source the document could not render.
 */
function isInsertableImage(message: AiMessage): message is AiMessage & { image: AiImage } {
  if (message.role !== 'assistant' || message.kind !== 'image' || !message.image) return false
  if (message.status !== 'complete' && message.status !== undefined) return false
  const image = message.image
  if (image.assetId) return true
  if (image.dataUrl?.startsWith('data:image/')) return true
  return !!sanitizeHttpsImageUrl(image.url)
}

function CitedMarkdown({
  content,
  sources,
  documents,
  ...markdownProps
}: ComponentProps<typeof AiMarkdown> & { sources?: AiWebSource[]; documents?: AiDocumentSource[] }) {
  const rendered = useMemo(() => {
    const inlineDocuments = (documents ?? []).map(document => ({
      documentId: document.documentId,
      href: documentSourceHref(document.documentId, window.location.href),
      citationOffsets: document.citationOffsets,
    }))
    return sources?.length || inlineDocuments.length
      ? appendInlineCitations(content, sources ?? [], inlineDocuments)
      : content
  }, [content, sources, documents])
  return <AiMarkdown {...markdownProps} content={rendered} />
}

export default function AiAssistantDialog({
  assistant, token, onClose, onSaveAssistantDocument,
  docked, presentation, dockAvailable = false, onPresentationChange,
  compactViewport = false, wideViewport = false,
  documentTitle, activeDocumentId, documentQuote, documentImage, onConsumeDocumentImage,
  onClearDocumentQuote, onInsertContent, onInsertImage, onToggleDock, onOpenWorkbench,
  onOpenPersonalization, onOpenModelSettings, archivedChatsRequest, onConsumeArchivedChatsRequest,
  defaultImageSize, showWaitingGame = true,
}: AiAssistantDialogProps) {
  const activePresentation = presentation ?? 'modal'
  const isDocked = presentation !== undefined
    ? presentation === 'dock' && (docked ?? true)
    : Boolean(docked)
  const compactHeader = compactViewport || isDocked
  const isPage = activePresentation === 'page'
  const isThreadEmpty = !assistant.chatLoading && assistant.displayMessages.length === 0
  const isPageEmpty = isPage && isThreadEmpty
  // Destructured once so the close callback depends on plain values instead of
  // the controller object's dotted members.
  const { temporary, saveState, discardTemporaryChat, openVoiceConversation, refreshProjects } = assistant
  const dialogRef = useRef<HTMLDialogElement | null>(null)
  const composerRef = useRef<HTMLTextAreaElement | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const shortcutTriggerRef = useRef<HTMLElement | null>(null)
  // The header menu trigger doubles as the focus-return anchor for a panel it opens.
  const headerMoreRef = useRef<HTMLButtonElement | null>(null)
  const shortcutViewRef = useRef<HTMLElement | null>(null)
  const voicePanelRef = useRef<AiVoicePanelHandle | null>(null)
  const writingEditorRef = useRef<AiWritingDialogHandle | null>(null)
  const focusReturn = useRef(createFocusReturn())
  const composerIme = useRef(compositionGuard())
  const stickToBottom = useRef(true)
  const [awayFromLatest, setAwayFromLatest] = useState(false)
  const previousChatId = useRef<string | null>(null)
  const hasOtherModalOpen = () => Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"], dialog[open]'))
    .some((node) => node !== dialogRef.current && !node.matches('.ai-writing-dialog.is-side-panel') && node.getClientRects().length > 0)
  /** Persist and close the writer before an action can replace its source. */
  const guardWritingTransition = useCallback((reason = '稿件暂未保存，请稍后重试。'): boolean => {
    if (!writingEditorRef.current) return true
    if (writingEditorRef.current.dismiss()) return true
    setNotice(reason)
    return false
  }, [])
  const draft = assistant.composerDraft
  const setDraft = assistant.setComposerDraft
  const [replyQuote, setReplyQuote] = useState<AiReplyQuote | null>(null)
  const replyQuoteRef = useRef<AiReplyQuote | null>(null)
  replyQuoteRef.current = replyQuote
  const [notice, setNotice] = useState('')
  const [readAloudErrorId, setReadAloudErrorId] = useState<string | null>(null)
  const readAloudTextCache = useRef(new Map<string, { content: string; text: string }>())
  // The quote's live value, captured by this render. An accepted turn must only
  // clear the selection it was built from, never a newer one queued meanwhile.
  const documentQuoteRef = useRef('')
  // One in-flight insert into the document; the ref closes the double-click gap
  // before the pending state has rendered.
  const [insertingReplyId, setInsertingReplyId] = useState<string | null>(null)
  const insertingReplyRef = useRef<string | null>(null)
  // The dock presentation this dialog last opened with. The native element is
  // reopened on a change, never remounted, so the draft and quote survive.
  const presentationRef = useRef(activePresentation)
  const [pageHistoryCollapsed, setPageHistoryCollapsed] = useState(false)
  const togglePageHistory = (collapsed: boolean) => {
    setPageHistoryCollapsed(collapsed)
    window.requestAnimationFrame(() => {
      const selector = collapsed ? '.ai-page-history-toggle' : '.ai-rail-collapse-btn'
      dialogRef.current?.querySelector<HTMLButtonElement>(selector)?.focus({ preventScroll: true })
    })
  }
  const [pinnedSectionOpen, setPinnedSectionOpen] = useState(true)
  const [projectsSectionOpen, setProjectsSectionOpen] = useState(() => assistant.projects.length > 0)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [historyVersionBarOpen, setHistoryVersionBarOpen] = useState(false)
  // Inline previews are distinct from the global read-only history controls:
  // only a preview opened from a message row may be continued by the composer.
  const [inlinePreviewVersionId, setInlinePreviewVersionId] = useState<string | null>(null)
  const pendingVersionRow = useRef<number | null>(null)
  const consumeArchivedChatsRequestRef = useRef(onConsumeArchivedChatsRequest)
  consumeArchivedChatsRequestRef.current = onConsumeArchivedChatsRequest
  const archivedHistoryTabRef = useRef<HTMLButtonElement | null>(null)
  const [chatSearchOpen, setChatSearchOpen] = useState(false)
  const [galleryOpen, setGalleryOpen] = useState(false)
  // A source-reply jump requested from the gallery, held until its chat is the
  // live transcript. Never set for a chat that is already active and loaded.
  const [pendingReplyJump, setPendingReplyJump] = useState<null | { chatId: string; messageId: string }>(null)
  const [shortcutPanel, setShortcutPanel] = useState<ShortcutPanel | null>(null)
  // Bound at the moment voice opens, so a later chat switch cannot retarget it.
  const [voiceConversation, setVoiceConversation] = useState<VoiceConversation | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editDraft, setEditDraft] = useState('')
  const [renamingId, setRenamingId] = useState<string | null>(null)
  const [renameDraft, setRenameDraft] = useState('')
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null)
  // One overflowing chat row open at a time: two actions menus must never
  // stack, so the open row is identified by id rather than by a per-row boolean.
  const [chatMenuId, setChatMenuId] = useState<string | null>(null)
  const [projectMenuId, setProjectMenuId] = useState<string | null>(null)
  const [pinningProjectId, setPinningProjectId] = useState<string | null>(null)
  // One header overflow menu, holding the secondary conversation actions.
  const [headerMenuOpen, setHeaderMenuOpen] = useState(false)
  // One message overflow menu at a time, isolated to the message that owns it,
  // so a transcript with many rows never stacks two open panels.
  const [messageMenuId, setMessageMenuId] = useState<string | null>(null)
  // A backdrop click that dismisses the menu must not also close the dialog.
  const menuDismissedAt = useRef(0)
  // Project surface: one modal, one scope switch, one move, one drag at a time.
  const [projectDialog, setProjectDialog] = useState<ProjectDialogState | null>(null)
  // The sources and memory surfaces are pinned to the project (and session)
  // they were opened for, so a later scope change cannot leave another
  // project's list on screen.
  const [sourcesProject, setSourcesProject] = useState<{ id: string; name: string } | null>(null)
  const [memoryProject, setMemoryProject] = useState<{ id: string; name: string } | null>(null)
  // One reply snapshot at a time. The ref blocks a second click before the
  // pending state has rendered; the state only labels the affected row.
  const [addingSourceKey, setAddingSourceKey] = useState<string | null>(null)
  const addingSourceRef = useRef<string | null>(null)
  const [switchingScope, setSwitchingScope] = useState(false)
  const [movingChatId, setMovingChatId] = useState<string | null>(null)
  const [draggingChatId, setDraggingChatId] = useState<string | null>(null)
  const [dragOverScope, setDragOverScope] = useState<string | null>(null)
  // Rail-local feedback for a scope switch, which happens behind the mobile
  // history overlay where the composer's notice would be invisible.
  const [projectRailError, setProjectRailError] = useState('')
  const [attachments, setAttachments] = useState<ComposerAttachment[]>([])
  const [stagedDocuments, setStagedDocuments] = useState<Array<{ id: string; title: string }>>([])
  const [documentPickerOpen, setDocumentPickerOpen] = useState(false)
  const [fileLibraryPickerOpen, setFileLibraryPickerOpen] = useState(false)
  const clearStagedDocuments = useCallback(() => {
    setStagedDocuments([])
    setDocumentPickerOpen(false)
  }, [])
  const attachmentsRef = useRef<ComposerAttachment[]>([])
  const uploadsRef = useRef(new Map<string, AbortController>())
  const [uploadNotice, setUploadNotice] = useState('')
  const [webSearch, setWebSearch] = useState(false)
  // Explicit canvas for a generated picture, or null while the writer has not
  // chosen one for this conversation. Null defers to the parent's default,
  // whereas an explicit `''` stays a real override that asks for the server's
  // own size, so the two cases must remain distinct.
  const [imageSizeChoice, setImageSize] = useState<AiImageSize | '' | null>(null)
  const imageSize = imageSizeChoice ?? defaultImageSize
  const [editReference, setEditReference] = useState<ComposerEditReference | null>(null)
  // The area picker's source and consumer; null while the picker is closed.
  const [maskTarget, setMaskTarget] = useState<MaskTarget | null>(null)
  // The spreadsheet preview's captured source; null while the preview is closed.
  const [csvTarget, setCsvTarget] = useState<CsvTarget | null>(null)
  const [dragActive, setDragActive] = useState(false)
  // A single-turn request hint; the saved composer mode remains user-owned.
  const [writingMode, setWritingMode] = useState(false)
  // One open writing session. The draft itself lives on the message (the
  // controller autosaves it), so this only pins which reply is being edited.
  const [writingSource, setWritingSource] = useState<null | {
    messageId: string
    markdown: string
    initial?: AiWritingDraft
    scope?: 'conversation' | 'selection'
    selectionKey?: string
  }>(null)
  const [writingPanelOverride, setWritingPanelOverride] = useState<boolean | null>(null)
  const writingPanelEligible = Boolean(writingSource && isPage && wideViewport && writingSource.scope !== 'selection')
  const writingPanel = Boolean(writingPanelEligible && (writingPanelOverride ?? true))
  const flushWritingBeforeSend = (): boolean => {
    if (!writingPanel || writingEditorRef.current?.flush()) return true
    setUploadNotice('稿件暂未保存，当前请求未发送。')
    return false
  }
  // Excerpt drafts belong only to this live assistant session. Keep each exact
  // selection separately so repeating it restores its own edited draft.
  const [selectionDrafts, setSelectionDrafts] = useState<Map<string, Map<string, AiWritingDraft>>>(() => new Map())
  const titleId = useId()
  const descriptionId = useId()
  const composerHintId = useId()
  const shortcutLabelId = useId()
  const transcriptId = useId()
  const headerMenuPanelId = useId()
  const messageMenuPanelId = useId()
  const outline = useMemo(() => buildConversationOutline(assistant.displayMessages), [assistant.displayMessages])
  const messageVersions = useMemo(
    () => buildAiMessageVersions(assistant.messages, assistant.versions, assistant.viewingVersionId),
    [assistant.messages, assistant.versions, assistant.viewingVersionId],
  )
  const outlineScope = `${assistant.activeChatId ?? 'blank'}:${assistant.viewingVersionId ?? 'current'}:${temporary ? 'temp' : 'saved'}`
  const temporaryEpoch = temporary ? assistant.displayMessages[0]?.id ?? 'empty' : 'saved'
  const readAloudScope = `${assistant.activeChatId ?? 'blank'}:${assistant.projectId ?? 'no-project'}:${temporaryEpoch}:${assistant.viewingVersionId ?? 'current'}`
  const readAloud = useAiReadAloud(readAloudScope)
  const readAloudScopeRef = useRef(readAloudScope)
  const readAloudSnapshotRef = useRef<{ id: string; content: string; scope: string } | null>(null)

  useEffect(() => {
    if (readAloudScopeRef.current !== readAloudScope) setReadAloudErrorId(null)
    readAloudScopeRef.current = readAloudScope
  }, [readAloudScope])

  const stopReadAloud = useCallback(() => {
    readAloudSnapshotRef.current = null
    readAloud.stop()
  }, [readAloud.stop])

  useEffect(() => {
    const activeId = readAloud.activeId
    if (!activeId) {
      readAloudSnapshotRef.current = null
      return
    }
    const snapshot = readAloudSnapshotRef.current
    const current = assistant.displayMessages.find((message) => message.id === activeId)
    if (!snapshot || snapshot.id !== activeId || snapshot.scope !== readAloudScope
      || !current || current.status !== 'complete' || current.content !== snapshot.content) {
      stopReadAloud()
    }
  }, [assistant.displayMessages, readAloud.activeId, readAloudScope, stopReadAloud])

  const writeAttachments = (update: (current: ComposerAttachment[]) => ComposerAttachment[]) => {
    const current = attachmentsRef.current
    const next = update(current)
    for (const attachment of current) {
      if (next.some((entry) => entry.key === attachment.key)) continue
      if (!attachment.file || attachment.libraryOwned || attachment.uploading || attachment.error) continue
      void assistant.discardStagedFile(attachment.file.id)
    }
    attachmentsRef.current = next
    setAttachments(next)
  }

  const abortUploads = () => {
    for (const controller of uploadsRef.current.values()) controller.abort()
    uploadsRef.current.clear()
  }

  const close = useCallback(() => {
    if (!guardWritingTransition('稿件暂未保存，助手仍保持打开。')) return
    stopReadAloud()
    const dialog = dialogRef.current
    // Leaving a temporary chat never writes history: discard unless a save is in flight.
    if (temporary && saveState !== 'saving') discardTemporaryChat()
    if (dialog?.open) dialog.close()
    onClose()
  }, [temporary, saveState, discardTemporaryChat, onClose, stopReadAloud, guardWritingTransition])

  const openShortcutPanel = useCallback((panel: ShortcutPanel, trigger: HTMLElement) => {
    if (assistant.temporary && panel === 'share') return
    if (panel === 'voice') {
      // Speech synthesis and the live voice transport must not compete.
      stopReadAloud()
      // Resolve the conversation against the chat that is open right now: a
      // later chat switch must never retarget a transcript already spoken.
      const conversation = openVoiceConversation()
      if (!conversation) return
      setVoiceConversation(conversation)
    }
    shortcutTriggerRef.current = trigger
    setShortcutPanel(panel)
  }, [assistant.temporary, openVoiceConversation, stopReadAloud])

  // Plain teardown. It is what the panels receive as onClose, so it must never
  // call back into the panel through its ref: that would recurse forever.
  const closeShortcutPanel = useCallback(() => {
    setVoiceConversation(null)
    setShortcutPanel(null)
  }, [])

  // Dialog-level dismissal (Escape, backdrop). When the voice panel is mounted
  // its ref flushes the pending turn and commits it; finish() invokes onClose,
  // which runs the plain teardown above. Everything else closes directly.
  const dismissShortcutPanel = useCallback(() => {
    const voicePanel = shortcutPanel === 'voice' ? voicePanelRef.current : null
    if (voicePanel) voicePanel.finish()
    else closeShortcutPanel()
  }, [shortcutPanel, closeShortcutPanel])

  const commitVoiceTranscript = useCallback((transcript: VoiceTranscript) => {
    // The bound conversation, never the controller, owns the target chat.
    const conversation = voiceConversation
    if (!conversation) return
    try {
      if (!conversation.commit(transcript)) setNotice('语音内容未能写入当前对话，请稍后重试。')
    } catch {
      setNotice('语音内容未能写入当前对话，请稍后重试。')
    }
  }, [voiceConversation])

  useEffect(() => {
    if (!shortcutPanel) {
      const trigger = shortcutTriggerRef.current
      if (!trigger) return
      shortcutTriggerRef.current = null
      const frame = window.requestAnimationFrame(() => {
        if (trigger.isConnected) trigger.focus({ preventScroll: true })
      })
      return () => window.cancelAnimationFrame(frame)
    }
    const frame = window.requestAnimationFrame(() => {
      const view = shortcutViewRef.current
      if (!view) return
      const closeButton = view.querySelector<HTMLElement>('[data-shortcut-close], button:not([disabled])')
      if (closeButton) closeButton.focus({ preventScroll: true })
      else view.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [shortcutPanel])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog) return
    const focus = focusReturn.current
    focus.record()
    // Docked is non-modal on purpose: the document beside it must stay usable.
    if (!dialog.open) {
      if (isDocked) dialog.show()
      else dialog.showModal()
    }
    const frame = window.requestAnimationFrame(() => {
      const composer = composerRef.current
      if (composer && !composer.disabled) composer.focus({ preventScroll: true })
      else dialog.querySelector<HTMLElement>('button:not([disabled])')?.focus({ preventScroll: true })
    })
    return () => {
      window.cancelAnimationFrame(frame)
      if (dialog.open) dialog.close()
      focus.restore({ overlay: dialog })
    }
    // Mount only: a dock change reopens the same element in the effect below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // First reveal the shared history pane and select its archived view.
  useEffect(() => {
    void refreshProjects()
  }, [refreshProjects])

  useEffect(() => {
    const request = archivedChatsRequest
    if (request === null) return
    assistant.setHistoryArchived(true)
    setHistoryOpen(true)
    if (isPage) setPageHistoryCollapsed(false)
  }, [archivedChatsRequest, assistant.setHistoryArchived, isPage])

  // Focus only after React has committed both state changes. This also handles
  // a lazy assistant mount: the dialog's presentation effect queues composer
  // focus first, and this later frame then moves focus to the archived tab.
  useEffect(() => {
    const request = archivedChatsRequest
    if (request === null || !historyOpen || !assistant.historyArchived) return
    const frame = window.requestAnimationFrame(() => {
      const dialog = dialogRef.current
      if (!dialog?.open) return
      const tab = archivedHistoryTabRef.current
      if (!tab?.isConnected || tab.getAttribute('aria-pressed') !== 'true') return
      tab.focus({ preventScroll: true })
      if (document.activeElement !== tab) return
      consumeArchivedChatsRequestRef.current(request)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [archivedChatsRequest, historyOpen, assistant.historyArchived])

  useEffect(() => {
    const dialog = dialogRef.current
    if (!dialog || presentationRef.current === activePresentation) return
    presentationRef.current = activePresentation
    if (!dialog.open) return
    // A modal cannot become non-modal while it stays open, so close and show the
    // same node in its new mode. React state (draft, attachments, quote) is
    // untouched: this never unmounts the dialog.
    const active = document.activeElement
    const resume = active instanceof HTMLElement && dialog.contains(active) ? active : null
    dialog.close()
    if (isDocked) dialog.show()
    else dialog.showModal()
    const frame = window.requestAnimationFrame(() => {
      if (resume?.isConnected) {
        resume.focus({ preventScroll: true })
        return
      }
      const composer = composerRef.current
      if (composer && !composer.disabled) composer.focus({ preventScroll: true })
      else dialog.querySelector<HTMLElement>('button:not([disabled])')?.focus({ preventScroll: true })
    })
    return () => window.cancelAnimationFrame(frame)
  }, [activePresentation, isDocked])

  useEffect(() => {
    const node = scrollRef.current
    if (!node || !stickToBottom.current) return
    node.scrollTop = node.scrollHeight
  }, [assistant.displayMessages, assistant.busy, assistant.phase])

  const jumpToReply = useCallback((index: number) => {
    const node = scrollRef.current
    if (!node) return
    const target = document.getElementById(`${transcriptId}-reply-${index}`)
    if (!target || !node.contains(target)) return
    stickToBottom.current = false
    node.scrollTop += target.getBoundingClientRect().top - node.getBoundingClientRect().top - 12
    target.focus({ preventScroll: true })
  }, [transcriptId])

  // A version switch can change the target id and height. Keep keyboard users
  // on the same logical message row and bring that row back into view.
  useEffect(() => {
    const index = pendingVersionRow.current
    if (index === null) return
    pendingVersionRow.current = null
    window.requestAnimationFrame(() => jumpToReply(index))
  }, [assistant.displayMessages, jumpToReply])

  // Focus the source reply of a picture picked from the gallery, but only once
  // the requested chat is live: the load finished and no version snapshot is
  // being browsed. A reply that the reload no longer contains is reported
  // instead of scrolling nowhere.
  useEffect(() => {
    if (!pendingReplyJump) return
    if (assistant.activeChatId !== pendingReplyJump.chatId) {
      setPendingReplyJump(null)
      return
    }
    if (assistant.chatLoading || assistant.viewingVersionId) return
    const messageId = pendingReplyJump.messageId
    // Cleared before the frame runs, so a transcript update in between cannot
    // schedule the jump twice. The callback itself re-checks the target.
    setPendingReplyJump(null)
    window.requestAnimationFrame(() => {
      const index = assistant.displayMessages.findIndex((message) => message.id === messageId)
      if (index < 0) {
        setNotice('这张图片对应的回复已不在当前对话中。')
        return
      }
      jumpToReply(index)
    })
  }, [pendingReplyJump, assistant.activeChatId, assistant.chatLoading, assistant.viewingVersionId, assistant.displayMessages, jumpToReply])

  // Scroll-only alignment: pins the transcript and clears the away flag without
  // stealing focus. The explicit "回到最新" command adds the focus step below.
  const scrollToLatest = useCallback(() => {
    const node = scrollRef.current
    if (!node) return
    stickToBottom.current = true
    node.scrollTop = node.scrollHeight
    setAwayFromLatest(false)
    return node
  }, [])

  const jumpToLatest = useCallback(() => {
    const node = scrollToLatest()
    if (!node) return
    const composer = composerRef.current
    if (composer && !composer.disabled) composer.focus({ preventScroll: true })
    else node.focus()
  }, [scrollToLatest])

  useEffect(() => {
    if (!notice) return
    const timer = window.setTimeout(() => setNotice(''), 4_000)
    return () => window.clearTimeout(timer)
  }, [notice])

  useEffect(() => {
    const previous = previousChatId.current
    previousChatId.current = assistant.activeChatId
    if (previous === assistant.activeChatId) return
    // The first autosave assigns an id to the current chat. Keep drafts whose
    // reply is still in the live transcript through that identity assignment.
    const sourceStillCurrent = assistant.displayMessages.some(
      (message) => message.id === writingSource?.messageId || selectionDrafts.has(message.id) || message.id === replyQuoteRef.current?.messageId,
    )
    if (previous !== null || !sourceStillCurrent) {
      setWritingSource(null)
      setSelectionDrafts(new Map())
      setReplyQuote(null)
    }
    // A first autosave only assigns an id to the same live chat. A transition
    // away from an established chat clears its staged document references.
    if (previous !== null) clearStagedDocuments()
    stickToBottom.current = true
    setAwayFromLatest(false)
    const node = scrollRef.current
    if (node) node.scrollTop = node.scrollHeight
    setEditingId(null)
    setEditDraft('')
    setDeleteConfirmId(null)
    setRenamingId(null)
    setChatMenuId(null)
    setWebSearch(false)
    setEditReference(null)
    setMaskTarget(null)
    setCsvTarget(null)
    setFileLibraryPickerOpen(false)
    setUploadNotice('')
    setDragActive(false)
    for (const controller of uploadsRef.current.values()) controller.abort()
    uploadsRef.current.clear()
    attachmentsRef.current = []
    setAttachments([])
    // A first save only assigns an id to the chat that is already open, so a
    // canvas pick survives it; a real chat change (or an explicit reset) drops
    // the local choice so the parent's default applies to the new chat.
    if (previous !== null) {
      setImageSize(null)
    }
  }, [assistant.activeChatId, assistant.displayMessages, selectionDrafts, writingSource, clearStagedDocuments])

  // Temporary/saved is a distinct conversation epoch even when the controller
  // keeps the same active id while promoting or discarding a temporary chat.
  const previousTemporary = useRef(temporary)
  useEffect(() => {
    if (previousTemporary.current === temporary) return
    previousTemporary.current = temporary
    setWritingSource(null)
    setSelectionDrafts(new Map())
    setReplyQuote(null)
    clearStagedDocuments()
    setFileLibraryPickerOpen(false)
  }, [temporary, clearStagedDocuments])

  useEffect(() => {
    setFileLibraryPickerOpen(false)
  }, [assistant.mode, token])

  useEffect(() => {
    if (assistant.viewingVersionId) setReplyQuote(null)
  }, [assistant.viewingVersionId])

  useEffect(() => {
    setInlinePreviewVersionId(null)
    setHistoryVersionBarOpen(false)
    setFileLibraryPickerOpen(false)
  }, [assistant.activeChatId, assistant.projectId, temporary])

  useEffect(() => {
    // Global history navigation stays read-only. Only the id selected by an
    // inline pager may unlock the continuation composer.
    if (inlinePreviewVersionId && inlinePreviewVersionId !== assistant.viewingVersionId) {
      setInlinePreviewVersionId(null)
    }
  }, [inlinePreviewVersionId, assistant.viewingVersionId])

  // A project modal is bound to the chat or scope it was opened from. A chat,
  // session, or project-set change makes that binding stale, so it is dismissed
  // rather than left acting on a target the user can no longer see.
  useEffect(() => {
    setProjectDialog(null)
  }, [assistant.activeChatId, temporary])

  useEffect(() => {
    if (assistant.projectsLoading) return
    setProjectDialog((current) => {
      if (current?.kind !== 'settings' && current?.kind !== 'share') return current
      const latest = assistant.projects.find((project) => project.id === current.project.id)
      // Settings is a write surface: a chat-only role may not keep it open,
      // while share stays open so chat members can view members or leave.
      if (!latest || (current.kind === 'settings' && (latest.role ?? 'owner') === 'chat')) return null
      return { ...current, project: latest }
    })
  }, [assistant.projects, assistant.projectsLoading])

  // The sources surface belongs to one project and one session. A real scope
  // or account change dismisses it rather than retargeting the open dialog;
  // the composer draft is untouched either way.
  useEffect(() => {
    setSourcesProject(null)
    setMemoryProject(null)
  }, [assistant.projectId, token])

  useEffect(() => {
    // A finished drag must never leave a stuck highlight behind.
    if (draggingChatId
      && !assistant.chats.some((chat) => chat.id === draggingChatId)
      && !assistant.pinnedChats.some((chat) => chat.id === draggingChatId)) {
      setDraggingChatId(null)
      setDragOverScope(null)
    }
  }, [assistant.chats, assistant.pinnedChats, draggingChatId])

  // A version snapshot has no editable message: drop the inline editor so its
  // draft can never leak back into the live transcript.
  useEffect(() => {
    if (!assistant.viewingVersionId) return
    setEditingId(null)
    setEditDraft('')
  }, [assistant.viewingVersionId])

  useEffect(() => {
    if (assistant.mode !== 'image') setEditReference(null)
  }, [assistant.mode])

  useEffect(() => {
    if (!assistant.service.toolsAvailable || assistant.mode === 'image') setWebSearch(false)
  }, [assistant.service.toolsAvailable, assistant.mode])

  useEffect(() => () => {
    for (const controller of uploadsRef.current.values()) controller.abort()
    uploadsRef.current.clear()
  }, [])

  const service = assistant.service
  const temporarySaving = temporary && saveState === 'saving'
  const temporaryLocked = assistant.busy || assistant.chatLoading || temporarySaving
  const temporaryHasUserTurn = assistant.messages.some((message) => message.role === 'user')
  const textAvailable = service.available || service.toolsAvailable
  const imageModeAvailable = service.imageAvailable || service.imageEditAvailable
  const unavailable = service.checked && !textAvailable && !imageModeAvailable
  const imageGenerateUnavailable = service.checked && !service.imageAvailable
  const canAttach = service.checked
    && (assistant.mode === 'image' ? service.imageEditAvailable : service.toolsAvailable)
  const canWebSearch = service.checked && service.toolsAvailable && assistant.mode !== 'image'
  const lastMessage = assistant.messages[assistant.messages.length - 1]
  const generatingMessageId = !assistant.viewingVersion && assistant.imageGenerating && lastMessage?.role === 'assistant'
    ? lastMessage.id
    : null
  const composerDisabled = assistant.chatLoading || (!!assistant.viewingVersion && !inlinePreviewVersionId) || temporarySaving
    || !assistant.activeChatOwned
  const canChooseLibraryFiles = Boolean(token) && assistant.activeChatOwned && !temporary && canAttach
    && !composerDisabled && !assistant.chatArchived && !assistant.busy
    && (!inlinePreviewVersionId || assistant.saveState === 'idle' || assistant.saveState === 'saved')
  const inlineSendBlocked = Boolean(inlinePreviewVersionId)
    && (assistant.chatArchived || (assistant.saveState !== 'idle' && assistant.saveState !== 'saved'))
  // Study mode belongs to the conversation and is text-answer only: offer the
  // toggle whenever a text answer is possible (a chat model, or tools/auto
  // routing on a tools-only deployment) and never beside an explicit image turn.
  //
  // The toggle writes the assistant's own preference and nothing else. It does
  // not touch the composer mode: an explicit image turn omits the study flag on
  // its own (controller and server do that), so switching to image and back to
  // text keeps the user's preference, and an active preference still leaves
  // automatic routing free to pick the image path when the request asks for it.
  const studyMode = assistant.studyMode
  const canStudy = service.checked && assistant.mode !== 'image' && !assistant.viewingVersion
    && (service.available || service.toolsAvailable)
  // Multi-point annotation writes an explicit image turn, so it needs edit
  // support and a live, non-temporary conversation with an unlocked composer.
  const annotationReady = service.imageEditAvailable && !assistant.viewingVersion && !assistant.busy && !temporary && !composerDisabled
    && assistant.activeChatOwned
  // Voice is gated on the conversation's own state: the panel checks the
  // voice service independently, so a voice-only deployment still gets in even
  // when no text or image model is configured. A shared read-only chat has no
  // writable transcript for a committed voice turn.
  const voiceDisabled = assistant.chatArchived || !!assistant.viewingVersion || temporarySaving || assistant.busy
    || !assistant.activeChatOwned
  const voiceHistory: VoiceHistory | undefined = voiceConversation?.history
  const attachmentsUploading = attachments.some((attachment) => attachment.uploading)
  const attachmentsFailed = attachments.some((attachment) => attachment.error)
  const hasReadyFiles = attachments.some((attachment) => attachment.file)
  // A single ready raster with its original File can be area-selected in place,
  // even outside image mode, so the picker is reachable before choosing a mode.
  const soleAttachableRaster = attachments.length === 1
    && attachments[0]!.file !== undefined
    && !attachments[0]!.uploading
    && !attachments[0]!.error
    && (attachments[0]!.imageSource !== undefined || attachments[0]!.libraryOwned === true)
    && service.imageEditAvailable
  const attachmentView = attachments.map((attachment) => {
    const sole = soleAttachableRaster && attachments[0]!.key === attachment.key
    const hasSelectedArea = sole && assistant.mode === 'image' && Boolean(attachment.imageEditMask)
    // Only a ready CSV card offers the read-only table preview.
    const canPreview = attachment.file !== undefined && !attachment.uploading && !attachment.error
      && isCsvFile(attachment.file)
    if (!sole && !hasSelectedArea && !canPreview) return attachment
    return {
      ...attachment,
      canSelectArea: sole,
      hasSelectedArea,
      ...(canPreview ? { canPreview: true } : {}),
    }
  })
  const sendMissing = replyQuote
    ? (hasReadyFiles ? !service.toolsAvailable : !service.available)
    : assistant.mode === 'image'
    ? (editReference || hasReadyFiles ? !service.imageEditAvailable : !service.imageAvailable)
    : !service.available && !service.toolsAvailable
  // The document selection queued for the next turn. The parent owns it, so the
  // dialog only reads it, sends it, and asks the parent to clear it on success.
  const documentQuoteText = (documentQuote ?? '').trim()
  documentQuoteRef.current = documentQuoteText
  const quotePending = documentQuoteText.length > 0
  const replyQuotePending = Boolean(replyQuote?.text)
  const documentsPending = stagedDocuments.length > 0
  const memoryCommand = assistant.mode !== 'image' ? parseMemoryCommand(draft) : null
  const memoryAction = useAiMemoryCommand({
    token, temporary, chatId: assistant.activeChatId, projectId: assistant.projectId,
  })
  const memoryFeedback = memoryAction.feedback
  const memoryPending = memoryFeedback?.pending === true
  const composerHasNavigationBlockingWork = Boolean(quotePending || replyQuotePending
    || documentsPending || attachments.length || editReference || editingId)
  // An explicit image turn cannot carry a text quote. Rather than silently
  // dropping either one, keep the quote visible and hold the send until the
  // writer removes it or leaves image mode.
  const quoteBlocksSend = quotePending && assistant.mode === 'image'
  const replyQuoteImageConflict = replyQuotePending && (assistant.mode === 'image' || Boolean(editReference))
  const documentsBlockSend = documentsPending && assistant.mode === 'image'
  const blank = !assistant.activeChatId && assistant.messages.length === 0
  const saveBlocked = assistant.saveState === 'error' || assistant.saveState === 'conflict'
  // Only genuinely exceptional state earns a header note; the ordinary case
  // relies on the title for context.
  const headerStatus = temporary
    ? '临时对话不会写入历史记录；只有主动保存才会留下记录。'
    : assistant.chatArchived
      ? '这段对话已归档。'
      : inlinePreviewVersionId
        ? '正在查看所选版本。'
        : assistant.viewingVersion
          ? '正在查看历史版本，不会重新请求 AI。'
          : assistant.activeChatId && !assistant.activeChatOwned
            ? '这是只读共享对话，不能继续发送消息。'
            : ''
  const activeProject = assistant.projectId
    ? assistant.projects.find((project) => project.id === assistant.projectId) ?? null
    : null
  const starterProjectId = assistant.projectId ?? undefined
  const starterDocumentId = starterProjectId ? undefined : activeDocumentId ?? undefined
  const starterRequestAllowed = canRequestStarterSuggestions({
    token, blank, temporary, reviewing: Boolean(assistant.viewingVersion || assistant.activeChatId),
    hidden: shortcutPanel !== null || historyOpen, textAvailable: service.available,
    scopeLoading: assistant.projectsLoading || assistant.chatLoading || switchingScope || Boolean(assistant.projectId && !activeProject),
    quote: quotePending || replyQuotePending,
    stagedReferences: Boolean(stagedDocuments.length || attachments.length || editReference || draft.trim()),
  })
  const starters = useAiStarterSuggestions({
    enabled: starterRequestAllowed, token, projectId: starterProjectId, documentId: starterDocumentId,
    revision: activeProject?.name ?? documentTitle, model: assistant.chatModel, defaultModel: service.chatModel,
  })
  const visibleStarterSuggestions = filterStarterSuggestions(starters.suggestions, {
    chat: service.available, search: service.toolsAvailable, image: service.imageAvailable,
  })
  // A chat-only member may browse a project and its materials, but never
  // change its settings or membership.
  const activeProjectChatOnly = activeProject?.role === 'chat'
  const canManageProject = activeProject !== null && !activeProjectChatOnly
  // A drag is only offered from a settled, saved, non-temporary conversation,
  // and is refused again when the drop lands in case the state changed mid-drag.
  const chatDragAllowed = !temporary && !assistant.busy && !assistant.chatLoading
    && !saveBlocked && !temporarySaving
  const findChatSummary = (id: string) => assistant.chats.find((chat) => chat.id === id)
    ?? assistant.pinnedChats.find((chat) => chat.id === id)
    ?? null
  const draggedChat = draggingChatId
    ? findChatSummary(draggingChatId)
    : null
  const shareDisabled = !assistant.activeChatId || assistant.busy || assistant.chatLoading
    || !!assistant.viewingVersion || assistant.saveState === 'saving' || saveBlocked || temporary
    || !assistant.activeChatOwned || activeProject?.isShared === true
  /**
   * Where a reply snapshot would go, or null when this surface cannot offer it.
   *
   * The transcript must already be persisted (idle/saved, no write in flight)
   * and the conversation must be a saved one inside a real project: a
   * temporary draft or a browsed version has no source row to snapshot.
   */
  const projectSourceScope = activeProject && !temporary && !assistant.viewingVersion
    && !assistant.busy && !assistant.chatLoading && assistant.activeChatId !== null
    && activeProject.role !== 'chat'
    && (assistant.saveState === 'idle' || assistant.saveState === 'saved')
    ? { projectId: activeProject.id, projectName: activeProject.name, chatId: assistant.activeChatId }
    : null

  // Message ids already carry the controller's chat scope, and a discarded
  // temporary chat takes its drafts with it, so no extra key is needed here.
  const openWriting = (message: AiMessage) => {
    if (temporarySaving || assistant.busy || assistant.viewingVersion || !assistant.activeChatOwned) return
    if (writingSource?.messageId === message.id && writingSource.scope !== 'selection') return
    if (!guardWritingTransition()) return
    setWritingPanelOverride(null)
    // The initial draft is pinned: later autosaves must not reset the editor.
    setWritingSource({ messageId: message.id, markdown: writingMarkdown(message), initial: message.writingDraft, scope: 'conversation' })
  }

  const startWritingSelection = (messageId: string, selectionKey: string, draft: AiWritingDraft) => {
    if (temporarySaving || assistant.busy || assistant.chatLoading || assistant.viewingVersion
      || !assistant.activeChatOwned || hasOtherModalOpen()
      || !assistant.displayMessages.some((message) => message.id === messageId && isWritingSource(message))) return
    if (writingSource?.messageId === messageId && writingSource.selectionKey === selectionKey) return
    if (!guardWritingTransition()) return
    setWritingPanelOverride(null)
    const restored = selectionDrafts.get(messageId)?.get(selectionKey)
    setWritingSource({
      messageId,
      selectionKey,
      markdown: draft.title,
      initial: restored ?? draft,
      scope: 'selection',
    })
  }

  const changeWritingDraft = (draft: AiWritingDraft): boolean => {
    if (!writingSource) return false
    if (writingSource.scope === 'selection' && writingSource.selectionKey) {
      const { messageId, selectionKey } = writingSource
      setSelectionDrafts((current) => {
        const next = new Map(current)
        const perMessage = new Map(next.get(messageId) ?? [])
        // Keep a small in-memory working set: selections can be arbitrary text
        // ranges and this cache is intentionally never written to the server.
        perMessage.delete(selectionKey)
        perMessage.set(selectionKey, draft)
        while (perMessage.size > 8) perMessage.delete(perMessage.keys().next().value as string)
        next.set(messageId, perMessage)
        while (next.size > 24) next.delete(next.keys().next().value as string)
        return next
      })
      return true
    }
    return assistant.updateWritingDraft(writingSource.messageId, draft)
  }

  const selectStarter = (starter: StarterSuggestion) => {
    if (assistant.busy || assistant.chatLoading || unavailable || temporarySaving
      || draft.trim() || attachments.length > 0 || editReference || documentsPending) return
    if (starter.mode === 'image' && imageGenerateUnavailable) return
    if (starter.mode !== 'image' && !textAvailable) return
    if (starter.webSearch && !service.toolsAvailable) return
    assistant.setMode(starter.mode)
    setWebSearch(Boolean(starter.webSearch))
    setDraft(starter.prompt)
    window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
  }

  const starterSuggestionButtons = starterRequestAllowed && !documentsPending && starters.settled
    ? <div className="ai-starter-group" role="group" aria-label="建议的任务">
      <div className="ai-starters">
        {visibleStarterSuggestions.map((starter) => {
          const disabled = assistant.busy || assistant.chatLoading || unavailable
            || (starter.mode === 'image' ? imageGenerateUnavailable : !textAvailable)
            || (starter.webSearch && !service.toolsAvailable)
          return <button key={starter.id} type="button" className="ai-starter" disabled={disabled} onClick={() => selectStarter(starter)}>
            <span className="ai-starter-icon">{STARTER_ICONS[starter.kind]}</span>
            <b>{starter.title}</b>
          </button>
        })}
      </div>
      <div className="ai-starter-actions">
        <span role="status">{starters.loading ? '正在生成建议…' : visibleStarterSuggestions.length === 0 ? '暂时无法生成任务建议。' : ''}</span>
        <button type="button" className="icon-btn" aria-label="重新生成任务建议" title="重新生成任务建议"
          aria-disabled={starters.loading} onClick={starters.refresh}>
          <ArtIcon name="redo" fallback={<RefreshCw size={15} />} />
        </button>
      </div>
    </div>
    : null

  const handleFileDownload = async (file: AiFileMetadata) => {
    try {
      await assistant.downloadFile(file)
      setNotice('附件已开始下载。')
    } catch (error) {
      setNotice((error as Error).message || '附件下载失败，请稍后重试。')
    }
  }

  /**
   * Open the table preview from metadata alone. The controller resolves the
   * bytes, so a saved attachment is fetched as the signed-in owner and a
   * temporary draft reads from RAM; nothing is re-uploaded here.
   */
  const openCsvPreview = (file: AiFileMetadata) => {
    if (!isCsvFile(file)) return
    setCsvTarget({
      name: file.name,
      loadFile: (signal) => assistant.loadFile(file, signal),
    })
  }

  /** Preview a staged CSV from the composer, once its upload has settled. */
  const previewAttachment = (key: string) => {
    const attachment = attachmentsRef.current.find((entry) => entry.key === key)
    const file = attachment?.file
    if (!attachment || !file || attachment.uploading || attachment.error) return
    openCsvPreview(file)
  }

  const uploadOne = async (key: string, file: File) => {
    const controller = new AbortController()
    uploadsRef.current.set(key, controller)
    try {
      const base64 = await readFileBase64(file)
      if (controller.signal.aborted) return
      const metadata = await assistant.uploadFile(file.name, base64, controller.signal)
      const staged = attachmentsRef.current.some((attachment) => attachment.key === key)
      if (controller.signal.aborted || !staged) {
        await assistant.discardStagedFile(metadata.id)
        return
      }
      writeAttachments((current) => current.map((attachment) => attachment.key === key
        ? {
          ...attachment,
          uploading: false,
          file: metadata,
          name: metadata.name,
          size: metadata.size,
          // Only a raster can be area-selected; the File stays in RAM so the
          // mask dialog never has to re-upload it.
          imageSource: isRasterFile(metadata) ? file : undefined,
        }
        : attachment))
    } catch (error) {
      if (controller.signal.aborted) return
      const message = uploadErrorMessage(error)
      writeAttachments((current) => current.map((attachment) => attachment.key === key
        ? { ...attachment, uploading: false, error: message }
        : attachment))
      setUploadNotice(message)
    } finally {
      uploadsRef.current.delete(key)
    }
  }

  const chooseFiles = async (incoming: File[]) => {
    if (!incoming.length || !canAttach || composerDisabled || assistant.busy) return
    setUploadNotice('')
    if (assistant.mode === 'image') {
      if (incoming.length !== 1) {
        setUploadNotice('插图模式只能上传一张参考图片。')
        return
      }
      const file = incoming[0]!
      if (!isRasterFile(file)) {
        setUploadNotice('插图模式仅支持 PNG、JPG 或 WebP 图片。')
        return
      }
      if (!file.size) {
        setUploadNotice('图片内容为空，请重新选择。')
        return
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setUploadNotice('图片超过 8 MiB 上限。')
        return
      }
      abortUploads()
      setEditReference(null)
      const key = newAiId()
      writeAttachments(() => [{ key, name: file.name || '图片', size: file.size, uploading: true }])
      await uploadOne(key, file)
      return
    }

    const current = attachmentsRef.current
    const slots = MAX_ATTACHMENT_FILES - current.length
    if (slots <= 0) {
      setUploadNotice('最多只能添加 4 个附件。')
      return
    }
    let total = current.reduce((sum, attachment) => sum + (attachment.error ? 0 : attachment.size), 0)
    const accepted: Array<{ key: string; file: File }> = []
    let problem = ''
    for (const file of incoming) {
      if (accepted.length >= slots) {
        problem = '最多只能添加 4 个附件，已忽略多余文件。'
        break
      }
      if (!isSupportedFile(file)) {
        problem = '不支持「' + file.name + '」的文件类型。'
        continue
      }
      if (!file.size) {
        problem = '「' + file.name + '」内容为空。'
        continue
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        problem = '「' + file.name + '」超过 8 MiB 上限。'
        continue
      }
      if (total + file.size > MAX_ATTACHMENT_TOTAL_BYTES) {
        problem = '附件合计不能超过 16 MiB。'
        continue
      }
      total += file.size
      accepted.push({ key: newAiId(), file })
    }
    if (problem) setUploadNotice(problem)
    if (!accepted.length) return
    writeAttachments((list) => [
      ...list,
      ...accepted.map((entry) => ({
        key: entry.key,
        name: entry.file.name || '未命名附件',
        size: entry.file.size,
        uploading: true,
      })),
    ])
    for (const entry of accepted) {
      if (!attachmentsRef.current.some((attachment) => attachment.key === entry.key)) continue
      await uploadOne(entry.key, entry.file)
    }
  }

  const confirmLibraryFiles = (picked: readonly AiFileMetadata[]) => {
    setUploadNotice('')
    if (!canChooseLibraryFiles) {
      setFileLibraryPickerOpen(false)
      return
    }
    const current = attachmentsRef.current
    const imageOnly = assistant.mode === 'image'
    if (imageOnly) {
      if (picked.length !== 1 || !isRasterFile(picked[0]!)) {
        setUploadNotice('插图模式只能选择一张 PNG、JPG 或 WebP 图片。')
        setFileLibraryPickerOpen(false)
        return
      }
      const file = picked[0]!
      if (!file.size || file.size > MAX_ATTACHMENT_BYTES) {
        setUploadNotice(!file.size ? '图片内容为空。' : '图片超过 8 MiB 上限。')
        setFileLibraryPickerOpen(false)
        return
      }
      setEditReference(null)
      writeAttachments(() => [{ key: newAiId(), file, libraryOwned: true, name: file.name, size: file.size }])
      setFileLibraryPickerOpen(false)
      window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
      return
    }

    const existingIds = new Set(current.flatMap((entry) => entry.file ? [entry.file.id] : []))
    let count = current.length
    let total = current.reduce((sum, entry) => sum + (entry.error ? 0 : entry.size), 0)
    const accepted: AiFileMetadata[] = []
    let problem = ''
    for (const file of picked) {
      if (existingIds.has(file.id) || accepted.some((item) => item.id === file.id)) continue
      if (count >= MAX_ATTACHMENT_FILES) { problem = '最多只能添加 4 个附件。'; break }
      if (!isSupportedFile(file)) { problem = '不支持「' + file.name + '」的文件类型。'; continue }
      if (!file.size) { problem = '「' + file.name + '」内容为空。'; continue }
      if (file.size > MAX_ATTACHMENT_BYTES) { problem = '「' + file.name + '」超过 8 MiB 上限。'; continue }
      if (total + file.size > MAX_ATTACHMENT_TOTAL_BYTES) { problem = '附件合计不能超过 16 MiB。'; continue }
      total += file.size
      count++
      accepted.push(file)
    }
    if (problem) setUploadNotice(problem)
    if (accepted.length) writeAttachments((list) => [
      ...list,
      ...accepted.map((file) => ({ key: newAiId(), file, libraryOwned: true, name: file.name, size: file.size })),
    ])
    setFileLibraryPickerOpen(false)
    window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
  }

  // `chooseFiles` closes over live composer state and is recreated each render,
  // so a request arriving later must use the current one, not a stale copy.
  const chooseFilesRef = useRef(chooseFiles)
  chooseFilesRef.current = chooseFiles
  const consumedDocumentImages = useRef(new Set<string>())

  useEffect(() => {
    const request = documentImage
    if (!request || !service.checked || assistant.chatLoading) return
    if (consumedDocumentImages.current.has(request.requestId)) return
    consumedDocumentImages.current.add(request.requestId)
    // Stage the document picture like an ordinary pick: the draft, quote, and
    // mode are untouched and no turn is sent. If the composer is blocked, or
    // the writer has switched to image mode since asking, staging would replace
    // what they are holding, so report it instead of dropping the request.
    if (!canAttach || composerDisabled || assistant.busy || assistant.mode === 'image') {
      setUploadNotice('当前无法添加文档图片，请稍后重试。')
      onConsumeDocumentImage?.(request.requestId)
      return
    }
    void chooseFilesRef.current([request.file])
    onConsumeDocumentImage?.(request.requestId)
  }, [
    documentImage, service.checked, assistant.chatLoading, assistant.busy, assistant.mode,
    canAttach, composerDisabled, onConsumeDocumentImage,
  ])

  const removeAttachment = (key: string) => {
    uploadsRef.current.get(key)?.abort()
    uploadsRef.current.delete(key)
    writeAttachments((current) => current.filter((attachment) => attachment.key !== key))
  }

  const beginImageEdit = (message: AiMessage, imageEditMask?: string) => {
    if (!assistant.activeChatOwned) return
    const image = message.image
    if (!service.imageEditAvailable || !image?.assetId) return
    const mask = typeof imageEditMask === 'string' && imageEditMask.trim() ? imageEditMask : undefined
    abortUploads()
    attachmentsRef.current = []
    setAttachments([])
    setWebSearch(false)
    setUploadNotice('')
    // A plain reference replaces any earlier mask, so the mask is carried by the
    // reference itself rather than by a second piece of composer state.
    setEditReference({
      assetId: image.assetId,
      name: message.imagePrompt || 'AI 插图',
      display: image.dataUrl || sanitizeHttpsImageUrl(image.url) || '',
      selectedArea: Boolean(mask),
      imageEditMask: mask,
    })
    assistant.setMode('image')
    setNotice(mask ? '已把圈选区域设为编辑参考。' : '已把这张图片设为编辑参考。')
    window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
  }

  /**
   * Area-select the composer's own upload. The attachment is never replaced or
   * re-uploaded: the mask is stored beside it and forwarded on send.
   */
  const selectAttachmentArea = (key: string) => {
    if (!service.imageEditAvailable || composerDisabled || assistant.busy) return
    const current = attachmentsRef.current
    // Exactly one attachment: a mask always refines one single edit source.
    const attachment = current.length === 1 && current[0]!.key === key ? current[0]! : undefined
    const sourceFile = attachment?.file && !attachment.uploading && !attachment.error
      ? attachment.imageSource
      : undefined
    const metadata = attachment?.file
    if (!attachment || !metadata || (!sourceFile && !attachment.libraryOwned)) return
    setMaskTarget({
      kind: 'brush',
      // Library bytes are fetched only after the user opens the mask picker.
      loadImage: (signal) => sourceFile ? Promise.resolve(sourceFile) : assistant.loadFile(metadata, signal),
      apply: (mask) => {
        if (!mask.trim()) return
        const latest = attachmentsRef.current
        // The picker may outlive an upload replacement or a removal.
        const target = latest.length === 1 && latest[0]!.key === key && latest[0]!.file?.id === metadata.id
          ? latest[0]!
          : undefined
        if (!target) return
        writeAttachments((list) => list.map((entry) => entry.key === key
          ? { ...entry, imageEditMask: mask }
          : entry))
        assistant.setMode('image')
        setWebSearch(false)
        window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
      },
    })
  }

  /** Drop only the painted mask; the attachment and the current mode stay. */
  const clearAttachmentArea = (key: string) => {
    const attachment = attachmentsRef.current.find((entry) => entry.key === key)
    if (!attachment?.imageEditMask) return
    writeAttachments((list) => list.map((entry) => entry.key === key
      ? { ...entry, imageEditMask: undefined }
      : entry))
  }

  /**
   * One explicit annotation turn: the painted mask plus the prompt the picker
   * collected, applied to the same owned asset. It resolves as soon as the
   * controller queues the turn, not when the provider answers, so the picker
   * closes without waiting for the new picture.
   */
  const sendAnnotationEdit = (image: AiImage, mask: string, prompt: string): Promise<boolean> => {
    const content = prompt.trim()
    if (!image.assetId || !content) return Promise.resolve(false)
    if (!flushWritingBeforeSend()) return Promise.resolve(false)
    // The transcript owns the new turn from its first queued message.
    stickToBottom.current = true
    return new Promise((resolve) => {
      let settled = false
      const settle = (accepted: boolean) => {
        if (settled) return
        settled = true
        resolve(accepted)
      }
      // The composer's draft, attachments, staged reference, mode, and web
      // search stay exactly as they were: this turn never touches the composer.
      void assistant.send(content, 'image', {
        imageEditAssetId: image.assetId,
        imageEditMask: mask,
        imageSize: imageSize || undefined,
        keepComposerMode: true,
        onAccepted: () => settle(true),
      }).then((accepted) => settle(accepted), () => settle(false))
    })
  }

  /** Open the annotate picker on one owned generated raster. */
  const openImageAnnotation = (image: AiImage | undefined) => {
    if (!annotationReady || !isOwnedMaskableImage(image)) return
    setMaskTarget({
      kind: 'annotation',
      loadImage: (signal) => assistant.loadImageAsset(image, signal),
      apply: (mask: string, prompt: string) => sendAnnotationEdit(image, mask, prompt),
    })
  }

  /** Annotate a saved gallery picture: close this gallery, then open the picker. */
  const annotateGalleryImage = (entry: AiImageGalleryItem) => {
    if (!annotationReady || !isOwnedMaskableImage(entry.image)) return
    // Never stack two native modals: the gallery goes first, then the picker.
    setGalleryOpen(false)
    setMaskTarget({
      kind: 'annotation',
      loadImage: (signal) => assistant.loadImageAsset(entry.image, signal),
      apply: (mask: string, prompt: string) => sendAnnotationEdit(entry.image, mask, prompt),
    })
  }

  const submit = async () => {
    const draftValue = draft
    const quote = quotePending ? documentQuoteText : ''
    const stagedReplyQuote = replyQuote
    const documentIds = documentsPending ? stagedDocuments.map((document) => document.id) : []
    // Document references can request a summary on their own. A reply excerpt
    // attaches to a question the writer enters.
    const prompt = draftValue.trim()
    if ((!prompt && !quote && !documentIds.length) || (stagedReplyQuote && !prompt) || assistant.busy || memoryPending || composerDisabled || temporarySaving) return
    if (inlineSendBlocked) return
    if (memoryCommand) {
      if (assistant.chatArchived || assistant.viewingVersion) {
        setUploadNotice('请回到可继续编辑的对话，再发送记忆指令。')
        return
      }
      if (quote || stagedReplyQuote || documentIds.length || attachments.length || editReference) {
        setUploadNotice('请先移除附件和引用，再单独发送记忆指令。')
        return
      }
      if (!memoryCommand.text) {
        setUploadNotice('请在冒号后输入要记住或忘记的内容。')
        return
      }
      if (memoryCommand.text.length > MAX_AI_MEMORY_CHARS) {
        setUploadNotice('单条记忆最多 ' + MAX_AI_MEMORY_CHARS + ' 字。')
        return
      }
      setUploadNotice('')
      if (await memoryAction.run(memoryCommand)) {
        setDraft(current => current === draftValue ? '' : current)
      }
      return
    }
    if (stagedReplyQuote && (!assistant.activeChatOwned || assistant.viewingVersion)) return
    if (replyQuoteImageConflict) {
      setUploadNotice('回复选段只能发送文字对话，请切回对话或自动模式。')
      return
    }
    if (quote && quoteBlocksSend) {
      setUploadNotice('文档选段只能在对话中发送，请先移除选段或退出图片模式。')
      return
    }
    if (documentIds.length && documentsBlockSend) {
      setUploadNotice('文档库引用只能在对话中发送；请移除引用，或切回对话 / 自动模式。')
      return
    }
    if (attachmentsUploading) {
      setUploadNotice('附件正在上传，请稍候再发送。')
      return
    }
    if (attachmentsFailed) {
      setUploadNotice('请先移除上传失败的附件。')
      return
    }
    // A quote pins this turn to an explicit chat request. Sending it through
    // auto routing could pick the image path and silently drop the quote.
    const sendWritingMode = writingMode && assistant.mode !== 'image' && !studyMode
    const sendMode: AiMode = stagedReplyQuote || quote || documentIds.length || sendWritingMode ? 'chat' : assistant.mode
    const content = prompt || (quote
      ? '请阅读我引用的文档选段，先概括它的要点，再给出可以继续推进的建议。'
      : '请阅读我引用的文档，概括要点并回答我的问题。')
    const files = attachments.flatMap((attachment) => attachment.file ? [attachment.file] : [])
    if (sendMode === 'image') {
      if (editReference) {
        if (!service.imageEditAvailable) {
          setUploadNotice('当前部署没有启用图片编辑。')
          return
        }
      } else if (files.length === 0) {
        if (!service.imageAvailable) {
          setUploadNotice('当前部署没有启用插图生成。')
          return
        }
      } else if (files.length !== 1 || !isRasterFile(files[0]!)) {
        setUploadNotice('图片编辑只支持一张 PNG、JPG 或 WebP 图片。')
        return
      } else if (!service.imageEditAvailable) {
        setUploadNotice('当前部署没有启用图片编辑。')
        return
      }
    } else if (files.length && !service.toolsAvailable) {
      setUploadNotice('当前部署没有启用文件分析。')
      return
    } else if (!files.length && !webSearch && !service.available) {
      setUploadNotice('AI 对话服务尚未配置。')
      return
    }
    if (!flushWritingBeforeSend()) return
    stickToBottom.current = true
    memoryAction.clear()
    const sendOptions = {
      ...(inlinePreviewVersionId ? { fromVersionId: inlinePreviewVersionId } : {}),
      webSearch: sendMode !== 'image' && webSearch,
      files,
      // Only an explicit image turn names a canvas; text turns and the
      // classifier's automatic edit path keep the server default.
      imageSize: sendMode === 'image' && imageSize ? imageSize : undefined,
      imageEditAssetId: sendMode === 'image' ? editReference?.assetId : undefined,
      // The reference's own mask wins; otherwise the single uploaded raster's
      // own painted mask applies to exactly that one file.
      imageEditMask: sendMode === 'image'
        ? (editReference ? editReference.imageEditMask
          : attachments.length === 1 ? attachments[0]!.imageEditMask
            : undefined)
        : undefined,
      // The quote is this turn's explicit context. A quote turn also leaves the
      // composer's mode alone, so entering from a selection never flips it.
      documentQuote: quote || undefined,
      replyQuote: stagedReplyQuote || undefined,
      documentIds: documentIds.length ? documentIds : undefined,
      keepComposerMode: stagedReplyQuote || quote || documentIds.length || sendWritingMode ? true : undefined,
      writingMode: sendWritingMode || undefined,
      // UI-only: clear the very selection this turn carried, never a newer one,
      // and only once the turn was actually accepted.
      onAccepted: () => {
        setDraft(current => current === draftValue ? '' : current)
        if (sendWritingMode) setWritingMode(false)
        if (quote && documentQuoteRef.current === quote) onClearDocumentQuote?.()
        if (stagedReplyQuote && replyQuoteRef.current?.messageId === stagedReplyQuote.messageId
          && replyQuoteRef.current.text === stagedReplyQuote.text) setReplyQuote(null)
      },
    }
    const accepted = await assistant.send(content, sendMode, sendOptions)
    if (!accepted) return
    setInlinePreviewVersionId(null)
    setHistoryVersionBarOpen(false)
    attachmentsRef.current = []
    setAttachments([])
    setEditReference(null)
    setUploadNotice('')
  }

  const stepMessageVersion = (messageIndex: number, nextIndex: number) => {
    const versions = messageVersions.get(messageIndex)
    if (!versions || assistant.busy || assistant.chatLoading || temporarySaving) return
    const item = versions.items[nextIndex]
    if (!item) return
    if (!guardWritingTransition('稿件暂未保存，无法切换回答版本。')) return
    pendingVersionRow.current = item.messageIndex
    setHistoryVersionBarOpen(false)
    setInlinePreviewVersionId(item.versionId)
    assistant.viewVersion(item.versionId)
  }

  const resetComposerForSwitch = () => {
    setWritingMode(false)
    memoryAction.clear()
    abortUploads()
    attachmentsRef.current = []
    setAttachments([])
    setEditReference(null)
    setMaskTarget(null)
    setCsvTarget(null)
    setWebSearch(false)
    setImageSize(null)
    setUploadNotice('')
    setEditingId(null)
    clearStagedDocuments()
    setHistoryOpen(false)
    setNotice('')
    window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
  }

  const startNewChat = async () => {
    if (temporarySaving || temporary) return
    if (!guardWritingTransition('稿件暂未保存，无法开始新对话。')) return
    // The controller's newChat keeps the current project scope; the dialog must
    // not clear the scope itself, or a project conversation would fall out of it.
    const started = await assistant.newChat()
    if (!started) return
    resetComposerForSwitch()
  }

  /**
   * Enter one project scope, or the unassigned conversations when `id` is null.
   *
   * The controller performs the switch (a fresh draft in that scope); the
   * composer is only reset once that actually succeeded, so a refusal caused by
   * a busy turn or an unsaved conflict leaves the current draft untouched.
   */
  const blockPinnedNavigation = (targetAlreadyActive: boolean): boolean => {
    if (targetAlreadyActive) return false
    const reason = assistant.busy
      ? '回答生成中，请完成或停止后再打开其他对话。'
      : assistant.chatLoading
        ? '对话正在载入，请稍后再切换。'
        : temporary || temporarySaving
          ? '临时对话需要先保存或退出后才能切换。'
          : saveBlocked
            ? '当前对话还有未保存的更改，请先处理保存提示。'
            : composerHasNavigationBlockingWork
              ? '当前输入框还有未提交的内容，请先发送或清除后再切换对话。'
              : undefined
    if (!reason) return false
    setProjectRailError(reason)
    setNotice(reason)
    return true
  }

  const focusMovedRow = (kind: 'chat' | 'project', id: string, target: string) => {
    window.requestAnimationFrame(() => {
      const attr = kind === 'chat' ? 'data-ai-chat-id' : 'data-ai-project-id'
      const rows = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('[' + attr + ']') ?? [])
      rows.find((row) => row.getAttribute(attr) === id)?.querySelector<HTMLElement>(target)?.focus()
    })
  }

  const chooseProject = async (id: string | null, fromPinned = false) => {
    if (temporary) {
      setNotice('临时对话需要先保存或退出后才能切换项目。')
      return
    }
    if (id === assistant.projectId) {
      // Already in this scope: just close the mobile overlay, keeping the draft.
      setHistoryOpen(false)
      setProjectRailError('')
      window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
      return
    }
    if (!guardWritingTransition('稿件暂未保存，无法切换项目。')) return
    if (fromPinned && blockPinnedNavigation(false)) return
    if (switchingScope || assistant.busy || assistant.chatLoading || temporarySaving) return
    setProjectRailError('')
    setNotice('')
    setSwitchingScope(true)
    const switched = await assistant.selectProject(id)
    setSwitchingScope(false)
    if (!switched) {
      setProjectRailError('未能切换项目，请先处理当前对话的未保存内容。')
      return
    }
    resetComposerForSwitch()
    const name = id ? assistant.projects.find((project) => project.id === id)?.name : ''
    setNotice(id ? '已进入项目「' + (name || '项目') + '」。' : '已切换到普通对话。')
  }

  /** Persist a create/settings submission; the modal keeps itself open on false. */
  const saveProjectInput = async (input: AiProjectInput, id?: string): Promise<boolean> => {
    if (!id && !guardWritingTransition('稿件暂未保存，无法切换到新项目。')) return false
    const saved = await assistant.saveProject(input, id)
    if (!saved) return false
    // A created project becomes the active scope. The controller opens it with
    // its own fresh draft, so the composer is reset only once that switch is
    // accepted; a refusal (busy turn or an unsaved conflict) keeps the created
    // project and its success notice without touching the current draft.
    if (!id) {
      // A created project becomes the active scope. The controller opens it with
      // its own fresh draft, so the composer is reset only once that switch is
      // accepted; a refusal (busy turn or an unsaved conflict) keeps the created
      // project and its success notice without touching the current draft.
      const entered = await assistant.selectProject(saved.id)
      if (entered) resetComposerForSwitch()
    }
    setNotice(id ? '项目设置已保存。' : '已创建项目「' + saved.name + '」。')
    return true
  }

  /** Delete a project through its settings modal; the modal confirms explicitly. */
  const removeProject = async (id: string): Promise<boolean> => {
    const wasActive = assistant.projectId === id
    if (wasActive && !guardWritingTransition('稿件暂未保存，无法删除当前项目。')) return false
    const deleted = await assistant.deleteProject(id)
    if (!deleted) return false
    // The project's conversations went with it, so the composer must not keep a
    // draft aimed at a chat that no longer exists.
    if (wasActive) resetComposerForSwitch()
    setNotice('项目已删除。')
    return true
  }

  /**
   * Move one saved chat to a project, or out of every project.
   *
   * An active chat keeps its transcript and draft: a move changes the scope
   * metadata only, so the dialog never resets the composer here.
   */
  const moveChat = async (chatId: string, projectId: string | null): Promise<boolean> => {
    if (!chatId) return false
    if (findChatSummary(chatId)?.owned === false) {
      setNotice('共享对话不能移动到其他项目。')
      return false
    }
    if (temporary) {
      setNotice('临时对话没有可移动的历史记录。')
      return false
    }
    if (assistant.busy || assistant.chatLoading || saveBlocked || movingChatId) {
      setNotice('当前对话正在处理，暂时无法移动。')
      return false
    }
    setMovingChatId(chatId)
    const moved = await assistant.moveChatToProject(chatId, projectId)
    setMovingChatId(null)
    if (!moved) {
      setNotice('移动对话失败，请稍后重试。')
      return false
    }
    const name = projectId ? assistant.projects.find((project) => project.id === projectId)?.name : ''
    setNotice(projectId ? '已移动到项目「' + (name || '项目') + '」。' : '已移出项目。')
    return true
  }

  const openMoveDialog = (chat: AiChatSummary) => {
    if (temporary || !chatDragAllowed || chat.owned === false) return
    setChatMenuId(null)
    setProjectDialog({ kind: 'move', chatId: chat.id, chatTitle: chat.title })
  }

  const startChatDrag = (event: DragEvent<HTMLDivElement>, chat: AiChatSummary) => {
    if (!chatDragAllowed || chat.owned === false) {
      event.preventDefault()
      return
    }
    // Only our private type leaves this row; no text/plain fallback, so the
    // payload cannot be pasted into the composer by an accidental drop.
    event.dataTransfer.setData(PROJECT_DRAG_MIME, chat.id)
    event.dataTransfer.effectAllowed = 'move'
    setDraggingChatId(chat.id)
  }

  const allowProjectDrop = (event: DragEvent<HTMLButtonElement>, projectId: string | null) => {
    if (!chatDragAllowed || !draggedChat) return
    if (!Array.from(event.dataTransfer.types).includes(PROJECT_DRAG_MIME)) return
    if ((draggedChat.projectId ?? null) === projectId) {
      event.dataTransfer.dropEffect = 'none'
      return
    }
    event.preventDefault()
    event.dataTransfer.dropEffect = 'move'
    setDragOverScope(projectId ?? ALL_PROJECTS_KEY)
  }

  const leaveProjectDrop = (event: DragEvent<HTMLButtonElement>, scopeKey: string) => {
    if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
    setDragOverScope((current) => (current === scopeKey ? null : current))
  }

  const dropOnProject = (event: DragEvent<HTMLButtonElement>, projectId: string | null) => {
    event.preventDefault()
    setDragOverScope(null)
    setDraggingChatId(null)
    const chatId = event.dataTransfer.getData(PROJECT_DRAG_MIME)
    if (!chatId) return
    // Validate against the rows we actually rendered: a forged or stale id is
    // never handed to the controller.
    const chat = findChatSummary(chatId)
    if (!chat) {
      setNotice('只能移动当前列表中的对话。')
      return
    }
    if (chat.owned === false) {
      setNotice('共享对话不能移动到其他项目。')
      return
    }
    if (!chatDragAllowed) {
      setNotice('当前状态无法移动对话，请稍后重试。')
      return
    }
    if ((chat.projectId ?? null) === projectId) return
    void moveChat(chat.id, projectId)
  }

  /** Reuse one saved picture as the current composer's edit reference. */
  const editGalleryImage = (entry: AiImageGalleryItem) => {
    if (assistant.busy || temporary || composerDisabled || !service.imageEditAvailable) return
    setGalleryOpen(false)
    beginImageEdit({
      id: entry.messageId,
      role: 'assistant',
      content: '',
      kind: 'image',
      status: 'complete',
      image: entry.image,
      imagePrompt: entry.prompt,
    })
  }

  /** Switch the composer to a fresh image without picking a saved picture. */
  const startGalleryImage = () => {
    if (assistant.busy || temporary || composerDisabled || !service.imageAvailable) return
    // A fresh image starts from nothing: an active edit reference would be
    // silently reused as the source, and staged attachments would be dropped.
    // Either one needs an explicit action from the composer first.
    if (editReference || attachments.length > 0) return
    setGalleryOpen(false)
    assistant.setMode('image')
    window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
  }

  /** Jump to the saved chat and reply that produced a picked picture. */
  const openGalleryChat = async (entry: AiImageGalleryItem): Promise<boolean> => {
    if (assistant.busy || temporary || assistant.chatLoading || saveBlocked) return false
    if (!guardWritingTransition('稿件暂未保存，无法切换对话。')) return false
    const previousChatId = assistant.activeChatId
    const opened = await assistant.selectChat(entry.chatId)
    if (!opened) return false
    if (previousChatId !== entry.chatId) clearStagedDocuments()
    setGalleryOpen(false)
    setHistoryOpen(false)
    // The jump below is for the live transcript, never a browsed snapshot.
    assistant.viewVersion(null)
    setPendingReplyJump({ chatId: entry.chatId, messageId: entry.messageId })
    return true
  }

  const startTemporaryChat = async () => {
    if (temporaryLocked || saveBlocked) return
    if (!guardWritingTransition('稿件暂未保存，无法开始临时对话。')) return
    const started = await assistant.startTemporaryChat()
    if (!started) return
    resetComposerForSwitch()
  }

  const exitTemporaryChat = () => {
    if (temporarySaving) return
    if (!guardWritingTransition('稿件暂未保存，无法退出临时对话。')) return
    if (!assistant.discardTemporaryChat()) return
    resetComposerForSwitch()
  }

  const saveTemporaryChat = async () => {
    if (temporarySaving || assistant.busy || !temporaryHasUserTurn) return
    if (!guardWritingTransition('稿件暂未保存，无法保存临时对话。')) return
    const saved = await assistant.saveTemporaryChat()
    if (saved) setNotice('已保存为普通对话。')
  }

  const chooseChat = async (id: string, fromPinned = false) => {
    if (temporarySaving) return
    if (temporary && id !== assistant.activeChatId) {
      setNotice('临时对话需要先保存或退出后才能切换。')
      setHistoryOpen(false)
      return
    }
    if (id === assistant.activeChatId) {
      setHistoryOpen(false)
      return
    }
    if (!guardWritingTransition('稿件暂未保存，无法切换对话。')) return
    if (fromPinned && blockPinnedNavigation(false)) return
    const previousChatId = assistant.activeChatId
    setHistoryOpen(false)
    setNotice('')
    const selected = await assistant.selectChat(id)
    if (compactHeader) window.requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLButtonElement>('.ai-compact-history-toggle')?.focus({ preventScroll: true }))
    if (selected && previousChatId !== id) clearStagedDocuments()
    if (selected && fromPinned) assistant.setHistoryArchived(false)
  }

  const openChatSearch = () => {
    // Search owns a dialog; do not stack it over a nested assistant surface.
    if (dialogRef.current?.querySelector('dialog[open]:not(.ai-writing-dialog.is-side-panel)')) return
    setHeaderMenuOpen(false)
    setHistoryOpen(false)
    setChatSearchOpen(true)
  }

  const selectSearchHit = async (hit: AiChatSearchHit): Promise<boolean> => {
    if (assistant.busy || assistant.chatLoading || temporary || temporarySaving) return false
    if (saveBlocked) {
      setNotice('当前对话还有未保存的更改，请先处理保存提示。')
      return false
    }
    if (composerHasNavigationBlockingWork) {
      setNotice('请先发送或清除当前未提交的内容，再打开搜索结果。')
      return false
    }
    if (!guardWritingTransition('稿件暂未保存，无法切换对话。')) return false
    const previousChatId = assistant.activeChatId
    const selected = await assistant.selectChat(hit.id)
    if (!selected) return false
    if (previousChatId !== hit.id) resetComposerForSwitch()
    assistant.setHistoryArchived(hit.archived)
    assistant.viewVersion(null)
    setChatSearchOpen(false)
    setHistoryOpen(false)
    if (hit.match) setPendingReplyJump({ chatId: hit.id, messageId: hit.match.messageId })
    return true
  }

  const handleDownload = async (message: AiMessage) => {
    if (!message.image) return
    try {
      const result = await assistant.downloadImage(message.image, message.imagePrompt || 'AI 插图')
      setNotice(result === 'opened' ? '浏览器无法直接下载，已在新标签页打开图片。' : '图片已开始下载。')
    } catch (error) {
      setNotice((error as Error).message || '图片下载失败，请稍后重试。')
    }
  }

  const handleCopy = async (message: AiMessage) => {
    const text = message.kind === 'image' ? (message.imagePrompt || message.content) : message.content
    const copied = await copyText(text)
    setNotice(copied ? '已复制。' : '复制失败，请手动选择文字。')
  }

  const getReadAloudText = (message: AiMessage) => {
    const cached = readAloudTextCache.current.get(message.id)
    if (cached?.content === message.content) return cached.text
    const text = assistantSpeechText(message.content).trim()
    readAloudTextCache.current.set(message.id, { content: message.content, text })
    if (readAloudTextCache.current.size > 240) {
      const oldest = readAloudTextCache.current.keys().next().value
      if (oldest !== undefined) readAloudTextCache.current.delete(oldest)
    }
    return text
  }
  const startReadAloud = (message: AiMessage) => {
    const text = getReadAloudText(message)
    if (!text) {
      setNotice('这条回复没有可朗读的文字。')
      return
    }
    setReadAloudErrorId(message.id)
    readAloudSnapshotRef.current = { id: message.id, content: message.content, scope: readAloudScope }
    readAloud.play(message.id, text)
  }

  /**
   * Snapshot one settled reply into the active project's materials.
   *
   * Only the persisted ids leave the browser: the server re-reads the reply it
   * already owns, so the snapshot is scoped to that exact saved turn and no
   * reply text is ever logged or echoed back in an error.
   */
  const addReplyToProjectSources = async (message: AiMessage) => {
    const scope = projectSourceScope
    if (!scope || !isProjectSourceReply(message) || addingSourceRef.current) return
    const key = scope.chatId + ':' + message.id
    addingSourceRef.current = key
    setAddingSourceKey(key)
    try {
      await api.createAiProjectSource(token, scope.projectId, {
        kind: 'reply',
        chatId: scope.chatId,
        messageId: message.id,
      })
      setNotice('已添加到项目资料「' + scope.projectName + '」。')
    } catch {
      setNotice('未能添加到项目资料，请稍后重试。')
    } finally {
      addingSourceRef.current = null
      setAddingSourceKey(null)
    }
  }

  /**
   * Write one settled reply's markdown into the current document.
   *
   * The dialog never writes the document itself: the parent owns the editor and
   * the target document, so this only forwards the text and reports the outcome
   * in the composer notice the rest of the surface already uses.
   */
  const insertContentIntoDocument = async (
    key: string,
    content: AiAssistantDocumentContent,
  ): Promise<void> => {
    if (!onInsertContent || insertingReplyRef.current) return
    if (assistant.busy || assistant.chatLoading || assistant.viewingVersion || !assistant.activeChatOwned) return
    // The ref refuses a second confirmation before the pending state paints.
    insertingReplyRef.current = key
    setInsertingReplyId(key)
    try {
      await onInsertContent(content)
      setNotice(documentTitle ? '已插入到文档「' + documentTitle + '」。' : '已插入到文档。')
    } catch (error) {
      setNotice((error as Error)?.message || '插入文档失败，请稍后重试。')
    } finally {
      insertingReplyRef.current = null
      setInsertingReplyId(null)
    }
  }

  const insertReplyIntoDocument = async (message: AiMessage, includeSources = false): Promise<void> => {
    if (!isWritingSource(message)) return
    await insertContentIntoDocument(message.id, replyDocumentContent(message, includeSources))
  }

  const insertVisualIntoDocument = async (message: AiMessage, visual: AiVisual, includeSources: boolean): Promise<void> => {
    if (!isWritingSource(message)) return
    await insertContentIntoDocument('visual:' + message.id, selectedVisualContent(message, visual, includeSources))
  }

  /**
   * Write one settled generated picture into the current document.
   *
   * The same in-flight ref as the text row guards both entries, so a reply and
   * its image can never be confirmed twice or race each other. The parent owns
   * the editor and resolves the image source; only the outcome is reported here.
   */
  const insertImageIntoDocument = async (message: AiMessage): Promise<void> => {
    if (!onInsertImage || insertingReplyRef.current) return
    if (!isInsertableImage(message)) return
    if (assistant.busy || assistant.chatLoading || assistant.viewingVersion) return
    const key = 'image:' + message.id
    insertingReplyRef.current = key
    setInsertingReplyId(key)
    try {
      await onInsertImage(message.image, message.imagePrompt || '')
      setNotice(documentTitle ? '已插入到文档「' + documentTitle + '」。' : '已插入到文档。')
    } catch (error) {
      setNotice((error as Error)?.message || '插入文档失败，请稍后重试。')
    } finally {
      insertingReplyRef.current = null
      setInsertingReplyId(null)
    }
  }

  /** Document creation shares the lock used by all assistant insertion actions. */
  const saveContentAsDocument = async (key: string, input: AiDocumentSave): Promise<void> => {
    if (insertingReplyRef.current || temporarySaving) return
    if (assistant.busy || assistant.chatLoading || assistant.viewingVersion || !assistant.activeChatOwned) return
    insertingReplyRef.current = key
    setInsertingReplyId(key)
    setNotice('正在另存为文档…')
    try {
      await onSaveAssistantDocument(input)
      setNotice('已另存为新文档。')
    } catch (error) {
      setNotice((error as Error)?.message || '另存为文档失败，请稍后重试。')
    } finally {
      insertingReplyRef.current = null
      setInsertingReplyId(null)
    }
  }

  const saveReplyAsDocument = async (message: AiMessage, includeSources = false): Promise<void> => {
    const key = 'save:' + message.id
    if (isInsertableImage(message)) {
      await saveContentAsDocument(key, { image: message.image, prompt: message.imagePrompt || '' })
    } else if (isWritingSource(message)) {
      await saveContentAsDocument(key, { title: draftTitle(message.content), content: replyDocumentContent(message, includeSources) })
    }
  }

  const saveVisualAsDocument = async (message: AiMessage, visual: AiVisual, includeSources: boolean): Promise<void> => {
    if (!isWritingSource(message)) return
    await saveContentAsDocument('save-visual:' + message.id, {
      title: visual.title.trim() || '图解',
      content: selectedVisualContent(message, visual, includeSources),
    })
  }

  /**
   * Forward one own saved gallery picture to the same insertion guard.
   *
   * The gallery stays open and owns its own pending/feedback row, so failures
   * are rethrown instead of being swallowed into the composer notice behind it.
   */
  const insertGalleryImageIntoDocument = async (entry: AiImageGalleryItem): Promise<void> => {
    if (!onInsertImage) throw new Error('当前文档不可插入图片。')
    if (insertingReplyRef.current) throw new Error('正在插入，请稍候。')
    if (assistant.busy || assistant.chatLoading || assistant.viewingVersion) {
      throw new Error('当前对话正在处理，请稍后重试。')
    }
    const key = 'gallery:' + entry.image.assetId
    insertingReplyRef.current = key
    setInsertingReplyId(key)
    try {
      await onInsertImage(entry.image, entry.prompt)
    } finally {
      insertingReplyRef.current = null
      setInsertingReplyId(null)
    }
  }

  /**
   * Write the open draft's structured editor content into the document.
   *
   * The writing dialog owns the button, so a refusal is thrown instead of being
   * folded into the composer notice: the dialog keeps itself open and shows the
   * reason, closing only after this resolves. The content is already DocJson, so
   * it travels straight to the parent — never reserialized to Markdown.
   */
  const insertDraftIntoDocument = async (content: DocJson): Promise<void> => {
    if (!onInsertContent) throw new Error('当前无法插入到文档。')
    if (!writingSource) throw new Error('稿件已关闭，请重新打开。')
    if (insertingReplyRef.current) throw new Error('正在插入，请稍候。')
    if (assistant.busy || assistant.chatLoading || assistant.viewingVersion) {
      throw new Error('当前对话正在处理，请稍后重试。')
    }
    const key = 'draft:' + writingSource.messageId
    insertingReplyRef.current = key
    setInsertingReplyId(key)
    try {
      await onInsertContent(content)
      setNotice(documentTitle ? '已将稿件插入文档「' + documentTitle + '」。' : '已将稿件插入文档。')
    } finally {
      insertingReplyRef.current = null
      setInsertingReplyId(null)
    }
  }

  const startEdit = (message: AiMessage) => {
    if (temporarySaving || !assistant.activeChatOwned) return
    setEditingId(message.id)
    setEditDraft(message.content)
    setDeleteConfirmId(null)
  }

  const submitEdit = async (event?: FormEvent) => {
    event?.preventDefault()
    if (!editingId || temporarySaving || !assistant.activeChatOwned) return
    if (!guardWritingTransition('稿件暂未保存，无法修改消息。')) return
    stickToBottom.current = true
    const accepted = await assistant.editAndReanswer(editingId, editDraft)
    if (accepted) {
      setEditingId(null)
      setEditDraft('')
    }
  }

  const startRename = (chat: AiChatSummary) => {
    if (chat.owned === false) return
    setRenamingId(chat.id)
    setRenameDraft(chat.title)
    setDeleteConfirmId(null)
  }

  const submitRename = async (event: FormEvent, id: string) => {
    event.preventDefault()
    const renamed = await assistant.renameChat(id, renameDraft)
    if (renamed) setRenamingId(null)
  }

  const regenerateFrom = (message: AiMessage) => {
    if (temporarySaving || !assistant.activeChatOwned) return
    if (!guardWritingTransition('稿件暂未保存，无法重新生成回答。')) return
    stickToBottom.current = true
    setUploadNotice('')
    if (assistant.canRetry && assistant.messages[assistant.messages.length - 1]?.id === message.id
      && (message.status === 'error' || message.status === 'stopped')) {
      void assistant.retry()
      return
    }
    void assistant.regenerate(message.id).catch((error) => {
      setUploadNotice(error instanceof Error ? error.message : '暂时无法重新生成，请稍后重试。')
    })
  }

  const branchFrom = async (message: AiMessage) => {
    if (temporary || temporarySaving) return
    if (!guardWritingTransition('稿件暂未保存，无法从此处分支。')) return
    const branched = await assistant.branchChat(message.id)
    if (branched) {
      setEditingId(null)
      setNotice('已在新对话中继续这段分支。')
    }
  }

  const modifierKey = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl'

  const renderChatRow = (chat: AiChatSummary, pinnedShortcut = false) => {
    const active = chat.id === assistant.activeChatId
    const menuOpen = chatMenuId === chat.id
    const renaming = renamingId === chat.id
    const confirmingDelete = deleteConfirmId === chat.id
    const pinned = pinnedShortcut || (Boolean(chat.pinnedAt) && !assistant.historyArchived && !chat.archived)
    const owned = chat.owned !== false
    const rowTitle = (chat.title || '新对话') + ' · ' + relativeTime(chat.updatedAt)
    return <div key={chat.id} data-ai-chat-id={chat.id} role="listitem"
      className={'ai-chat-row' + (active ? ' is-active' : '') + (draggingChatId === chat.id ? ' is-dragging' : '')}
      draggable={owned && chatDragAllowed && !renaming && !confirmingDelete}
      onDragStart={(event) => startChatDrag(event, chat)}
      onDragEnd={() => { setDraggingChatId(null); setDragOverScope(null) }}>
      {renaming ? <form className="ai-chat-rename" onSubmit={(event) => void submitRename(event, chat.id)}>
        <input value={renameDraft} onChange={(event) => setRenameDraft(event.target.value)} aria-label="对话标题" autoFocus maxLength={80} />
        <button type="submit" aria-label="保存标题"><Check size={14} /></button>
        <button type="button" aria-label="取消重命名" onClick={() => setRenamingId(null)}><X size={14} /></button>
      </form> : <div className="ai-chat-main">
        <button type="button" className="ai-chat-select" aria-current={active ? 'true' : undefined}
          disabled={!pinnedShortcut && (assistant.busy || assistant.chatLoading || saveBlocked || temporarySaving || (temporary && !active))}
          title={temporary && !active ? '临时对话需要先保存或退出后才能切换' : saveBlocked ? '请先处理未保存的内容' : rowTitle}
          onClick={() => void chooseChat(chat.id, pinnedShortcut)}>
          <span className="ai-chat-title-line">
            {pinned && <span className="ai-chat-pin" role="img" aria-label="已置顶" title="已置顶"><ArtIcon name="pin-tack" fallback={<Pin size={11} aria-hidden="true" />} /></span>}
            <span className="ai-chat-title">{chat.title || '新对话'}</span>
          </span>
          {chat.owned === false && <span className="ai-chat-time">{chat.ownerName || '共享对话'}</span>}
        </button>
        {assistant.hasComposerDraft(chat.id) && <span className="ai-chat-draft-status" role="status" aria-label="此对话有未发送草稿">草稿</span>}
        {owned && <div className={'ai-chat-actions' + (menuOpen ? ' is-open' : '')}
          onKeyDown={(event) => {
            const key = event.key
            if (key !== 'ArrowDown' && key !== 'ArrowUp' && key !== 'Home' && key !== 'End') return
            const menu = (event.target as HTMLElement).closest?.('[role="menu"]')
            if (!menu) return
            const items = Array.from(menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'))
            if (!items.length) return
            const index = items.indexOf(document.activeElement as HTMLButtonElement)
            const next = key === 'Home' ? 0 : key === 'End' ? items.length - 1
              : key === 'ArrowDown' ? (index < 0 ? 0 : (index + 1) % items.length)
              : index < 0 ? items.length - 1 : (index - 1 + items.length) % items.length
            event.preventDefault()
            items[next]?.focus({ preventScroll: true })
          }}>
          <button type="button" className="ai-chat-more" aria-label={'更多操作「' + chat.title + '」'} title="更多操作"
            aria-haspopup="menu" aria-expanded={menuOpen} onClick={(event) => {
              if (!menuOpen) event.currentTarget.focus({ preventScroll: true })
              setChatMenuId(menuOpen ? null : chat.id)
            }}><MoreHorizontal size={15} aria-hidden="true" /></button>
          <Popover open={menuOpen} onClose={() => setChatMenuId(null)} label={'对话操作「' + chat.title + '」'} align="right"
            className="ai-chat-menu" portalContainer={dialogRef.current}>
            {(!assistant.historyArchived || pinnedShortcut) && <button type="button" role="menuitem" className="menu-item"
              disabled={assistant.pinningChatId !== null} onClick={async () => {
                setChatMenuId(null)
                const changed = await assistant.pinChat(chat.id, !pinned)
                if (changed) focusMovedRow('chat', chat.id, '.ai-chat-more')
              }}><ArtIcon name="pin-tack" fallback={<Pin size={14} aria-hidden="true" />} /><span>{pinned ? '取消置顶' : '置顶'}</span></button>}
            <button type="button" role="menuitem" className="menu-item" aria-label={'重命名对话「' + chat.title + '」'} disabled={assistant.busy}
              onClick={() => { setChatMenuId(null); startRename(chat) }}><Pencil size={14} aria-hidden="true" /><span>重命名</span></button>
            <button type="button" role="menuitem" className="menu-item"
              aria-label={(chat.archived ? '取消归档「' : '归档「') + chat.title + '」'} disabled={assistant.busy}
              onClick={() => { setChatMenuId(null); void assistant.archiveChat(chat.id, !chat.archived) }}>
              <ArtIcon name="archive-box" fallback={chat.archived ? <ArchiveRestore size={14} aria-hidden="true" /> : <Archive size={14} aria-hidden="true" />} />
              <span>{chat.archived ? '取消归档' : '归档'}</span>
            </button>
            {(chat.projectId || assistant.projects.length > 0) && <button type="button" role="menuitem" className="menu-item"
              disabled={!chatDragAllowed || movingChatId !== null} onClick={() => openMoveDialog(chat)}><ArtIcon name="move" fallback={<MoveRight size={14} aria-hidden="true" />} /><span>移动到项目</span></button>}
            {chat.projectId && <button type="button" role="menuitem" className="menu-item" disabled={!chatDragAllowed || movingChatId !== null}
              onClick={() => { setChatMenuId(null); void moveChat(chat.id, null) }}><FolderMinus size={14} aria-hidden="true" /><span>移出项目</span></button>}
            <hr className="menu-divider" />
            <button type="button" role="menuitem" className="menu-item menu-item-danger" aria-label={'删除对话「' + chat.title + '」'} disabled={assistant.busy}
              onClick={() => { setChatMenuId(null); setDeleteConfirmId(chat.id) }}><ArtIcon name="trash" fallback={<Trash2 size={14} aria-hidden="true" />} /><span>删除</span></button>
          </Popover>
        </div>}
      </div>}
      {owned && confirmingDelete && <div className="ai-chat-confirm" role="alert">
        <span>删除「{chat.title || '新对话'}」后无法恢复，确定？</span>
        <div><button type="button" className="is-danger" onClick={() => {
          if (!guardWritingTransition('稿件暂未保存，无法删除对话。')) return
          setDeleteConfirmId(null)
          void assistant.deleteChat(chat.id)
        }}>删除</button>
          <button type="button" onClick={() => setDeleteConfirmId(null)}>取消</button></div>
      </div>}
    </div>
  }

  const renderProjectRow = (project: AiProject, pinnedShortcut = false) => {
    const current = project.id === assistant.projectId
    const menuOpen = projectMenuId === project.id
    const canManage = project.role !== 'chat'
    return <div className="ai-project-row-wrap" data-ai-project-id={project.id} key={project.id}
      role={pinnedShortcut ? 'listitem' : undefined}>
      <button type="button" className={'ai-project-row' + (current ? ' ai-project-current' : '')
        + (dragOverScope === project.id ? ' is-drop-target' : '')}
        aria-current={current ? 'true' : undefined} title={project.name}
        disabled={!pinnedShortcut && (assistant.busy || assistant.chatLoading || temporarySaving)}
        onClick={() => void chooseProject(project.id, pinnedShortcut)}
        onDragOver={(event) => allowProjectDrop(event, project.id)}
        onDragLeave={(event) => leaveProjectDrop(event, project.id)}
        onDrop={(event) => dropOnProject(event, project.id)}>
        {project.isShared ? <ArtIcon name="project-shared" fallback={<Folder size={13} aria-hidden="true" />} /> : <ArtIcon name="folder" fallback={<Folder size={13} aria-hidden="true" />} />}
        <span>{project.name}</span>
      </button>
      <div className={'ai-project-actions' + (menuOpen ? ' is-open' : '')}>
        <button type="button" className="ai-project-more" aria-label={'更多操作「' + project.name + '」'} title="更多操作"
          aria-haspopup="menu" aria-expanded={menuOpen} onClick={() => setProjectMenuId(menuOpen ? null : project.id)}>
          <MoreHorizontal size={15} aria-hidden="true" />
        </button>
        <Popover open={menuOpen} onClose={() => setProjectMenuId(null)} label={'项目操作「' + project.name + '」'} align="right"
          className="ai-chat-menu" portalContainer={dialogRef.current}>
          <button type="button" role="menuitem" className="menu-item" disabled={pinningProjectId !== null}
            onClick={async () => {
              setProjectMenuId(null)
              setPinningProjectId(project.id)
              const pinned = await assistant.pinProject(project.id, !pinnedShortcut)
              setPinningProjectId(null)
              if (!pinned) setProjectRailError((pinnedShortcut ? '取消置顶' : '置顶') + '项目失败，请稍后重试。')
              else focusMovedRow('project', project.id, '.ai-project-more')
            }}><ArtIcon name="pin-tack" fallback={<Pin size={14} aria-hidden="true" />} /><span>{pinnedShortcut ? '取消置顶' : '置顶项目'}</span></button>
          <button type="button" role="menuitem" className="menu-item"
            disabled={switchingScope || movingChatId !== null}
            onClick={() => {
              setProjectMenuId(null)
              setSourcesProject({ id: project.id, name: project.name })
            }}><ArtIcon name="folder" fallback={<FolderOpen size={14} aria-hidden="true" />} /><span>项目资料</span></button>
          <button type="button" role="menuitem" className="menu-item"
            disabled={switchingScope || movingChatId !== null}
            onClick={() => {
              setProjectMenuId(null)
              setMemoryProject({ id: project.id, name: project.name })
            }}><Sparkles size={14} aria-hidden="true" /><span>项目记忆</span></button>
          <button type="button" role="menuitem" className="menu-item"
            disabled={switchingScope || movingChatId !== null}
            onClick={() => {
              setProjectMenuId(null)
              setProjectDialog({ kind: 'share', project })
            }}><ArtIcon name="project-shared" fallback={<Users size={14} aria-hidden="true" />} /><span>共享项目</span></button>
          {canManage && <button type="button" role="menuitem" className="menu-item"
            disabled={switchingScope || movingChatId !== null}
            onClick={() => {
              setProjectMenuId(null)
              setProjectDialog({ kind: 'settings', project })
            }}><ArtIcon name="settings-sliders" fallback={<Settings2 size={14} aria-hidden="true" />} /><span>项目设置</span></button>}
        </Popover>
      </div>
    </div>
  }

  const pinnedChatIds = new Set(assistant.pinnedChats.map((chat) => chat.id))
  const historyChats = assistant.chats.filter((chat) =>
    assistant.historyArchived || chat.archived || !pinnedChatIds.has(chat.id))
  const historyGroups = useMemo(() => groupChatsByRecency(historyChats), [historyChats])
  const pinnedProjects = assistant.projects.filter((project) => Boolean(project.pinnedAt))
  const pinnedTotal = pinnedProjects.length + assistant.pinnedChats.length

  const historyContent = <div className="ai-rail-history" id="ai-history-panel" role="region" aria-label="对话记录">
    {pinnedTotal > 0 && <section className="ai-pinned-section" aria-label="置顶">
      <button type="button" className="ai-section-collapse" aria-expanded={pinnedSectionOpen} onClick={() => setPinnedSectionOpen((open) => !open)}>
        {pinnedSectionOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
        <ArtIcon name="pin-tack" fallback={<Pin size={12} aria-hidden="true" />} />
        <span>置顶</span>
        <small>{pinnedTotal}</small>
      </button>
      {pinnedSectionOpen && <div className="ai-pinned-list" role="list">
        {pinnedProjects.map((project) => renderProjectRow(project, true))}
        {assistant.pinnedChats.map((chat) => renderChatRow(chat, true))}
      </div>}
    </section>}
    <div className="ai-project-rail" aria-label="项目">
      <div className="ai-project-rail-head">
        <button
          type="button"
          className="ai-section-collapse"
          aria-expanded={projectsSectionOpen}
          onClick={() => setProjectsSectionOpen((open) => !open)}
        >
          {projectsSectionOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          <span>项目</span>
          {assistant.projects.length > 0 && <small>{assistant.projects.length}</small>}
        </button>
        <button
          type="button"
          className="ai-new-btn"
          aria-label="新建项目"
          title="新建项目"
          onClick={() => setProjectDialog({ kind: 'create' })}
          disabled={switchingScope || projectDialog !== null}
        >
          <ArtIcon name="folder" fallback={<FolderPlus size={13} aria-hidden="true" />} /><span>新建</span>
        </button>
      </div>
      {assistant.projectsError && <div className="ai-history-error" role="alert">
        <span>{assistant.projectsError}</span>
        <button type="button" onClick={() => void assistant.refreshProjects()}>重试</button>
      </div>}
      {projectRailError && <div className="ai-history-error" role="alert">
        <span>{projectRailError}</span>
        <button type="button" onClick={() => setProjectRailError('')}>关闭</button>
      </div>}
      {(projectsSectionOpen || assistant.projectId !== null) && <>
        <div
          className="ai-project-list"
          role="group"
          aria-label="项目列表"
          aria-busy={assistant.projectsLoading || switchingScope || movingChatId !== null}
        >
          <button
            type="button"
            className={'ai-project-row' + (assistant.projectId === null ? ' ai-project-current' : '')
              + (dragOverScope === ALL_PROJECTS_KEY ? ' is-drop-target' : '')}
            aria-current={assistant.projectId === null ? 'true' : undefined}
            disabled={assistant.busy || assistant.chatLoading || temporarySaving}
            title={temporary ? '临时对话需要先保存或退出后才能切换项目' : '未分项目的对话'}
            onClick={() => void chooseProject(null)}
            onDragOver={(event) => allowProjectDrop(event, null)}
            onDragLeave={(event) => leaveProjectDrop(event, ALL_PROJECTS_KEY)}
            onDrop={(event) => dropOnProject(event, null)}
          >
            <ArtIcon name="folder" fallback={<Folder size={13} aria-hidden="true" />} />
            <span>普通对话</span>
          </button>
          {assistant.projects.filter((project) => !project.pinnedAt).map((project) => renderProjectRow(project))}
        </div>
        {assistant.projectsLoading && assistant.projects.length === 0
          ? <p className="ai-project-empty">正在载入项目…</p>
          : !assistant.projectsError && assistant.projects.length === 0
            && <p className="ai-project-empty">新建项目后，项目内的对话会集中在这里。</p>}
        {activeProject && <div className="ai-project-bar">
          {canManageProject && <button
            type="button"
            className="ai-new-btn ai-project-settings"
            aria-label="项目设置"
            title="项目设置"
            disabled={switchingScope || movingChatId !== null}
            onClick={() => setProjectDialog({ kind: 'settings', project: activeProject })}
          >
            <ArtIcon name="settings-sliders" fallback={<Settings2 size={13} aria-hidden="true" />} /><span>设置</span>
          </button>}
          {/* Members stay reachable for every role: a chat-only member must be
              able to open the list and leave the shared project. */}
          <button
            type="button"
            className="ai-new-btn"
            aria-label="共享项目"
            title="共享项目"
            aria-haspopup="dialog"
            disabled={switchingScope || movingChatId !== null}
            onClick={() => setProjectDialog({ kind: 'share', project: activeProject })}
          >
            <ArtIcon name="project-shared" fallback={<Users size={13} aria-hidden="true" />} /><span>共享</span>
          </button>
          <button
            type="button"
            className="ai-new-btn"
            aria-label="项目资料"
            title="项目资料"
            aria-haspopup="dialog"
            disabled={switchingScope || movingChatId !== null}
            onClick={() => setSourcesProject({ id: activeProject.id, name: activeProject.name })}
          >
            <ArtIcon name="folder" fallback={<FolderOpen size={13} aria-hidden="true" />} /><span>资料</span>
          </button>
        </div>}
      </>}
    </div>
    <div className="ai-history-head">
      <div><ArtIcon name="history" fallback={<History size={14} aria-hidden="true" />} /><b>对话记录</b></div>
      <div className="ai-history-tabs" role="group" aria-label="对话分类">
        <button type="button" aria-pressed={!assistant.historyArchived} onClick={() => assistant.setHistoryArchived(false)}>进行中</button>
        <button ref={archivedHistoryTabRef} type="button" aria-pressed={assistant.historyArchived} onClick={() => assistant.setHistoryArchived(true)}>已归档</button>
      </div>
      <button type="button" className="ai-history-close" aria-label="收起对话记录" onClick={() => {
        setHistoryOpen(false)
        window.requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLButtonElement>('.ai-compact-history-toggle')?.focus({ preventScroll: true }))
      }}>
        <X size={16} />
      </button>
    </div>
    {compactHeader && <button type="button" className="ai-compact-history-search" aria-label="搜索对话" onClick={() => {
      setHistoryOpen(false)
      openChatSearch()
    }}><ArtIcon name="search" fallback={<Search size={15} aria-hidden="true" />} /><span>搜索对话</span><kbd>{modifierKey} K</kbd></button>}
    <div className="ai-history-list" role="list" aria-busy={assistant.chatsLoading}>
      {assistant.chatsLoading && assistant.chats.length === 0 && <p className="ai-history-note">正在载入…</p>}
      {!assistant.chatsLoading && historyChats.length === 0 && <p className="ai-history-note">
        {assistant.historyArchived ? '还没有已归档的对话。' : assistant.chats.length > 0 ? '没有其他对话。' : '还没有对话记录。'}
      </p>}
      {historyGroups.map((group) => <div key={group.label} className="ai-history-group" role="group" aria-label={group.label}>
        <div className="ai-history-group-label">{group.label}</div>
        {group.chats.map((chat) => renderChatRow(chat))}
      </div>)}
    </div>
    {assistant.chatsError && <div className="ai-history-error" role="alert">
      <span>{assistant.chatsError}</span>
      <button type="button" onClick={() => void assistant.refreshChats()}>重试</button>
    </div>}
  </div>

  const searchSelectionBlockedReason = assistant.busy
    ? '回答生成中，请完成或停止后再打开其他对话。'
    : assistant.chatLoading
      ? '对话正在载入，请稍后再切换。'
      : temporary || temporarySaving
        ? '临时对话需要先保存或退出后才能切换。'
        : saveBlocked
          ? '当前对话还有未保存的更改，请先处理保存提示。'
          : composerHasNavigationBlockingWork
            ? '当前输入框还有未提交的内容，请先发送或清除后再切换对话。'
            : undefined

  const moveDialogChat = projectDialog?.kind === 'move' ? findChatSummary(projectDialog.chatId) : null
  const modelPicker = assistant.mode !== 'image' && service.chatModels.length > 1 ? <Select
    className="ai-model-picker ai-composer-picker"
    label="模型"
    value={assistant.chatModel ?? ''}
    disabled={assistant.busy}
    onValueChange={assistant.setChatModel}
    options={service.chatModels.map(model => ({ value: model, label: model }))}
  /> : assistant.mode === 'image' ? <Select
    className={'ai-size-picker ' + (compactHeader ? 'ai-composer-picker' : 'ai-header-model')}
    label="生成画幅"
    value={imageSize ?? ''}
    disabled={composerDisabled || assistant.busy}
    onValueChange={value => setImageSize(value as AiImageSize | '')}
    options={[
      { value: '', label: '自动画幅' },
      { value: '1024x1024', label: '方图 1:1' },
      { value: '1024x1536', label: '竖图 2:3' },
      { value: '1536x1024', label: '横图 3:2' },
    ]}
  /> : null

  useEffect(() => {
    const active = document.activeElement
    if (!(active instanceof HTMLElement) || !dialogRef.current?.contains(active)) return
    window.requestAnimationFrame(() => {
      if (!active.isConnected || active.offsetParent !== null) return
      const fallback = compactHeader
        ? dialogRef.current?.querySelector<HTMLElement>('.ai-compact-history-toggle')
        : headerMoreRef.current
      fallback?.focus({ preventScroll: true })
    })
  }, [compactHeader])

  return <>
  <dialog
    ref={dialogRef}
    className={'ai-dialog' + (isDocked ? ' is-docked' : '') + (isPage ? ' is-page' : '')}
    aria-labelledby={shortcutPanel ? shortcutLabelId : titleId}
    aria-describedby={shortcutPanel || !headerStatus ? undefined : descriptionId}
    // Only the modal presentation owns the page; a dock leaves the document live.
    aria-modal={isDocked ? undefined : true}
    onKeyDown={(event) => {
      const keyboardOrigin = event.target instanceof Element ? event.target : null
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k'
        && !event.nativeEvent.isComposing && keyboardOrigin?.closest('dialog') === dialogRef.current) {
        event.preventDefault()
        openChatSearch()
        return
      }
      // An open menu owns this Escape: close only the menu (Popover hands focus
      // back to its trigger) instead of letting the native dialog cancel fire.
      if (event.key !== 'Escape') return
      // A nested surface (writing, gallery, preview...) keeps its own Escape.
      const origin = event.target instanceof Element ? event.target : null
      if (origin && origin.closest('dialog') !== dialogRef.current) return
      if (messageMenuId) {
        event.preventDefault()
        event.stopPropagation()
        setMessageMenuId(null)
        return
      }
      if (chatMenuId) {
        event.preventDefault()
        event.stopPropagation()
        setChatMenuId(null)
        return
      }
      if (projectMenuId) {
        event.preventDefault()
        event.stopPropagation()
        setProjectMenuId(null)
        return
      }
      if (headerMenuOpen) {
        event.preventDefault()
        event.stopPropagation()
        setHeaderMenuOpen(false)
        return
      }
      // A docked dialog is non-modal, so no native cancel ever arrives: dismiss
      // from inside, after subordinate surfaces, and never from a global listener.
      if (!isDocked) return
      if (shortcutPanel) {
        event.preventDefault()
        dismissShortcutPanel()
        return
      }
      if (historyOpen) {
        event.preventDefault()
        setHistoryOpen(false)
        window.requestAnimationFrame(() => dialogRef.current?.querySelector<HTMLButtonElement>('.ai-compact-history-toggle')?.focus({ preventScroll: true }))
        return
      }
      if (assistant.viewingVersion) {
        if (!guardWritingTransition('稿件暂未保存，无法离开历史版本。')) return
        event.preventDefault()
        assistant.viewVersion(null)
        return
      }
      event.preventDefault()
      close()
    }}
    onCancel={(event) => {
      event.preventDefault()
      if (messageMenuId) setMessageMenuId(null)
      else if (chatMenuId) setChatMenuId(null)
      else if (projectMenuId) setProjectMenuId(null)
      else if (headerMenuOpen) setHeaderMenuOpen(false)
      else if (shortcutPanel) dismissShortcutPanel()
      else if (historyOpen) setHistoryOpen(false)
      else close()
    }}
    onClick={(event) => {
      // Non-modal has no backdrop dismissal: the document beside it stays live.
      if (isDocked) return
      const target = event.target as HTMLElement
      if (target !== event.currentTarget && !target.hasAttribute('data-ai-frame-host')) return
      // The pointerdown that dismissed the header menu is followed by this same
      // click on the backdrop; it must not take the whole dialog down with it.
      if (Date.now() - menuDismissedAt.current < 250) return
      if (shortcutPanel) dismissShortcutPanel()
      else close()
    }}
  >
    <div data-ai-frame-host hidden={shortcutPanel !== null} style={{ height: '100%' }}>
    <div className={'ai-dialog-frame' + (compactHeader ? ' has-compact-header' : '') + (historyOpen ? ' is-history-open' : '') + (!compactHeader && isPage && pageHistoryCollapsed ? ' is-page-history-collapsed' : '') + (writingPanel ? ' is-writing-split' : '')}>
      <aside className={'ai-rail' + (historyOpen ? ' is-history-open' : '')} aria-label="AI 助手信息与对话记录">
        {!compactHeader && <div className="ai-rail-top">
          <div className="ai-rail-brand">
            <span className="ai-mark"><ArtIcon name="brand-spark" fallback={<Sparkles size={18} />} /></span>
            <div><b>AI 助手</b><small>Marvelous Docs</small></div>
          </div>
          {isPage && <button
            type="button"
            className="icon-btn ai-rail-collapse-btn"
            aria-label="收起历史侧栏"
            title="收起历史侧栏"
            aria-expanded={!pageHistoryCollapsed}
            aria-controls="ai-history-panel"
            onClick={() => togglePageHistory(true)}
          ><ArtIcon name="sidebar-collapse" fallback={<PanelLeftClose size={16} aria-hidden="true" />} /></button>}
        </div>}

        <nav className="ai-rail-primary-nav" aria-label="AI 快捷入口">
          <button
            type="button"
            className="ai-rail-nav-btn"
            aria-label="新对话"
            title={temporary ? '临时对话需要先保存或退出后才能新建' : '开始一段新对话'}
            onClick={() => void startNewChat()}
            disabled={temporary || assistant.busy || assistant.chatLoading || saveBlocked || temporarySaving || (blank && !assistant.chatTitle)}
          >
            <ArtIcon name="new-document" fallback={<Plus size={15} aria-hidden="true" />} />
            <span>新对话</span>
          </button>
          <button
            type="button"
            className="ai-rail-nav-btn"
            aria-label="搜索对话"
            title="搜索所有对话（Ctrl/⌘+K）"
            onClick={openChatSearch}
          >
            <ArtIcon name="search" fallback={<Search size={15} aria-hidden="true" />} />
            <span>搜索对话</span>
            <kbd className="ai-rail-kbd">{modifierKey} K</kbd>
          </button>
          <button
            type="button"
            className="ai-rail-nav-btn"
            aria-label="我的图片"
            title={temporary ? '临时对话不会写入历史记录，因此没有「我的图片」' : '查看已保存历史中的插图'}
            disabled={temporary}
            onClick={() => setGalleryOpen(true)}
          >
            <ArtIcon name="ai-create-image" fallback={<ImageIcon size={15} aria-hidden="true" />} />
            <span>我的图片</span>
          </button>
        </nav>

        {(unavailable || Boolean(service.error)) && <>
          <div className="ai-service-state is-off" role="status">
            <i aria-hidden="true" />
            <span>{service.error ? '服务状态未知' : 'AI 服务尚未配置'}</span>
          </div>
          {service.error && <p className="ai-rail-error">{service.error}</p>}
          <button type="button" className="ai-rail-retry" aria-label="刷新服务状态" title="刷新服务状态" onClick={() => void assistant.refreshStatus()}>
            <RefreshCw size={14} aria-hidden="true" /><span>刷新服务状态</span>
          </button>
        </>}

        {historyContent}

        {/* Service facts and the memory note are reference material, not the
            conversation: they stay folded into one native disclosure so the
            empty rail is not dominated by model names and prose. An error or an
            unconfigured deployment opens it, since the model list is then part
            of the diagnosis. */}
        <details className="ai-rail-more" open={unavailable || Boolean(service.error)}>
          <summary>
            <span className={'ai-service-dot' + (unavailable || service.error ? ' is-off' : '') + (service.loading || !service.checked ? ' motion-breathe' : '')} aria-hidden="true" />
            <span>{service.loading || !service.checked ? '检查服务中…' : service.error ? '服务详情（异常）' : unavailable ? '服务详情（未配置）' : '服务详情'}</span>
          </summary>
          <dl className="ai-rail-facts">
            <div><dt>当前对话</dt><dd>{assistant.messages.length ? assistant.messages.length + ' 条消息' : '尚未开始'}</dd></div>
            <div><dt>图片</dt><dd>{!service.checked ? '检查中' : !imageModeAvailable ? '未启用' : service.imageModel || (service.imageEditAvailable ? '图片编辑已启用' : '已启用')}</dd></div>
            <div><dt>工具</dt><dd>{!service.checked ? '检查中' : service.toolsAvailable ? service.toolModel || '搜索与文件' : '未启用'}</dd></div>
          </dl>
          <p className="ai-rail-privacy">{temporary
            ? '临时对话仅保留在本次窗口，保存后才会写入历史。'
            : '对话会保存到历史记录，可随时继续。'}</p>
        </details>
      </aside>

      <section className={'ai-main' + (isPageEmpty ? ' is-page-empty' : '')}>
        <header className="ai-header">
          <div className="ai-header-leading">
            {compactHeader && <>
              <button type="button" className="icon-btn ai-compact-header-button ai-compact-history-toggle" aria-label="对话历史" title="对话历史" aria-expanded={historyOpen} aria-controls="ai-history-panel" onClick={() => setHistoryOpen(open => !open)}>
                <ArtIcon name="history" fallback={<History size={16} aria-hidden="true" />} />
              </button>
              {!blank && <button type="button" className="icon-btn ai-compact-header-button" aria-label="新对话" title={temporary ? '临时对话需要先保存或退出后才能新建' : '开始一段新对话'} onClick={() => void startNewChat()} disabled={temporary || assistant.busy || assistant.chatLoading || saveBlocked || temporarySaving}>
                <ArtIcon name="new-document" fallback={<Plus size={16} aria-hidden="true" />} />
              </button>}
            </>}
            {!compactHeader && isPage && pageHistoryCollapsed && <>
              <button
                type="button"
                className="icon-btn ai-page-history-toggle"
                aria-label="展开历史侧栏"
                title="展开历史侧栏"
                aria-expanded={false}
                aria-controls="ai-history-panel"
                onClick={() => togglePageHistory(false)}
              ><ArtIcon name="sidebar-collapse" fallback={<PanelLeftOpen size={16} aria-hidden="true" />} /></button>
              <button
                type="button"
                className="icon-btn ai-header-new-chat"
                aria-label="新对话"
                title={temporary ? '临时对话需要先保存或退出后才能新建' : '开始一段新对话'}
                onClick={() => void startNewChat()}
                disabled={temporary || assistant.busy || assistant.chatLoading || saveBlocked || temporarySaving || (blank && !assistant.chatTitle)}
              ><ArtIcon name="new-document" fallback={<Plus size={16} aria-hidden="true" />} /></button>
            </>}
          </div>
          <div className="ai-header-copy">
            <h2 id={titleId} className={assistant.displayMessages.length === 0 && !assistant.chatTitle && service.chatModels.length > 1 ? 'is-subtle-empty' : undefined}>
              <span className="ai-header-title">{temporary
                ? assistant.chatTitle || '临时对话'
                : assistant.chatTitle || (assistant.chatLoading ? '正在载入对话…' : '新对话')}</span>
              {temporary && assistant.chatTitle && <span className="ai-header-temp-badge">临时对话</span>}
            </h2>
            <div className="ai-header-chips">
              {compactHeader && documentTitle && <p className="ai-document-label" title={'当前文档：' + documentTitle}>
                <ArtIcon
                  name="document-assistant"
                  fallback={<FileText size={11} aria-hidden="true" />}
                />
                <span>{documentTitle}</span>
              </p>}
              {assistant.projectId && <p className="ai-project-label" title={activeProject ? '当前项目：' + activeProject.name : '当前项目正在载入'}>
                <ArtIcon name="folder" fallback={<Folder size={11} aria-hidden="true" />} />
                <span>项目 · {activeProject?.name || '当前项目'}</span>
              </p>}
              {activeProject && !temporary && <button
                type="button"
                className="ai-project-memory-chip"
                onClick={() => setMemoryProject({ id: activeProject.id, name: activeProject.name })}
                title="查看或管理当前项目的记忆"
              >
                <Sparkles size={11} aria-hidden="true" />
                <span>项目记忆</span>
              </button>}
            </div>
            {headerStatus && <span id={descriptionId} className="ai-header-status">{headerStatus}</span>}
          </div>
          <div className="ai-header-actions">
            {assistant.saveState !== 'idle' && assistant.saveState !== 'saved' && <span className={'ai-save-badge is-' + assistant.saveState} role="status">{SAVE_LABEL[assistant.saveState]}</span>}
            {!compactHeader && (blank || temporary) && <button
              type="button"
              className={'icon-btn ai-header-temp-btn' + (temporary ? ' is-active' : '')}
              aria-label={temporary ? '退出临时对话' : '临时对话'}
              title={temporary ? '正在进行临时对话（点击退出）' : '开始一段不写入历史记录的临时对话'}
              aria-pressed={temporary}
              disabled={assistant.busy || assistant.chatLoading || saveBlocked || temporarySaving}
              onClick={() => {
                if (temporary) exitTemporaryChat()
                else void startTemporaryChat()
              }}
            ><ArtIcon name="recent" fallback={<Clock size={16} aria-hidden="true" />} /></button>}
            {isDocked && onOpenWorkbench && <button
              type="button"
              className="icon-btn"
              aria-label="切换到右侧工作台"
              title="切换到右侧工作台"
              onClick={onOpenWorkbench}
            ><LayoutGrid size={15} aria-hidden="true" /></button>}
            {isDocked && onPresentationChange && <button
              type="button"
              className="icon-btn"
              aria-label="展开为全页对话"
              title="展开为全页对话"
              onClick={() => onPresentationChange('page')}
            ><Maximize2 size={15} aria-hidden="true" /></button>}
            {!isDocked && dockAvailable && (onPresentationChange || onToggleDock) && <button
              type="button"
              className="icon-btn ai-header-dock-btn"
              aria-label="停靠到右侧栏"
              title="停靠到右侧栏"
              onClick={() => {
                if (onPresentationChange) onPresentationChange('dock')
                else onToggleDock?.()
              }}
            ><PanelRight size={16} aria-hidden="true" /></button>}
            {!compactHeader && <button
              type="button"
              className="icon-btn ai-header-share"
              aria-label="分享对话"
              title="分享对话"
              disabled={shareDisabled}
              onClick={(event) => openShortcutPanel('share', event.currentTarget)}
            ><ArtIcon name="share" fallback={<Share2 size={16} />} /></button>}
            <span className="ai-header-more">
              <button
                ref={headerMoreRef}
                type="button"
                className="icon-btn"
                aria-label="更多对话操作"
                title="更多对话操作"
                aria-haspopup="menu"
                aria-expanded={headerMenuOpen}
                aria-controls={headerMenuPanelId}
                onClick={(event) => {
                  if (!headerMenuOpen) event.currentTarget.focus({ preventScroll: true })
                  setHeaderMenuOpen((open) => !open)
                }}
              ><MoreHorizontal size={16} aria-hidden="true" /></button>
              <Popover
                open={headerMenuOpen}
                onClose={() => {
                  menuDismissedAt.current = Date.now()
                  setHeaderMenuOpen(false)
                }}
                label="更多对话操作"
                align="right"
                className="ai-header-menu"
                id={headerMenuPanelId}
                portalContainer={dialogRef.current}
              >
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  aria-label="我的图片"
                  title={temporary ? '临时对话不会写入历史记录，因此没有「我的图片」' : '查看已保存历史中的插图'}
                  disabled={temporary}
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    setGalleryOpen(true)
                  }}
                >
                  <ArtIcon name="ai-create-image" fallback={<ImageIcon size={14} aria-hidden="true" />} /><span>我的图片</span>
                </button>
                {compactHeader && <button type="button" role="menuitem" className="menu-item" aria-label="分享对话" disabled={shareDisabled} onClick={(event) => {
                  setHeaderMenuOpen(false)
                  openShortcutPanel('share', event.currentTarget)
                }}><ArtIcon name="share" fallback={<Share2 size={14} aria-hidden="true" />} /><span>分享对话</span></button>}
                {assistant.versionCount > 0 && <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  aria-label="历史版本"
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    setInlinePreviewVersionId(null)
                    setHistoryVersionBarOpen(true)
                    window.requestAnimationFrame(() => {
                      const versionBar = dialogRef.current?.querySelector<HTMLElement>('.ai-version-bar')
                      versionBar?.scrollIntoView({ block: 'nearest' })
                      versionBar?.querySelector<HTMLButtonElement>('button:not([disabled])')?.focus({ preventScroll: true })
                    })
                  }}
                ><ArtIcon name="history" fallback={<History size={14} aria-hidden="true" />} /><span>历史版本</span></button>}
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  aria-label={temporary ? (compactHeader ? '退出临时对话' : '已在临时对话中') : '临时对话'}
                  title={temporary ? (compactHeader ? '退出临时对话' : '已在临时对话中') : '开始一段不写入历史记录的临时对话'}
                  disabled={(!compactHeader && temporary) || assistant.busy || assistant.chatLoading || saveBlocked || temporarySaving}
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    if (temporary && compactHeader) exitTemporaryChat()
                    else void startTemporaryChat()
                  }}
                >
                  <ArtIcon name="recent" fallback={<Clock size={14} aria-hidden="true" />} /><span>{temporary && compactHeader ? '退出临时对话' : '临时对话'}</span>
                </button>
                {compactHeader && (service.error || unavailable) && <button type="button" role="menuitem" className="menu-item" aria-label="刷新服务状态" onClick={() => {
                  setHeaderMenuOpen(false)
                  void assistant.refreshStatus()
                }}><RefreshCw size={14} aria-hidden="true" /><span>刷新服务状态</span></button>}
                <hr className="menu-divider" />
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  aria-label="个性化设置"
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    headerMoreRef.current?.focus({ preventScroll: true })
                    onOpenPersonalization()
                  }}
                >
                  <ArtIcon name="settings-sliders" fallback={<SlidersHorizontal size={14} aria-hidden="true" />} /><span>个性化设置</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  aria-label="模型设置"
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    headerMoreRef.current?.focus({ preventScroll: true })
                    onOpenModelSettings()
                  }}
                >
                  <ArtIcon name="system-update" fallback={<SlidersHorizontal size={14} aria-hidden="true" />} /><span>模型设置</span>
                </button>
                {onPresentationChange && activePresentation !== 'page' && <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  aria-label="切换为全页对话"
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    onPresentationChange('page')
                    headerMoreRef.current?.focus({ preventScroll: true })
                  }}
                ><PanelRight size={14} aria-hidden="true" /><span>切换为全页对话</span></button>}
                {onPresentationChange && activePresentation !== 'modal' && <button
                  type="button"
                  role="menuitem"
                  className="menu-item"
                  aria-label="切换为浮窗"
                  onClick={() => {
                    setHeaderMenuOpen(false)
                    onPresentationChange('modal')
                    headerMoreRef.current?.focus({ preventScroll: true })
                  }}
                ><PanelRight size={14} aria-hidden="true" /><span>切换为浮窗</span></button>}
                {(dockAvailable || onToggleDock) && !isDocked && <>
                  <hr className="menu-divider" />
                  <button
                    type="button"
                    role="menuitem"
                    className="menu-item"
                    aria-label="停靠到文档旁"
                    title={documentTitle ? '停靠到「' + documentTitle + '」旁边' : '把 AI 助手停靠到文档旁'}
                    onClick={() => {
                      setHeaderMenuOpen(false)
                      if (onPresentationChange) onPresentationChange('dock')
                      else onToggleDock?.()
                    }}
                  >
                    <PanelRight size={14} aria-hidden="true" />
                    <span>停靠到文档旁</span>
                  </button>
                </>}
              </Popover>
            </span>
            <button type="button" className="icon-btn" aria-label="关闭 AI 助手" title="关闭 AI 助手" onClick={close}><X size={18} /></button>
          </div>
        </header>

        {assistant.versions.length > 0 && (historyVersionBarOpen || (Boolean(assistant.viewingVersionId) && !inlinePreviewVersionId)) && <div className="ai-version-bar" role="group" aria-label="历史版本">
          <div className="ai-version-position">
            <History size={13} aria-hidden="true" />
            <span>{assistant.viewingVersion ? '历史版本' : '当前对话'}</span>
            <small>{assistant.versionIndex + 1} / {assistant.versionCount}</small>
          </div>
          <div className="ai-version-actions">
            <button type="button" aria-label="上一版" title="上一版" disabled={assistant.busy || temporarySaving || assistant.versionIndex <= 0} onClick={() => {
              if (guardWritingTransition('稿件暂未保存，无法切换历史版本。')) assistant.stepVersion(-1)
            }}>
              <ChevronLeft size={15} />
            </button>
            <button type="button" aria-label="下一版" title="下一版" disabled={assistant.busy || temporarySaving || assistant.versionIndex >= assistant.versionCount - 1} onClick={() => {
              if (guardWritingTransition('稿件暂未保存，无法切换历史版本。')) assistant.stepVersion(1)
            }}>
              <ChevronRight size={15} />
            </button>
            {assistant.viewingVersion && <button type="button" className="is-primary" disabled={assistant.busy || temporarySaving || !assistant.activeChatOwned} onClick={() => {
              if (guardWritingTransition('稿件暂未保存，无法恢复历史版本。')) void assistant.restoreViewedVersion()
            }}>
              <RefreshCw size={13} />恢复此版本
            </button>}
            {assistant.viewingVersion && <button type="button" disabled={temporarySaving} onClick={() => {
              if (!guardWritingTransition('稿件暂未保存，无法离开历史版本。')) return
              setInlinePreviewVersionId(null)
              setHistoryVersionBarOpen(false)
              assistant.viewVersion(null)
            }}>回到当前</button>}
            {!assistant.viewingVersion && <button type="button" aria-label="收起历史版本" title="收起历史版本" onClick={() => setHistoryVersionBarOpen(false)}><X size={14} aria-hidden="true" /></button>}
          </div>
        </div>}

        {temporary && <div className="ai-temp-controls" role="group" aria-label="临时对话选项">
          <label className="ai-temp-personalization">
            <input
              type="checkbox"
              checked={assistant.temporaryPersonalized}
              disabled={temporaryHasUserTurn || temporarySaving}
              onChange={(event) => assistant.setTemporaryPersonalized(event.target.checked)}
            />
            <span>使用个性化设置</span>
          </label>
          <div className="ai-temp-actions">
            <button type="button" className="ai-new-btn" disabled={temporaryLocked} onClick={exitTemporaryChat}>退出临时对话</button>
            <button
              type="button"
              className="ai-new-btn"
              disabled={!temporaryHasUserTurn || temporaryLocked}
              onClick={() => void saveTemporaryChat()}
            >{temporarySaving ? '保存中…' : '保存为普通对话'}</button>
          </div>
        </div>}

        {temporary && assistant.saveState === 'error' && <div className="ai-save-banner is-error" role="alert">
          <div className="ai-save-banner-copy">
            <AlertCircle size={15} />
            <span>保存失败：{assistant.saveError || '临时对话保存失败，请重试。'}</span>
          </div>
          <div className="ai-save-banner-actions">
            <button type="button" disabled={temporaryLocked || !temporaryHasUserTurn} onClick={() => void saveTemporaryChat()}>重试保存</button>
          </div>
        </div>}

        {!temporary && (assistant.saveState === 'error' || assistant.saveState === 'conflict') && <div className={'ai-save-banner is-' + assistant.saveState} role="alert">
          <div className="ai-save-banner-copy">
            <AlertCircle size={15} />
            <span>{assistant.saveState === 'conflict' ? assistant.saveError : '保存失败：' + assistant.saveError}</span>
          </div>
          <div className="ai-save-banner-actions">
            {assistant.saveState === 'error' && <button type="button" disabled={assistant.busy || assistant.chatLoading} onClick={assistant.retrySave}>重试保存</button>}
            {assistant.saveState === 'conflict' && <>
              <button type="button" disabled={assistant.busy || assistant.chatLoading} onClick={() => void assistant.saveAsCopy()}>另存为新对话</button>
              <button
                type="button"
                disabled={assistant.busy || assistant.chatLoading}
                onClick={() => {
                  if (window.confirm('载入最新会丢弃当前未保存的内容，确定吗？')) void assistant.reloadActiveChat()
                }}
              >载入最新</button>
            </>}
          </div>
        </div>}

        {outline.length > 0 && <div className="ai-outline-dock">
          <AiConversationOutline key={outlineScope} entries={outline} onJump={jumpToReply} />
        </div>}
        <div className="ai-conversation-area">
        <div
          ref={scrollRef}
          className="ai-scroll"
          tabIndex={-1}
          onScroll={(event) => {
            const node = event.currentTarget
            const away = node.scrollHeight - node.scrollTop - node.clientHeight > 24
            stickToBottom.current = !away
            setAwayFromLatest(away)
          }}
        >
          <div className="ai-reading-column" aria-busy={assistant.busy}>
            {assistant.chatLoading && assistant.displayMessages.length === 0 ? <div className="ai-empty">
              <p>正在载入对话…</p>
            </div> : assistant.displayMessages.length === 0 ? <div className="ai-empty">
              <div className="ai-empty-hero">
                <span className="ai-empty-emblem" aria-hidden="true">
                  <ArtIcon name="brand-spark" fallback={<Sparkles size={28} />} />
                </span>
                <h3>{activeProject
                  ? activeProject.name
                  : isDocked && documentTitle
                    ? '聊聊「' + documentTitle + '」'
                    : temporary
                      ? '临时对话'
                      : '有什么可以帮你？'}</h3>
                {(draft.trim() || attachments.length || editReference)
                  ? <p>继续编辑下方草稿，准备好后发送。</p>
                  : temporary
                    ? <p>这段对话不会写入历史记录；关闭后即清空，也可以随时保存。</p>
                    : null}
              </div>
              {unavailable && <div className="ai-empty-note" role="alert"><ArtIcon name="alert-note" fallback={<AlertCircle size={15} />} /><span>对话和图片服务尚未配置。请联系管理员。</span></div>}
              {imageGenerateUnavailable && service.available && <p className="ai-empty-note">{service.imageEditAvailable ? '插图生成未启用，仍可编辑已有图片。' : '当前为对话模式部署，插图生成未启用。'}</p>}
            </div> : <div className="ai-message-list">
              {assistant.displayMessages.map((message, index) => {
                const isLast = index === assistant.displayMessages.length - 1
                const generating = message.id === generatingMessageId
                const editing = editingId === message.id
                const messageMenuOpen = messageMenuId === message.id
                const speechText = readAloud.available && message.role === 'assistant' && message.status === 'complete'
                  && message.kind !== 'image' && !message.image && message.content.trim()
                  ? getReadAloudText(message)
                  : ''
                const canReadAloud = Boolean(speechText)
                const readAloudActive = readAloud.activeId === message.id
                const replyQuote = message.role === 'user' ? message.replyQuote : undefined
                const quotedReplyIndex = replyQuote
                  ? assistant.displayMessages.findIndex((item) => item.id === replyQuote.messageId && item.role === 'assistant')
                  : -1
                const actionsDisabled = assistant.busy || assistant.chatLoading || !!assistant.viewingVersion || temporarySaving
                const visualWriteAvailable = assistant.activeChatOwned && !actionsDisabled && isWritingSource(message)
                const rewriteDisabled = actionsDisabled || !assistant.activeChatOwned
                  || (assistant.mode === 'image' || message.resolvedMode === 'image'
                    ? !service.imageAvailable
                    : !service.available && !service.toolsAvailable)
                const sources = message.sources
                const anchored = true
                const sourceKey = projectSourceScope ? projectSourceScope.chatId + ':' + message.id : null
                const addingSource = sourceKey !== null && addingSourceKey === sourceKey
                const messageSelectionDrafts = selectionDrafts.get(message.id)
                const latestSelection = messageSelectionDrafts
                  ? [...messageSelectionDrafts.entries()][messageSelectionDrafts.size - 1]
                  : undefined
                const recoverSelectionKey = latestSelection?.[0]
                const recoverSelectionDraft = latestSelection?.[1]
                const messageVersionChoices = messageVersions.get(index)
                const isLatestSettledAssistant = message.role === 'assistant' && isLast && message.status !== 'streaming' && !assistant.busy
                const showMeta = message.role === 'assistant' || Boolean(messageVersionChoices)
                return <article
                  key={message.id}
                  id={anchored ? `${transcriptId}-reply-${index}` : undefined}
                  tabIndex={anchored ? -1 : undefined}
                  className={'ai-message ai-message-' + message.role + (message.role === 'assistant' ? ' ai-outline-target' : '')}
                  aria-label={message.role === 'user' ? '你发送的消息' : 'AI 助手的回复'}
                >
                  {showMeta && <div className="ai-message-meta">
                    {message.role === 'assistant' && <>
                      <span className="ai-assistant-avatar" aria-hidden="true">
                        <ArtIcon name="brand-spark" fallback={<Sparkles size={14} />} />
                      </span>
                      <span>AI 助手</span>
                      {message.status === 'complete' && message.searchKind
                        ? <small>联网搜索</small>
                        : message.resolvedMode && <small>{MODE_LABEL[message.resolvedMode]}</small>}
                    </>}
                    {messageVersionChoices && <span className="ai-message-version" role="group" aria-label="消息版本">
                      <button
                        type="button"
                        aria-label="上一条消息版本"
                        title="上一条消息版本"
                        disabled={assistant.busy || assistant.chatLoading || temporarySaving || messageVersionChoices.index <= 0}
                        onClick={() => stepMessageVersion(index, messageVersionChoices.index - 1)}
                      ><ChevronLeft size={14} aria-hidden="true" /></button>
                      <span aria-live="polite">第 {messageVersionChoices.index + 1} / {messageVersionChoices.items.length} 版</span>
                      <button
                        type="button"
                        aria-label="下一条消息版本"
                        title="下一条消息版本"
                        disabled={assistant.busy || assistant.chatLoading || temporarySaving || messageVersionChoices.index >= messageVersionChoices.items.length - 1}
                        onClick={() => stepMessageVersion(index, messageVersionChoices.index + 1)}
                      ><ChevronRight size={14} aria-hidden="true" /></button>
                    </span>}
                  </div>}
                  {editing ? <form className="ai-message-edit" onSubmit={(event) => void submitEdit(event)}>
                    <textarea
                      value={editDraft}
                      onChange={(event) => setEditDraft(event.target.value)}
                      aria-label="编辑这条消息"
                      rows={3}
                      maxLength={service.limits.messageChars}
                      autoFocus
                    />
                    <div>
                      <button type="button" onClick={() => { setEditingId(null); setEditDraft('') }}>取消</button>
                      <button type="submit" className="is-primary" disabled={!editDraft.trim() || assistant.busy || temporarySaving || (assistant.mode === 'image' ? !service.imageAvailable : !service.available && !service.toolsAvailable)}>保存并重新回答</button>
                    </div>
                  </form> : <>
                    <div className={'ai-message-surface' + (message.role === 'user' ? ' is-user' : '')}>
                      {replyQuote && <AiTextQuote
                        text={replyQuote.text}
                        label="回复引用"
                        onJump={quotedReplyIndex >= 0 ? () => jumpToReply(quotedReplyIndex) : undefined}
                      />}
                      {message.role === 'user' && message.files?.length ? <ul className="ai-user-files" aria-label="随消息发送的附件">
                        {message.files.map((file) => <li key={file.id} className="ai-user-file">
                          <ArtIcon name="document" fallback={<FileText size={13} aria-hidden="true" />} />
                          <span title={file.name}>{file.name}</span>
                          {isCsvFile(file) && <button
                            type="button"
                            aria-label={'预览表格「' + file.name + '」'}
                            title="预览表格"
                            onClick={() => openCsvPreview(file)}
                          ><ArtIcon name="table" fallback={<Table2 size={12} aria-hidden="true" />} /></button>}
                          <button
                            type="button"
                            aria-label={'下载附件「' + file.name + '」'}
                            title="下载附件"
                            onClick={() => void handleFileDownload(file)}
                          ><ArtIcon name="download" fallback={<Download size={12} />} /></button>
                        </li>)}
                      </ul> : null}
                      {message.kind === 'image' && message.image && <AiImageResult
                        image={message.image}
                        prompt={message.imagePrompt || '根据你的描述生成'}
                        loadAsset={assistant.loadImageAsset}
                        onDownload={() => void handleDownload(message)}
                        onEdit={!assistant.viewingVersion && service.imageEditAvailable && message.image.assetId
                          ? () => beginImageEdit(message)
                          : undefined}
                        onSelectArea={service.imageEditAvailable && !assistant.busy && !assistant.viewingVersion
                          && !temporarySaving && canMaskImage(message)
                          ? () => setMaskTarget({
                            kind: 'brush',
                            loadImage: (signal) => assistant.loadImageAsset(message.image!, signal),
                            apply: (mask) => beginImageEdit(message, mask),
                          })
                          : undefined}
                        onAnnotate={annotationReady && canMaskImage(message)
                          ? () => openImageAnnotation(message.image)
                          : undefined}
                      />}
                      {message.content && !(message.kind === 'image' && message.image) && <div
                        className="ai-message-text"
                        data-ai-writing-reply={message.role === 'assistant' && isWritingSource(message)
                          && assistant.activeChatOwned && !actionsDisabled
                          && !hasOtherModalOpen()
                          ? message.id
                          : undefined}
                        style={message.role === 'user' ? { whiteSpace: 'pre-wrap' } : undefined}
                      >{message.role === 'user' ? message.content : <>
                        {message.presentation === 'writing' && isWritingSource(message) && <div className="ai-writing-block">
                          <div className="ai-writing-block-head">
                            <span className="ai-writing-block-label"><ArtIcon name="notebook" fallback={<FileText size={14} aria-hidden="true" />} />写作稿件</span>
                            <button
                              type="button"
                              className="ai-writing-block-open"
                              disabled={actionsDisabled || !assistant.activeChatOwned}
                              onClick={() => openWriting(message)}
                            >打开编辑器</button>
                          </div>
                          <strong className="ai-writing-block-title">{draftTitle(message.content)}</strong>
                        </div>}
                        <CitedMarkdown
                        content={message.content}
                        sources={sources}
                        documents={message.documentSources}
                        onInsertVisual={visualWriteAvailable && onInsertContent
                          ? (visual, includeSources) => void insertVisualIntoDocument(message, visual, includeSources)
                          : undefined}
                        onSaveVisual={visualWriteAvailable
                          ? (visual, includeSources) => void saveVisualAsDocument(message, visual, includeSources)
                          : undefined}
                        hasVisualSources={Boolean(message.documentSources?.length || message.sources?.length)}
                        insertingVisual={insertingReplyId === 'visual:' + message.id}
                        insertionPending={insertingReplyId !== null}
                      />
                      </>}</div>}
                      {message.role === 'assistant' && (sources?.length || message.documentSources?.length)
                        ? <AiCitationList sources={sources} documents={message.documentSources} /> : null}
                      {generating && <AiImageWaiting
                        prompt={message.imagePrompt}
                        previewUrl={assistant.imagePreview?.dataUrl}
                        composerRef={composerRef}
                        onGameOpen={scrollToLatest}
                        allowGame={showWaitingGame}
                      />}
                      {message.role === 'assistant' && assistant.busy && assistant.phase !== 'idle' && isLast && !assistant.viewingVersion && !message.content && !generating && <span className="ai-thinking" role="status">
                        <i className="motion-breathe" aria-hidden="true" />{assistant.phase === 'classifying' ? '正在判断回答方式…' : assistant.phase === 'searching' ? '正在联网搜索…' : assistant.phase === 'image' ? '正在准备插图…' : '正在思考…'}
                      </span>}
                      {message.status === 'error' && <div className="ai-message-error" role="alert">
                        <ArtIcon name="alert-note" fallback={<AlertCircle size={15} />} />
                        <span>{message.error || '回答没有完成，请重试。'}</span>
                        {isLast && assistant.canRetry && !assistant.viewingVersion && assistant.activeChatOwned && <button type="button" onClick={() => void assistant.retry()}><RefreshCw size={14} />重试</button>}
                      </div>}
                      {message.status === 'stopped' && <div className="ai-stopped">
                        <span>已停止生成。</span>
                        {isLast && assistant.canRetry && !assistant.viewingVersion && assistant.activeChatOwned && <button
                          type="button" className="secondary-btn" onClick={() => regenerateFrom(message)}
                        ><RefreshCw size={14} aria-hidden="true" />重试</button>}
                      </div>}
                      {message.role === 'assistant'
                        && assistant.activeChatOwned
                        && !assistant.viewingVersion
                        && assistant.memoryUpdates[message.id]
                        && (() => {
                          const update = assistant.memoryUpdates[message.id]!
                          const isProject = update.scope === 'project'
                          const added = update.items.filter((item) => item.op === 'added').length
                          const updated = update.items.filter((item) => item.op === 'updated').length
                          const deleted = update.items.filter((item) => item.op === 'deleted').length
                          const parts: string[] = []
                          if (added > 0) parts.push(`新增 ${added} 条`)
                          if (updated > 0) parts.push(`更新 ${updated} 条`)
                          if (deleted > 0) parts.push(`清理 ${deleted} 条`)
                          const summaryLabel = parts.length ? parts.join('、') : `${update.count} 条`
                          const preview = update.items[0]?.text
                          const targetProject = isProject
                            ? assistant.projects.find((project) => project.id === (update.projectId ?? assistant.projectId)) ?? activeProject
                            : null
                          return (
                            <div className="ai-memory-update-pill" role="status">
                              <Sparkles size={12} aria-hidden="true" />
                              <span className="ai-memory-update-pill-text">
                                已自动{isProject ? '更新项目记忆' : '更新记忆'}（{summaryLabel}）
                                {preview ? `：「${preview.length > 36 ? preview.slice(0, 36) + '…' : preview}」` : ''}
                              </span>
                              <button
                                type="button"
                                className="ai-memory-update-pill-action"
                                onClick={() => {
                                  if (isProject && targetProject) {
                                    setMemoryProject({ id: targetProject.id, name: targetProject.name })
                                  } else {
                                    onOpenPersonalization()
                                  }
                                }}
                              >{isProject ? '查看项目记忆' : '管理记忆'}</button>
                            </div>
                          )
                        })()}
                    </div>
                    {!assistant.viewingVersion && <div className={'ai-message-actions' + (isLatestSettledAssistant ? ' is-latest' : '') + (messageMenuOpen || (readAloudActive && readAloud.status !== 'idle') || (readAloudErrorId === message.id && Boolean(readAloud.error)) ? ' is-open' : '')}>
                      <button type="button" className="is-icon" onClick={() => { setMessageMenuId(null); void handleCopy(message) }} aria-label="复制消息" title="复制消息"><ArtIcon name="copy" fallback={<Copy size={14} />} /></button>
                      {canReadAloud && <>
                        <button
                          type="button"
                          className="is-icon ai-read-aloud-toggle"
                          aria-pressed={readAloudActive && readAloud.status !== 'idle'}
                          disabled={readAloudActive && readAloud.status === 'starting'}
                          aria-label={readAloudActive && readAloud.status === 'playing' ? '暂停朗读'
                            : readAloudActive && readAloud.status === 'paused' ? '继续朗读'
                              : readAloudActive && readAloud.status === 'starting' ? '正在启动朗读' : '朗读回复'}
                          title={readAloudActive && readAloud.status === 'playing' ? '暂停朗读'
                            : readAloudActive && readAloud.status === 'paused' ? '继续朗读'
                              : readAloudActive && readAloud.status === 'starting' ? '正在启动朗读' : '朗读回复'}
                          onClick={() => {
                            if (readAloudActive && readAloud.status === 'playing') readAloud.pause()
                            else if (readAloudActive && readAloud.status === 'paused') readAloud.resume()
                            else if (!readAloudActive) startReadAloud(message)
                          }}
                        >{readAloudActive && readAloud.status === 'playing' ? <Pause size={14} aria-hidden="true" />
                          : readAloudActive && readAloud.status === 'paused' ? <Play size={14} aria-hidden="true" />
                            : <ArtIcon name="speaker-audio" fallback={<Volume2 size={14} aria-hidden="true" />} />}</button>
                        {readAloudActive && readAloud.status !== 'idle' && <span className="ai-read-aloud-controls">
                          {readAloud.status === 'starting' && <span className="ai-read-aloud-status" role="status">正在启动朗读…</span>}
                          {(readAloud.status === 'playing' || readAloud.status === 'paused' || readAloud.status === 'starting') && <button type="button" className="ai-read-aloud-stop" aria-label="停止朗读" title="停止朗读" onClick={(event) => {
                            stopReadAloud()
                            event.currentTarget.closest('.ai-message-actions')
                              ?.querySelector<HTMLButtonElement>('.ai-read-aloud-toggle')
                              ?.focus({ preventScroll: true })
                          }}><Square size={12} aria-hidden="true" /></button>}
                        </span>}
                        {readAloudErrorId === message.id && readAloud.error && <span className="ai-read-aloud-error" role="alert">{readAloud.error}</span>}
                      </>}
                      {message.role === 'user' && <button type="button" className="is-icon" disabled={rewriteDisabled} onClick={() => { setMessageMenuId(null); startEdit(message) }} aria-label="编辑消息并重新回答" title="编辑消息并重新回答"><Pencil size={14} /></button>}
                      {message.role === 'assistant' && <button type="button" className="is-icon" disabled={rewriteDisabled} onClick={() => { setMessageMenuId(null); regenerateFrom(message) }} aria-label="重新生成回答" title="重新生成回答"><ArtIcon name="regenerate" fallback={<RefreshCw size={14} />} /></button>}
                      <span className="ai-msg-more-anchor">
                        <button
                          type="button"
                          className="ai-msg-more"
                          aria-label="更多消息操作"
                          title="更多消息操作"
                          aria-haspopup="menu"
                          aria-expanded={messageMenuOpen}
                          aria-controls={messageMenuPanelId}
                          onClick={(event) => {
                            if (!messageMenuOpen) event.currentTarget.focus({ preventScroll: true })
                            setMessageMenuId(messageMenuOpen ? null : message.id)
                          }}
                        ><MoreHorizontal size={14} aria-hidden="true" /></button>
                        <Popover
                          open={messageMenuOpen}
                          onClose={() => setMessageMenuId(null)}
                          label="更多消息操作"
                          align="right"
                          className="ai-message-menu"
                          id={messageMenuPanelId}
                          portalContainer={dialogRef.current}
                        >
                        {message.role === 'assistant'
                          && assistant.activeChatOwned
                          && !assistant.viewingVersion
                          && assistant.memoryUpdateMessageIds.includes(message.id)
                          && <button
                            type="button"
                            role="menuitem"
                            className="menu-item"
                            onClick={() => {
                              setMessageMenuId(null)
                              const update = assistant.memoryUpdates[message.id]
                              if (update?.scope === 'project') {
                                const targetId = update.projectId ?? assistant.projectId
                                const project = assistant.projects.find((item) => item.id === targetId)
                                if (project) {
                                  setMemoryProject({ id: project.id, name: project.name })
                                  return
                                }
                              }
                              onOpenPersonalization()
                            }}
                          ><ArtIcon name="settings-sliders" fallback={<SlidersHorizontal size={14} aria-hidden="true" />} /><span>已更新记忆 · 管理</span></button>}
                        {message.role === 'assistant' && !assistant.busy && isWritingSource(message) && <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={actionsDisabled || !assistant.activeChatOwned}
                          aria-label="编辑稿件"
                          title="把这条回复作为稿件继续编辑"
                          onClick={() => {
                            setMessageMenuId(null)
                            openWriting(message)
                          }}
                        ><ArtIcon name="notebook" fallback={<FileText size={14} aria-hidden="true" />} /><span>编辑稿件</span></button>}
                        {message.role === 'assistant' && recoverSelectionDraft && isWritingSource(message) && <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={actionsDisabled || !assistant.activeChatOwned}
                          aria-label="继续编辑选段稿件"
                          title="继续编辑这条回复的最近选段稿件"
                          onClick={() => {
                            setMessageMenuId(null)
                            setWritingSource({
                              messageId: message.id,
                              selectionKey: recoverSelectionKey,
                              markdown: recoverSelectionDraft.title,
                              initial: recoverSelectionDraft,
                              scope: 'selection',
                            })
                          }}
                        ><ArtIcon name="notebook" fallback={<FileText size={14} aria-hidden="true" />} /><span>继续编辑选段稿件</span></button>}
                        {message.role === 'assistant' && onInsertContent && isWritingSource(message) && <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={actionsDisabled || !assistant.activeChatOwned || insertingReplyId !== null}
                          aria-label={'插入到文档' + (documentTitle ? '「' + documentTitle + '」' : '')}
                          title={documentTitle
                            ? '把这条回复的完整内容插入当前文档「' + documentTitle + '」'
                            : '把这条回复的完整内容插入当前文档'}
                          onClick={() => {
                            setMessageMenuId(null)
                            void insertReplyIntoDocument(message)
                          }}
                        ><ArtIcon name="document-assistant" fallback={<MoveRight size={14} aria-hidden="true" />} /><span>{insertingReplyId === message.id ? '插入中…' : '插入到文档'}</span></button>}
                        {onInsertContent && isWritingSource(message) && Boolean(message.documentSources?.length) && <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={actionsDisabled || !assistant.activeChatOwned || insertingReplyId !== null}
                          onClick={() => {
                            setMessageMenuId(null)
                            void insertReplyIntoDocument(message, true)
                          }}
                        ><ArtIcon name="link" fallback={<Link2 size={14} aria-hidden="true" />} /><span>插入到文档并附上引用</span></button>}
                        {message.role === 'assistant' && onInsertImage && isInsertableImage(message) && <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={actionsDisabled || !assistant.activeChatOwned || insertingReplyId !== null}
                          aria-label={'插入到文档' + (documentTitle ? '「' + documentTitle + '」' : '')}
                          title={documentTitle
                            ? '把这张图片插入当前文档「' + documentTitle + '」'
                            : '把这张图片插入当前文档'}
                          onClick={() => {
                            setMessageMenuId(null)
                            void insertImageIntoDocument(message)
                          }}
                        ><ArtIcon
                            name="document-assistant"
                            fallback={<MoveRight size={14} aria-hidden="true" />}
                          /><span>{insertingReplyId === 'image:' + message.id ? '插入中…' : '插入到文档'}</span></button>}
                        {(isWritingSource(message) || isInsertableImage(message)) && <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={actionsDisabled || !assistant.activeChatOwned || insertingReplyId !== null}
                          aria-label="另存为文档"
                          title="把这条内容另存为一份新文档"
                          onClick={() => {
                            setMessageMenuId(null)
                            void saveReplyAsDocument(message)
                          }}
                        ><ArtIcon
                            name="new-document"
                            fallback={<FilePlus size={14} aria-hidden="true" />}
                          /><span>{insertingReplyId === 'save:' + message.id ? '保存中…' : '另存为文档'}</span></button>}
                        {isWritingSource(message) && Boolean(message.documentSources?.length) && <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={actionsDisabled || !assistant.activeChatOwned || insertingReplyId !== null}
                          onClick={() => {
                            setMessageMenuId(null)
                            void saveReplyAsDocument(message, true)
                          }}
                        ><ArtIcon name="link" fallback={<Link2 size={14} aria-hidden="true" />} /><span>另存为文档并附上引用</span></button>}
                        {sourceKey !== null && isProjectSourceReply(message) && <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          disabled={actionsDisabled || addingSourceKey !== null}
                          aria-label="添加到项目资料"
                          title="把这条回复保存为当前项目的资料"
                          onClick={() => {
                            setMessageMenuId(null)
                            void addReplyToProjectSources(message)
                          }}
                        ><ArtIcon name="folder" fallback={<FolderPlus size={14} aria-hidden="true" />} /><span>{addingSource ? '添加中…' : '添加到项目资料'}</span></button>}
                        <button
                          type="button"
                          role="menuitem"
                          className="menu-item"
                          aria-label="从这条消息分支为新对话"
                          disabled={actionsDisabled || temporary}
                          onClick={() => {
                            setMessageMenuId(null)
                            void branchFrom(message)
                          }}
                        ><ArtIcon name="branch-fork" fallback={<GitBranch size={14} aria-hidden="true" />} /><span>分支</span></button>
                        </Popover>
                      </span>
                    </div>}
                  </>}
                </article>
              })}
              {notice && <p className="ai-download-note" role="status">{notice}</p>}
            </div>}
          </div>
        </div>
        {awayFromLatest && <div className="ai-scroll-bottom-wrap">
          <button
            type="button"
            className="ai-scroll-bottom-btn"
            aria-label="回到最新消息"
            title="回到最新"
            onClick={jumpToLatest}
          ><ArrowDown size={16} aria-hidden="true" /></button>
        </div>}
        <AiReplySelectionAction
          transcriptRef={scrollRef}
          dialogRef={dialogRef}
          allowWriting={!temporary && !temporarySaving && !assistant.viewingVersion && assistant.activeChatOwned}
          onStart={startWritingSelection}
          onQuote={(quote) => {
            if (temporarySaving || assistant.busy || assistant.chatLoading || assistant.viewingVersion
              || !assistant.activeChatOwned || hasOtherModalOpen()) return
            const normalized = normalizeAiReplyQuote(quote)
            if (!normalized) return
            setReplyQuote(normalized)
            window.getSelection()?.removeAllRanges()
            composerRef.current?.focus({ preventScroll: true })
          }}
        />

        <div
          className={'ai-composer' + (dragActive ? ' is-drop-target' : '')}
          onDragOver={(event) => {
            if (!canAttach || composerDisabled || assistant.busy) return
            if (!event.dataTransfer.types.includes('Files')) return
            event.preventDefault()
            event.dataTransfer.dropEffect = 'copy'
            setDragActive(true)
          }}
          onDragLeave={(event) => {
            if (event.currentTarget.contains(event.relatedTarget as Node | null)) return
            setDragActive(false)
          }}
          onDrop={(event) => {
            event.preventDefault()
            setDragActive(false)
            if (!canAttach || composerDisabled || assistant.busy) return
            void chooseFiles(Array.from(event.dataTransfer.files))
          }}
        >
          {dragActive && <div className="ai-drop-hint" aria-hidden="true">松开以添加附件</div>}
          <div className="ai-reading-column">
            <AiToolsComposer
              mode={assistant.mode}
              onModeChange={(nextMode) => {
                if (nextMode === 'image') setWritingMode(false)
                assistant.setMode(nextMode)
              }}
              writingMode={writingMode && assistant.mode !== 'image' && !studyMode}
              onWritingModeChange={setWritingMode}
              imageModeAvailable={imageModeAvailable}
              textAvailable={textAvailable}
              disabled={composerDisabled || assistant.busy}
              toolsAvailable={service.toolsAvailable}
              imageEditAvailable={!assistant.viewingVersion && service.imageEditAvailable}
              canAttach={canAttach}
              canWebSearch={canWebSearch}
              studyMode={studyMode}
              onStudyModeChange={(next) => {
                if (next) setWritingMode(false)
                assistant.setStudyMode(next)
              }}
              canStudy={canStudy}
              accept={assistant.mode === 'image' ? IMAGE_ACCEPT : undefined}
              webSearch={webSearch}
              onWebSearchChange={setWebSearch}
              onChoose={(files) => void chooseFiles(files)}
              canChooseDocuments={service.checked && textAvailable && !composerDisabled && !assistant.busy}
              onChooseDocuments={() => setDocumentPickerOpen(true)}
              canChooseLibraryFiles={canChooseLibraryFiles}
              onChooseLibraryFiles={() => {
                if (!canChooseLibraryFiles) return
                setFileLibraryPickerOpen(true)
              }}
              attachments={attachmentView}
              onRemove={removeAttachment}
              onSelectAttachmentArea={selectAttachmentArea}
              onClearAttachmentArea={clearAttachmentArea}
              onPreviewAttachment={previewAttachment}
              editReference={editReference ?? undefined}
              onRemoveEditReference={() => setEditReference(null)}
              portalContainer={dialogRef.current}
              afterPlus={modelPicker}
              actions={<>
                <button
                  type="button"
                  className="icon-btn ai-voice-entry"
                  aria-label="语音对话"
                  title="语音对话"
                  disabled={voiceDisabled}
                  onClick={(event) => openShortcutPanel('voice', event.currentTarget)}
                ><ArtIcon name="voice-mic" fallback={<Mic size={16} />} /></button>
                {assistant.busy ? <button type="button" className="ai-send is-stop" onClick={assistant.stop} aria-label="停止生成">
                  <Square size={14} /><span>停止</span>
                </button> : <button type="button" className="ai-send" disabled={(!draft.trim() && !quotePending && !documentsPending) || (replyQuotePending && !draft.trim()) || quoteBlocksSend || documentsBlockSend || replyQuoteImageConflict || composerDisabled || inlineSendBlocked || (!memoryCommand && sendMissing) || attachmentsUploading || attachmentsFailed || temporarySaving || memoryPending} onClick={() => void submit()} aria-label="发送">
                  <ArtIcon name="paper-plane" fallback={<Send size={16} />} /><span>发送</span>
                </button>}
              </>}
            >
              {documentsPending && <div className="ai-attachments" role="group" aria-label="引用的文档">
                {stagedDocuments.map((document) => (
                  <div key={document.id} className="ai-edit-reference">
                    <FileText size={15} aria-hidden="true" />
                    <span className="ai-edit-reference-copy">
                      <small title={document.title}>{document.title}</small>
                    </span>
                    <button
                      type="button"
                      className="ai-attachment-remove"
                      aria-label={'移除文档引用「' + document.title + '」'}
                      title="移除文档引用"
                      disabled={assistant.busy}
                      onClick={() => setStagedDocuments((current) => current.filter((item) => item.id !== document.id))}
                    ><X size={13} aria-hidden="true" /></button>
                  </div>
                ))}
                {documentsBlockSend && <small className="ai-edit-reference-note">
                  图片模式不能发送文档库引用。请移除引用或切回对话 / 自动模式。
                </small>}
              </div>}
              {replyQuote && <AiTextQuote
                text={replyQuote.text}
                label="回复引用"
                removeLabel="移除回复引用"
                onRemove={() => setReplyQuote(null)}
                hint={replyQuoteImageConflict ? '图片模式不能发送回复选段，请切回对话或自动模式。' : undefined}
              />}
              {quotePending && <AiTextQuote
                text={documentQuoteText}
                label={'文档选段' + (documentTitle ? ' · ' + documentTitle : '')}
                ariaLabel="引用的文档选段"
                removeLabel="移除文档选段"
                onRemove={onClearDocumentQuote}
                hint={activeProject?.isShared
                  ? '回复可能引用这段文字，共享项目成员可以查看回复。'
                  : quoteBlocksSend ? '图片模式不能发送文档选段。可以移除选段，或切回对话或自动模式。' : undefined}
              />}
              <textarea
                ref={composerRef}
                value={draft}
                maxLength={service.limits.messageChars}
                rows={1}
                aria-label="给 AI 助手发消息"
                aria-describedby={composerHintId}
                placeholder={assistant.chatLoading ? '正在载入对话…' : assistant.viewingVersion ? inlinePreviewVersionId ? '从所选版本继续输入…' : '正在查看历史版本，回到当前后可继续' : !service.checked ? '正在检查 AI 服务…' : unavailable ? '发送「记住：内容」可保存全局记忆' : assistant.mode === 'image' ? '描述你想生成的画面，或说明要如何修改参考图…' : studyMode ? '输入想学的主题和你的水平（如：高中物理 · 入门），我会分步讲解…' : canWebSearch ? '问一个问题，可联网搜索或附加文件…' : '问一个问题，或写下想让我整理的内容…'}
                disabled={composerDisabled}
                onChange={(event) => setDraft(event.target.value)}
                onCompositionStart={() => composerIme.current.start()}
                onCompositionEnd={() => composerIme.current.end()}
                onPaste={(event) => {
                  const files = Array.from(event.clipboardData.files)
                  if (!files.length) {
                    for (const item of Array.from(event.clipboardData.items)) {
                      if (item.kind !== 'file') continue
                      const file = item.getAsFile()
                      if (file) files.push(file)
                    }
                  }
                  if (!files.length || !canAttach || composerDisabled || assistant.busy) return
                  event.preventDefault()
                  void chooseFiles(files)
                }}
                onKeyDown={(event) => {
                  if (composerIme.current.blocked(event.nativeEvent)) return
                  if (event.key === 'Enter' && !event.shiftKey) {
                    event.preventDefault()
                    void submit()
                  }
                }}
              />
            </AiToolsComposer>
            <span className="visually-hidden" id={composerHintId}>
              {draft.length}/{service.limits.messageChars} 字。Enter 发送，Shift + Enter 换行。
            </span>
            {uploadNotice && <p className="ai-composer-alert" role="alert">{uploadNotice}</p>}
            {memoryFeedback && <div className="ai-memory-feedback">
              <span role="status">
                {memoryFeedback.pending ? '正在处理记忆…'
                  : memoryFeedback.outcome ? MEMORY_COMMAND_FEEDBACK[memoryFeedback.outcome]
                  : memoryFeedback.error}
              </span>
              {memoryFeedback.outcome && memoryFeedback.outcome !== 'scope-unavailable' && <button
                className="secondary-btn" type="button" onClick={onOpenPersonalization}
              >管理记忆</button>}
            </div>}
            {isThreadEmpty && starterSuggestionButtons}
            {!isDocked && <p className="ai-composer-disclaimer">AI 也可能出错，请核对重要信息。</p>}
          </div>
        </div>
        </div>
      </section>
      {writingSource && <AiWritingDialog
        key={writingSource.messageId + ':' + (writingSource.selectionKey ?? 'whole-reply')}
        ref={writingEditorRef}
        token={token}
        rewriteSettings={assistant.service.available ? { token, model: assistant.chatModel ?? undefined, messageLimit: assistant.service.limits.messageChars } : undefined}
        markdown={writingSource.markdown}
        initial={writingSource.initial}
        draftScope={writingSource.scope ?? 'conversation'}
        onDraftChange={changeWritingDraft}
        chatSaveState={assistant.saveState}
        temporary={temporary}
        onRetryChatSave={assistant.retrySave}
        onSaveToLibrary={onSaveAssistantDocument}
        onInsertIntoDocument={onInsertContent && assistant.activeChatOwned
          ? insertDraftIntoDocument
          : undefined}
        insertDocumentTitle={documentTitle}
        panel={writingPanel}
        onTogglePanel={writingPanelEligible ? () => setWritingPanelOverride(!writingPanel) : undefined}
        onDismiss={() => setWritingSource(null)}
      />}
    </div>
    </div>
    {shortcutPanel && <section
      ref={shortcutViewRef}
      className="ai-shortcut-panel"
      tabIndex={-1}
      aria-labelledby={shortcutLabelId}
    >
      <h2 id={shortcutLabelId} className="visually-hidden">{SHORTCUT_LABEL[shortcutPanel]}</h2>
      {shortcutPanel === 'voice' && <AiVoicePanel
        ref={voicePanelRef}
        token={token}
        history={voiceHistory}
        onClose={closeShortcutPanel}
        onTranscript={commitVoiceTranscript}
      />}
      {shortcutPanel === 'share' && assistant.activeChatId && <AiSharePanel
        token={token}
        chatId={assistant.activeChatId}
        chatTitle={assistant.chatTitle || '对话'}
        onClose={closeShortcutPanel}
      />}
    </section>}
    {maskTarget && (maskTarget.kind === 'annotation' ? <AiImageMaskDialog
      loadImage={maskTarget.loadImage}
      annotation={{ onApply: maskTarget.apply }}
      onClose={() => setMaskTarget(null)}
    /> : <AiImageMaskDialog
      loadImage={maskTarget.loadImage}
      onApply={(maskBase64) => {
        const target = maskTarget
        setMaskTarget(null)
        target.apply(maskBase64)
      }}
      onClose={() => setMaskTarget(null)}
    />)}
    {csvTarget && <AiCsvPreviewDialog
      name={csvTarget.name}
      loadFile={csvTarget.loadFile}
      onClose={() => setCsvTarget(null)}
    />}
    {galleryOpen && <AiImageGalleryDialog
      token={token}
      onClose={() => setGalleryOpen(false)}
      onOpenChat={openGalleryChat}
      onInsertImage={onInsertImage && !assistant.busy && !assistant.chatLoading
        && !assistant.viewingVersion && !temporarySaving
        ? insertGalleryImageIntoDocument
        : undefined}
      onEdit={!assistant.busy && !assistant.viewingVersion && !temporary && !composerDisabled && service.imageEditAvailable
        ? editGalleryImage
        : undefined}
      onAnnotate={annotationReady ? annotateGalleryImage : undefined}
      onCreate={!assistant.busy && !assistant.viewingVersion && !temporary && !composerDisabled && service.imageAvailable
        && !editReference && attachments.length === 0
        ? startGalleryImage
        : undefined}
    />}
    {projectDialog?.kind === 'create' && <AiProjectDialog
      kind="create"
      onSave={(input) => saveProjectInput(input)}
      onClose={() => setProjectDialog(null)}
    />}
    {projectDialog?.kind === 'settings' && <AiProjectDialog
      kind="settings"
      project={projectDialog.project}
      onSave={(input) => saveProjectInput(input, projectDialog.project.id)}
      onDelete={() => removeProject(projectDialog.project.id)}
      onClose={() => setProjectDialog(null)}
    />}
    {projectDialog?.kind === 'share' && <AiProjectShareDialog
      token={token}
      // Prefer the live project so a role or member refresh is not lost behind
      // the snapshot captured when the dialog opened.
      project={activeProject && activeProject.id === projectDialog.project.id ? activeProject : projectDialog.project}
      onChanged={() => void assistant.refreshProjects()}
      onLeave={() => {
        const leftProjectId = projectDialog.project.id
        setProjectDialog(null)
        void (async () => {
          // Leaving ends only this member's access: clear the live scope when it
          // is still the project just left, then drop the project from the rail.
          if (assistant.projectId === leftProjectId) await chooseProject(null)
          await assistant.refreshProjects()
        })()
      }}
      onClose={() => setProjectDialog(null)}
    />}
    {projectDialog?.kind === 'move' && <AiProjectDialog
      kind="move"
      projects={assistant.projects}
      projectId={moveDialogChat
        ? moveDialogChat.projectId ?? null
        : assistant.activeChatId === projectDialog.chatId ? assistant.projectId : null}
      onMove={(id) => moveChat(projectDialog.chatId, id)}
      onClose={() => setProjectDialog(null)}
    />}
    {sourcesProject && (() => {
      const liveProject = assistant.projects.find((project) => project.id === sourcesProject.id)
      return (
        <AiProjectSourcesDialog
          token={token}
          activeDocumentId={activeDocumentId}
          project={liveProject ? { id: liveProject.id, name: liveProject.name } : sourcesProject}
          toolsAvailable={service.toolsAvailable}
          readOnly={(liveProject?.role ?? 'owner') === 'chat'}
          onClose={() => setSourcesProject(null)}
        />
      )
    })()}
    {memoryProject && (() => {
      const liveProject = assistant.projects.find((project) => project.id === memoryProject.id)
      return (
        <AiProjectMemoryDialog
          token={token}
          project={liveProject ? { id: liveProject.id, name: liveProject.name } : memoryProject}
          readOnly={(liveProject?.role ?? 'owner') === 'chat'}
          onClose={() => setMemoryProject(null)}
        />
      )
    })()}
    {documentPickerOpen && <AiChatDocumentPicker
      token={token}
      activeDocumentId={activeDocumentId}
      selectedDocumentIds={stagedDocuments.map((document) => document.id)}
      remaining={Math.max(0, MAX_AI_DOCUMENT_REFS - stagedDocuments.length)}
      sharedProject={activeProject?.isShared === true}
      onConfirm={(documents) => {
        setStagedDocuments((current) => {
          const next = [...current]
          for (const document of documents) {
            if (next.length >= MAX_AI_DOCUMENT_REFS) break
            if (!next.some((item) => item.id === document.id)) next.push(document)
          }
          return next
        })
        setDocumentPickerOpen(false)
        window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
      }}
      onClose={() => setDocumentPickerOpen(false)}
    />}
    {fileLibraryPickerOpen && canChooseLibraryFiles && <AiFileLibraryPicker
      token={token}
      stagedFileIds={attachments.flatMap((attachment) => attachment.file ? [attachment.file.id] : [])}
      stagedCount={attachments.length}
      stagedBytes={attachments.reduce((sum, attachment) => sum + (attachment.error ? 0 : attachment.size), 0)}
      imageOnly={assistant.mode === 'image'}
      sharedProject={activeProject?.isShared === true}
      onConfirm={confirmLibraryFiles}
      onClose={() => {
        setFileLibraryPickerOpen(false)
        window.requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }))
      }}
    />}
  </dialog>
  {chatSearchOpen && <AiChatSearchDialog
    token={token}
    onClose={() => setChatSearchOpen(false)}
    onSelect={selectSearchHit}
    selectionBlockedReason={searchSelectionBlockedReason}
  />}
  </>
}
