import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { Editor } from '@tiptap/react'
import { EditorContent, useEditor } from '@tiptap/react'
import * as Y from 'yjs'
import { WebsocketProvider } from 'y-websocket'
import { ySyncPluginKey, yUndoPluginKey } from 'y-prosemirror'
import { closeHistory } from '@tiptap/pm/history'
import type { EditorState, Transaction } from '@tiptap/pm/state'
import { Fragment } from '@tiptap/pm/model'
import { Check, FileText } from 'lucide-react'
import EditorToolbar from './EditorToolbar'
import BubbleToolbar from './BubbleToolbar'
import LinkPopover from './LinkPopover'
import { FindReplace, OutlinePanel } from './FindReplace'
import SlashMenu, { SLASH_ITEMS } from './SlashMenu'
import TableMenu from './TableMenu'
import AiWritingRewrite from '../ai/AiWritingRewrite'
import { Dialog } from '../ui/Dialog'
import ArtIcon from '../ui/ArtIcon'
import DocumentCreatedTime from '../ui/DocumentCreatedTime'
import { request } from '../../lib/api'
import { api } from '../../lib/endpoints'
import { MAX_DOCUMENT_IMAGE_BYTES } from '../../lib/ai/limits'
import { COLLAB_URL } from '../../lib/collab'
import { safeDocumentImageSource } from '../../lib/url'
import { visualViewportRect } from '../../lib/viewport'
import { buildEditorExtensions } from '../../lib/editor'
import { formatMath } from '@marvelous-docs/document-math'
import { captureCommentAnchor, captureRelativeRange, commentLocation, commentLocations, commentMarksKey, resolveRelativeRange } from '../../lib/editor/comment-marks'
import { useBlockGeometry } from '../../hooks/useBlockGeometry'
import { wordCount, formatDate } from '../../lib/format'
import { createEditorNodeViews } from './editor-node-views'
import ImageToolbar, { type ImagePreviewTarget } from './ImageToolbar'
import ImageViewer from '../ui/ImageViewer'
import BlockHandle from './BlockHandle'
import { useBlockAnchor } from '../../hooks/useBlockAnchor'
import { emptyContent } from '../../lib/types'
import { clearSavedDraft, isBlankDraft, sameDraftContent, writeDraft } from '../../lib/local-drafts'
import { startLinkEdit, mapLinkEdit, linkEditTransaction } from '../../lib/editor/link-editing'
import type { LinkEditSession, LinkPrompt } from '../../lib/editor/link-editing'
import { compositionGuard } from '../../lib/editor/ime'
import { activeSlashTrigger } from '../../lib/editor/slash-trigger'
import { isFindShortcut } from '../../lib/editor/find-replace'
import { activeTable, selectedImage } from '../../lib/editor/selection-target'
import { ensureTrailingParagraph } from '../../lib/editor/blocks'
import { addUpload, failUpload, uploadPlaceholderKey, uploadPosition } from '../../lib/editor/upload-placeholder'
import type { AiWritingRewriteSettings } from '../../lib/ai/writing-rewrite'
import { captureWritingSelection, mapWritingSelection, replaceWritingSelection, resolveWritingSelection } from '../../lib/ai/writing-selection'
import type { WritingSelection } from '../../lib/ai/writing-selection'
import { dispatchIsolatedEdit } from '../../lib/editor/history'
import type { CollabStatus } from '../../lib/app-types'
import type { Comment, CommentAnchor, CommentAnchorLocation, Doc, DocJson, SaveStatus, User } from '../../lib/types'

export type DocumentEditorHandle = {
  /**
   * Stable identity of the editor *instance* behind this handle.
   *
   * The handle object itself is rebuilt on every render (the imperative methods
   * close over the latest state), so comparing two handles by object identity
   * reports a remount whenever anything merely repaints. This symbol changes
   * only when the TipTap instance is replaced or the component remounts, which
   * is the condition callers actually care about.
   */
  identity: symbol
  snapshot: () => { documentId: string; content: DocJson; title: string; stateVector?: string }
  flushTitle: () => Promise<void>
  setLocked: (locked: boolean) => void
  commentDraftAnchor: () => CommentAnchor | null
  /** Replaces the body through the editor, so the change is visible and saved. */
  restoreBody: (body: Record<string, unknown>) => Promise<void>
  /**
   * Inserts assistant output as ordinary blocks after the block that holds the
   * cursor. One document transaction, so collaboration, undo and autosave all
   * see it like a normal edit. Returns false when the editor is not in a state
   * that may be changed (destroyed, locked, read-only, or an unsynced room).
   */
  insertAssistantContent: (content: DocJson) => boolean
  /**
   * Inserts one assistant-provided image as an ordinary document image.
   *
   * The insertion point is reserved synchronously, at the boundary after the
   * block that holds the caret/range end; `load` is called afterwards with a
   * signal that is aborted when this editor goes away. The file then travels
   * through the same `PUT /uploads`, placeholder decoration and retry lifecycle
   * as a pasted image, and the image node - carrying `alt` - is only created
   * once the upload has actually succeeded. Rejects with a readable Chinese
   * message when the document cannot take the insertion, so the assistant can
   * show the specific reason.
   */
  insertAssistantImage: (load: (signal: AbortSignal) => Promise<File>, alt: string) => Promise<void>
}

type DocumentEditorProps = {
  doc: Doc
  token: string
  persist: (json: Record<string, unknown>, immediate?: boolean) => void
  user: User
  saveStatus: SaveStatus
  onSaveStatus: (status: SaveStatus) => void
  onAwareness: (users: Array<{ clientId: number; name: string; color: string }>) => void
  onCollabStatus: (status: CollabStatus) => void
  onSelection: (anchor: CommentAnchor) => void
  onCommentLocations?: (locations: Record<string, CommentAnchorLocation>) => void
  onLink: (range: LinkPrompt) => void
  /**
   * Opens the assistant. An explicit selection is passed as the excerpt, capped
   * and trimmed; a collapsed caret opens the assistant plain.
   */
  onAskAssistant: (excerpt?: string) => void
  /**
   * Opens the assistant with an image from this document.
   *
   * Optional because the shell wires it: without it the image preview still
   * opens, it just has no assistant action. The source has already passed the
   * document-image check when this is called.
   */
  onAskImage?: (image: { src: string; alt: string }) => void
  /** Threads on this document, so the text they are about is marked in place. */
  comments: Comment[]
  /** The thread open in the side panel, tinted in the text while it is open. */
  activeCommentId: string | null
  /** The range the composer is quoting, marked while the panel is open. */
  commentDraft: { from: number; to: number } | null
  /**
   * Makes "AI 改写" available on the selection bubble.
   *
   * Optional because the shell wires the AI service: without it the button is
   * not offered at all, rather than offered and then refused.
   */
  rewriteSettings?: AiWritingRewriteSettings
}

/**
 * One image upload a placeholder is waiting on.
 *
 * Paste, drop and the insert dialog know their File up front. The assistant only
 * has a lazy source, so its record carries the loader and calls it after the
 * insertion point has been reserved; `file` is filled in when it resolves, which
 * also stops a retry from downloading the same bytes twice.
 */
type UploadRecord = {
  file?: File
  load?: (signal: AbortSignal) => Promise<File>
  /** Alternative text stored on the inserted image node. */
  alt?: string
  /** A URL already returned by the server, so a retry never uploads twice. */
  url?: string
  /** Aborts the lazy download and the PUT when this editor goes away. */
  controller?: AbortController
  /** Assistant insertions report failures to their caller instead of a notice. */
  assistant?: boolean
}

type UploadOutcome = { ok: true; url: string } | { ok: false; message: string }

/**
 * Word count from the incrementally maintained storage, not from the document.
 *
 * `@tiptap/extension-character-count` recomputes on each transaction and keeps the
 * total in `editor.storage`, so reading it costs nothing. `getText()` walks the
 * whole document and allocates the full text just to count it - measurable on a
 * long document, and paid on every debounce tick while typing. The fallback keeps
 * the footer honest if the extension is ever removed from the schema.
 */
function countWords(editor: Editor): number {
  const stored = (editor.storage as { characterCount?: { words?: () => number } }).characterCount
  if (stored && typeof stored.words === 'function') return stored.words()
  return wordCount(editor.getText())
}
// Titles stay one logical name, even when pasted text contains paragraph breaks.
// The textarea wraps visually; it does not store those soft wraps in the name.
const normalizeTitle = (value: string) => value.replace(/[\r\n\u2028\u2029]+/g, ' ')

/**
 * The largest excerpt the assistant is given, in UTF-16 code units — the unit
 * `String.prototype.slice` and the request budget both use. A selection longer
 * than this is not an error: the assistant still receives its beginning, rather
 * than the click doing nothing on a long quote.
 */
const ASSISTANT_EXCERPT_LIMIT = 3600

/**
 * The width budget of the selection bubble, in CSS pixels.
 *
 * It is measured from the bar's contents (five marks, link, 问 AI, 评论) rather
 * than hard-coded per viewport: the horizontal clamp below keeps the whole bar
 * inside the visual viewport, so when `问 AI` widened the row this number has to
 * grow with it or the right edge lands under the screen edge on a phone.
 */
const BUBBLE_WIDTH = 384

/**
 * The boundary immediately after the top-level block holding the selection end.
 *
 * Assistant output is placed beside the caret, never over the selected text:
 * the selection is the assistant's prompt, not a range to overwrite. The result
 * carries both the document position (for `tr.insert`) and the top-level child
 * index (for `canReplace`, which counts child indexes rather than positions).
 * Returns null when the selection cannot be resolved against the document.
 */
function selectionBlockBoundary(state: EditorState): { pos: number; index: number } | null {
  const end = Math.min(Math.max(state.selection.to, 0), state.doc.content.size)
  const $end = state.doc.resolve(end)
  // At depth 0 the position itself already sits between two top-level blocks.
  const pos = $end.depth === 0 ? end : $end.after(1)
  if (pos < 0 || pos > state.doc.content.size) return null
  return { pos, index: state.doc.resolve(pos).index(0) }
}

const DocumentEditor = forwardRef<DocumentEditorHandle, DocumentEditorProps>(function DocumentEditor({ doc, token, persist, user, saveStatus, onSaveStatus, onAwareness, onCollabStatus, onSelection, onCommentLocations, onLink, onAskAssistant, onAskImage, comments, activeCommentId, commentDraft, rewriteSettings }: DocumentEditorProps, ref) {
  const [ydoc, setYdoc] = useState<Y.Doc | null>(null)
  const [provider, setProvider] = useState<WebsocketProvider | null>(null)
  const [title, setTitle] = useState(doc.title)
  const [titleSaving, setTitleSaving] = useState(false)
  const [words, setWords] = useState(0)
  const [imagePrompt, setImagePrompt] = useState(false)
  const [navigationPanel, setNavigationPanel] = useState<'find' | 'outline' | null>(null)
  const findField = useRef<HTMLInputElement>(null)

  function openFind() {
    setNavigationPanel('find')
    // A repeat invocation reuses the panel, preserving replacement and case.
    findField.current?.focus()
    findField.current?.select()
  }
  const [imageUrl, setImageUrl] = useState('')
  const [imageUrlError, setImageUrlError] = useState('')
  /*
   * The image open in the shared viewer, together with the document it belongs
   * to. The id is stored rather than inferred so a render between a document
   * switch and the clearing effect can never show A's image over B.
   */
  const [imagePreview, setImagePreview] = useState<{ docId: string; src: string; alt: string } | null>(null)
  const [bubbleAnchor, setBubbleAnchor] = useState<{ left: number; top: number } | null>(null)
  const [slash, setSlash] = useState<{ left: number; top: number; query: string; range: { from: number; to: number } } | null>(null)
  /*
   * The open rewrite, together with the editor instance and document it belongs
   * to. The captured text is kept here so the panel keeps showing the words the
   * writer selected even after the live range has been mapped or invalidated.
   */
  const [rewriteSession, setRewriteSession] = useState<{ editor: Editor; docId: string; settings: AiWritingRewriteSettings; source: string } | null>(null)
  /** The live range a rewrite would replace; null once an edit invalidated it. */
  const writingTarget = useRef<WritingSelection | null>(null)
  /**
   * The same range as Yjs item identities.
   *
   * y-prosemirror represents somebody else's edit as a whole-document replace,
   * so the transaction mapping cannot carry an interior range across it. The
   * identities can: they follow the quoted text wherever it moves this time.
   */
  const writingRelative = useRef<ReturnType<typeof captureRelativeRange>>(undefined)
  const [rewriteStale, setRewriteStale] = useState(false)
  const statusTimer = useRef<number | undefined>(undefined)
  const wordTimer = useRef<number | undefined>(undefined)
  const currentDocument = useRef(doc)
  currentDocument.current = doc
  const titleEditing = useRef(false)
  const titleField = useRef<HTMLTextAreaElement | null>(null)
  const titleDirty = useRef(false)
  const titleWritePending = useRef(false)
  const titleOrigin = useRef<Pick<Doc, 'title' | 'titleMode'>>(doc)
  const live = useRef(true)
  const restoreLock = useRef(false)
  const localDirty = useRef(false)
  const [locked, setLocked] = useState(false)
  const titleRequest = useRef<Promise<Doc | null> | null>(null)
  const linkSession = useRef<LinkEditSession | null>(null)
  const linkSequence = useRef(0)
  const confirmation = useRef(0)
  /** Pending image uploads, keyed by the id of their in-document placeholder. */
  const uploads = useRef(new Map<string, UploadRecord>())
  /** When the current wait for a sync began; 0 while there is nothing to wait for. */
  const waitingSince = useRef(0)
  /** True once this wait has been reported, so the notice appears once. */
  const reportedWait = useRef(false)
  const confirmSave = useRef<() => Promise<void>>(async () => {})
  /** One tracker for the title field, so its Enter/Escape share the guard. */
  const titleIme = useRef(compositionGuard())

  /**
   * Cancels assistant image transfers whose editor is no longer on screen.
   *
   * Paste and drop uploads belong to an explicit user gesture and are left to
   * finish (the placeholder still resolves or fails); an assistant image is
   * requested on the document's behalf, so its transfer dies with the editor
   * instead of writing bytes for a document the writer has left.
   */
  function abortAssistantUploads() {
    uploads.current.forEach((record) => {
      if (record.assistant) record.controller?.abort()
    })
  }

  const insertTitleText = useCallback((field: HTMLTextAreaElement, value: string) => {
    const remaining = Math.max(0, field.maxLength - field.value.length + field.selectionEnd - field.selectionStart)
    let text = normalizeTitle(value).slice(0, remaining)
    // Match maxlength's UTF-16 budget without cutting a pasted emoji in half.
    if (/[\uD800-\uDBFF]$/.test(text)) text = text.slice(0, -1)
    if (!text && field.selectionStart === field.selectionEnd) return true
    // insertText is used specifically for native undo. Replacing .value after
    // input clears the browser's undo buffer. If unavailable, let the original
    // edit proceed; writeTitle still normalizes the name before saving it.
    if (!document.execCommand('insertText', false, text)) return false
    titleDirty.current = true
    setTitle(field.value)
    return true
  }, [])

  useEffect(() => {
    const field = titleField.current
    if (!field) return
    const beforeInput = (event: InputEvent) => {
      if (event.isComposing || !event.cancelable) return
      if (event.inputType === 'insertLineBreak' || event.inputType === 'insertParagraph') {
        event.preventDefault()
      } else if (event.data && normalizeTitle(event.data) !== event.data && insertTitleText(field, event.data)) {
        event.preventDefault()
      }
    }
    field.addEventListener('beforeinput', beforeInput)
    return () => field.removeEventListener('beforeinput', beforeInput)
  }, [insertTitleText])

  useEffect(() => {
    if (!titleEditing.current && !titleWritePending.current) setTitle(doc.title)
  }, [doc.id, doc.title, doc.version])

  // Close a preview whose document is no longer the open one. Clicking another
  // document while a modal is open is rare, but the viewer must never outlive
  // the body (and selection) it was opened from.
  useEffect(() => {
    setImagePreview(null)
  }, [doc.id])

  useEffect(() => {
    live.current = true
    return () => {
      live.current = false
      abortAssistantUploads()
      window.clearTimeout(statusTimer.current)
      window.clearTimeout(wordTimer.current)
    }
  }, [])

  // The provider owns a live socket, so it must be created inside an effect.
  // Memoising it would reuse a destroyed provider after React StrictMode's
  // development remount and leave the room stuck in "connecting".
  useEffect(() => {
    if (!COLLAB_URL) { onCollabStatus('disconnected'); setYdoc(null); setProvider(null); return }
    const document = new Y.Doc()
    const connection = new WebsocketProvider(COLLAB_URL, doc.id, document, { params: { token } })
    setYdoc(document)
    setProvider(connection)
    return () => {
      onAwareness([])
      connection.destroy()
      document.destroy()
      setProvider((current) => current === connection ? null : current)
      setYdoc((current) => current === document ? null : current)
    }
  }, [doc.id, token, onAwareness, onCollabStatus])

  useEffect(() => {
    if (!provider) return
    const color = ['#4677c8', '#b15c9b', '#4b8b6b', '#c17a3c'][Math.abs(user.id.split('').reduce((sum, character) => sum + character.charCodeAt(0), 0)) % 4]
    provider.awareness.setLocalStateField('user', { name: user.name || user.email.split('@')[0], color })
    const publish = () => {
      const people: Array<{ clientId: number; name: string; color: string }> = []
      provider.awareness.getStates().forEach((state, clientId) => {
        const person = state.user as { name?: string; color?: string } | undefined
        if (clientId !== provider.awareness.clientID && person?.name) people.push({ clientId, name: person.name, color: person.color || '#64748b' })
      })
      onAwareness(people)
    }
    const status = (event: { status: string }) => onCollabStatus(event.status === 'connected' ? 'connected' : event.status === 'connecting' ? 'connecting' : 'disconnected')
    provider.on('status', status)
    provider.awareness.on('change', publish)
    publish()
    return () => {
      provider.off('status', status)
      provider.awareness.off('change', publish)
    }
  }, [provider, user.id, user.name, user.email, onAwareness, onCollabStatus])

  useEffect(() => {
    const preserveSelection = (event: MouseEvent) => {
      if ((event.target as HTMLElement).closest('.toolbar-format')) event.preventDefault()
    }
    document.addEventListener('mousedown', preserveSelection)
    return () => document.removeEventListener('mousedown', preserveSelection)
  }, [])



  /**
   * Confirms the edit actually reached the database.
   *
   * A version can advance because somebody else saved. Confirm the current
   * body after the room flushes, and keep the safety copy until it matches.
   */
  async function confirmPersisted() {
    const attempt = ++confirmation.current
    try {
      if (!live.current || restoreLock.current || !localDirty.current) return
      if (!provider?.wsconnected || !provider.synced) {
        /*
         * A socket that never syncs must not spin the footer for ever.
         *
         * The check used to retry every 1.2 s with no deadline, so a collaboration
         * connection that could not be established left 正在保存… on screen
         * indefinitely - the one status that tells a writer nothing about whether
         * their words are safe. After roughly fifteen seconds the status says the
         * truth instead: not confirmed yet, and the copy is on disk. The retry
         * continues, so a connection that comes back still clears it.
         */
        waitingSince.current ||= Date.now()
        if (!reportedWait.current && Date.now() - waitingSince.current > 15000) {
          // Said once per episode. Repeating it every fifteen seconds turned a
          // status the reader had already understood into a recurring alarm.
          reportedWait.current = true
          onSaveStatus('error')
          window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '实时协作连接尚未建立，内容已保留在本地副本中。连接恢复后会自动保存。' }))
        }
        window.clearTimeout(statusTimer.current)
        statusTimer.current = window.setTimeout(() => { void confirmPersisted() }, 1200)
        return
      }
      waitingSince.current = 0
      reportedWait.current = false
      const { document: latest } = await api.document(token, doc.id)
      if (!live.current || restoreLock.current || attempt !== confirmation.current) return
      /*
       * "Saved" means the cloud holds these words, which is not the same claim as
       * "these two JSON trees are byte-identical". The strict comparison almost
       * never held - attribute defaults and key order differ after one round trip
       * through PostgreSQL - so this loop kept re-checking and the footer could sit
       * on 正在保存… long after the text had landed. `sameDraftContent` answers the
       * question the writer is actually asking.
       */
      if (provider.wsconnected && provider.synced && editor && sameDraftContent(latest.content?.doc, editor.getJSON(), editor.schema)) {
        clearSavedDraft(localStorage, doc.id, user.id, editor.getJSON())
        localDirty.current = false
        onSaveStatus('saved')
        return
      }
      // The room has not flushed yet; keep waiting rather than lying.
      window.clearTimeout(statusTimer.current)
      statusTimer.current = window.setTimeout(() => { void confirmPersisted() }, 1200)
    } catch (error) {
      if (!live.current || !localDirty.current || attempt !== confirmation.current) return
      onSaveStatus('error')
      window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '保存遇到问题，请保留此页面并重试：' + (error as Error).message }))
      window.clearTimeout(statusTimer.current)
      statusTimer.current = window.setTimeout(() => { void confirmPersisted() }, 5000)
    }
  }
  confirmSave.current = confirmPersisted

  const editor = useEditor({
    extensions: buildEditorExtensions({ ydoc: provider ? ydoc : null, placeholder: '从这里开始写作…', ...createEditorNodeViews(), onRetryUpload: (id) => retryUploadRef.current(id) }),
    content: doc.content?.doc || emptyContent.doc,
    autofocus: doc.titleMode === 'auto' && doc.title === '未命名文档' && doc.version === 1 ? 'start' : false,
    onUpdate: ({ editor: instance, transaction }) => {
      if (restoreLock.current || !transaction.docChanged) return
      /*
       * The footer needs a word count that is roughly current, not exact. Counting
       * the whole document on every keystroke was O(n) per character typed; the
       * character-count extension already maintains the number incrementally, so
       * reading it is O(1). The debounce stays: the footer is not worth a re-render
       * per keystroke either way.
       */
      window.clearTimeout(wordTimer.current)
      wordTimer.current = window.setTimeout(() => setWords(countWords(instance)), 300)
      if (provider) {
        // Initial sync and other people's changes are not our unsaved draft.
        // A merge while our own edit is pending does belong in its safety copy.
        const remote = transaction.getMeta(ySyncPluginKey) as { isChangeOrigin?: boolean; isUndoRedoOperation?: boolean } | undefined
        if (remote?.isChangeOrigin && !remote.isUndoRedoOperation && !localDirty.current) return
        /*
         * An empty body before the first sync is not unsaved work.
         *
         * The editor mounts with a blank document and the room fills it in a
         * moment later; a transaction in that window writes "nothing" into the
         * safety copy, and offering it back later replaced a real page with a
         * blank one. Once the room has synced, an empty body is a genuine one -
         * somebody selected all and deleted it - so only the pre-sync window is
         * filtered. Typing offline is never blank, so it is still kept.
         */
        const body = instance.getJSON()
        const blank = isBlankDraft(body)
        if (!provider.synced && blank) return
        // A real local deletion after sync is not the empty mount placeholder.
        const intentionalBlank = blank && (!remote?.isChangeOrigin || remote.isUndoRedoOperation === true)
        localDirty.current = true
        if (!writeDraft(localStorage, doc.id, user.id, body, { intentionalBlank })) {
          window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '浏览器无法保存本地草稿，请保持页面打开直到云端保存完成。' }))
        }
        onSaveStatus('saving')
        window.clearTimeout(statusTimer.current)
        statusTimer.current = window.setTimeout(() => { void confirmPersisted() }, 1000)
      } else {
        persist(instance.getJSON())
      }
    },
    /*
     * Keep the captured rewrite range alive across edits.
     *
     * Anything that changes the document produces new coordinates (or deletes
     * the target outright). Selection-only transactions are ignored: moving the
     * caret must not invalidate a target the writer is still rewriting.
     *
     * A remote edit is the exception, and the reason for the second anchor:
     * y-prosemirror delivers it as a whole-document replace, so the mapping maps
     * every interior position to the same place and would lose the range even
     * though the quoted words usually still exist in another paragraph. The
     * captured Yjs identities are resolved against the state this transaction
     * just produced, and the result is still re-validated against the text.
     */
    onTransaction: ({ editor: instance, transaction }) => {
      const target = writingTarget.current
      // Nothing to carry, and a target once invalidated must never come back.
      if (!target || !transaction.docChanged) return
      if (transaction.getMeta(ySyncPluginKey)?.isChangeOrigin && writingRelative.current) {
        const resolved = resolveRelativeRange(instance.state, writingRelative.current)
        const mapped = resolved
          ? resolveWritingSelection(target, transaction.doc, resolved.from, resolved.to)
          : null
        writingTarget.current = mapped
        if (!mapped) setRewriteStale(true)
        return
      }
      const mapped = mapWritingSelection(target, transaction)
      writingTarget.current = mapped
      if (!mapped) setRewriteStale(true)
    },
    onCreate: ({ editor: instance }) => setWords(countWords(instance)),
    onBlur: ({ event }) => {
      setBubbleAnchor(null)
      const next = event.relatedTarget
      if (!(next instanceof HTMLElement) || !next.closest('.slash-menu')) setSlash(null)
    },
    onSelectionUpdate: ({ editor: instance }) => {
      const { from, to } = instance.state.selection
      const isNodeSelection = instance.state.selection.constructor.name === 'NodeSelection'
      /*
       * Any non-empty text range gets the bubble, including a range that spans
       * paragraphs.
       *
       * The old test also compared the two ends' parent nodes, so a sentence
       * selected across a line break — the most common way to quote something in
       * prose — hid the only pointer-accessible way to bold it, link it or
       * comment on it. The single-block restriction was a leftover from
       * positioning the bar off one line's coordinates; the geometry below works
       * from the selection's two ends, which is correct for both cases.
       */
      if (to > from && !isNodeSelection) {
        onSelection(captureCommentAnchor(instance.state, { from, to }))
        const start = instance.view.coordsAtPos(from)
        const end = instance.view.coordsAtPos(to)
        /*
         * A multi-line range reports the first line's top and the last line's
         * bottom. Anchoring to the top of the *first* line keeps the bar out of
         * the selected text; anchoring to the last line would cover the words the
         * writer just selected.
         */
        const view = visualViewportRect()
        const top = Math.min(start.top, end.top) - 52
        setBubbleAnchor({
          left: Math.max(12, Math.min(view.left + view.width - BUBBLE_WIDTH, (start.left + end.left) / 2 - BUBBLE_WIDTH / 2)),
          top: Math.max(view.top + 8, top),
        })
      } else {
        setBubbleAnchor(null)
      }
    },
    editorProps: {
      attributes: { class: 'tiptap-content' },
      handleKeyDown: (view, event) => {
        if (view.composing || !isFindShortcut(event)) return false
        openFind()
        return true
      },
      // Paste and drop both route through insertImageFile. Returning false hands
      // the event back to ProseMirror, which is what keeps ordinary text paste
      // and ProseMirror's own drop handling working.
      handlePaste: (_view, event) => {
        const files = Array.from(event.clipboardData?.files || [])
        if (!files.length) return false
        // Never preventDefault synchronously: the upload is async, but claiming
        // the event is not, and a false claim would swallow a text paste whose
        // clipboard also carries a stale image.
        void (async () => {
          for (const file of files) await insertImageFileRef.current(file)
        })()
        return files.some((file) => file.type.startsWith('image/'))
      },
      handleDrop: (_view, event) => {
        const files = Array.from((event as DragEvent).dataTransfer?.files || [])
        if (!files.length) return false
        void (async () => {
          for (const file of files) await insertImageFileRef.current(file)
        })()
        return files.some((file) => file.type.startsWith('image/'))
      },
    },
  }, [doc.id, provider])

  /*
   * The editor this render actually has mounted.
   *
   * The assistant calls back into the document through a ref held by the shell,
   * which can outlive a document switch. `editor` in a handle closure is the
   * instance from the render that created the closure; this ref answers the
   * question that matters before a write: is that still the live editor?
   */
  const mountedEditor = useRef<Editor | null>(null)
  const insertImageFileRef = useRef<(file: File) => Promise<boolean>>(async () => false)
  useEffect(() => {
    mountedEditor.current = editor ?? null
    return () => {
      if (mountedEditor.current === editor) mountedEditor.current = null
      // A replaced editor means the pending transfer's document is gone; the
      // final insertion check would reject it anyway, so stop the bytes now.
      abortAssistantUploads()
    }
  }, [editor])

  /**
   * Closes the rewrite panel and gives the caret back to the document.
   *
   * The target ref is cleared with the state, so a transaction that lands
   * between this render and the dialog's exit animation cannot resurrect a
   * target whose panel is already gone. Focus is restored on the next frame,
   * after the dialog has released its focus trap, and only if this is still
   * the live editor - a document switch must not steal focus for a dead one.
   */
  const closeRewrite = useCallback(() => {
    setRewriteSession(null)
    writingTarget.current = null
    writingRelative.current = undefined
    setRewriteStale(false)
    const instance = editor
    if (!instance) return
    window.requestAnimationFrame(() => {
      if (instance.isDestroyed || mountedEditor.current !== instance) return
      instance.commands.focus(undefined, { scrollIntoView: false })
    })
  }, [editor])

  /**
   * Captures the selection as the rewrite target and opens the panel.
   *
   * The selection must stay inside one plain textblock (no code, no inline
   * atoms); captureWritingSelection decides that, together with the text the
   * assistant is given. The document is not touched here: nothing changes until
   * the writer applies a rewrite.
   */
  const openRewrite = useCallback(() => {
    if (!editor || editor.isDestroyed || !editor.isEditable || !rewriteSettings || restoreLock.current) return
    const target = captureWritingSelection(editor.state)
    if (!target) return
    writingTarget.current = target
    writingRelative.current = captureRelativeRange(editor.state, target)
    setRewriteStale(false)
    setRewriteSession({ editor, docId: doc.id, settings: rewriteSettings, source: target.text })
  }, [editor, rewriteSettings, doc.id])

  /**
   * Applies a rewrite as one isolated, undoable edit.
   *
   * Everything is re-checked at apply time: the dialog stays open while the
   * writer thinks, so the editor, document, token, lock and sync state may all
   * have moved on. A target the mapping invalidated is refused rather than
   * applied to whatever text now occupies those coordinates.
   */
  const applyRewrite = useCallback((replacement: string): boolean => {
    const session = rewriteSession
    const target = writingTarget.current
    if (!session || !target) return false
    const instance = session.editor
    if (instance !== editor || instance.isDestroyed || session.docId !== doc.id || session.settings.token !== token) return false
    if (restoreLock.current || !instance.isEditable) return false
    /*
     * A connected-but-unsynced room would merge this write into the cloud body
     * instead of landing beside it. Refuse, and say why: the panel's generic
     * "selection changed" message would be untrue here.
     */
    if (provider?.wsconnected && !provider.synced) {
      window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '实时协作尚未同步完成，请稍后重试改写。' }))
      return false
    }
    const transaction = replaceWritingSelection(instance.state, target, replacement)
    if (!transaction) {
      setRewriteStale(true)
      return false
    }
    // Cleared first: the dispatch below runs onTransaction, and a stale ref
    // there would try to map a range this transaction has just replaced.
    writingTarget.current = null
    writingRelative.current = undefined
    if (!dispatchIsolatedEdit(instance, transaction)) {
      setRewriteStale(true)
      return false
    }
    closeRewrite()
    return true
  }, [rewriteSession, editor, doc.id, token, provider, closeRewrite])

  /*
   * A rewrite belongs to one editor, document and session token. When any of
   * them changes - or a version restore locks the document - the panel is no
   * longer operating on what it was opened for, so it closes.
   */
  useEffect(() => {
    if (!rewriteSession) return
    if (locked || restoreLock.current || rewriteSession.editor !== editor || rewriteSession.docId !== doc.id || rewriteSession.settings.token !== token) {
      closeRewrite()
    }
  }, [rewriteSession, locked, editor, doc.id, token, closeRewrite])

  /**
   * The one place the assistant is opened from the document.
   *
   * Both the toolbar and the selection bubble call this, so "quote the selection
   * when there is one" is decided once. The excerpt is the exact text between
   * the selection's ends - paragraphs joined by a newline, inline leaf nodes by
   * a space - trimmed and capped at the assistant's limit. Math atoms are the
   * exception: their leaf text is the canonical LaTeX source, so a quoted
   * formula reaches the assistant as something it can read. Selection state is
   * read at click time, which is why the bubble preserves its range on pointer
   * down: a collapsed range must not silently turn a quote into a plain open.
   */
  const askAssistant = useCallback(() => {
    let excerpt: string | undefined
    if (editor && !editor.isDestroyed) {
      const { from, to } = editor.state.selection
      if (to > from) {
        const text = editor.state.doc.textBetween(from, to, '\n', (node) => (
          node.type.name === 'mathInline' || node.type.name === 'mathBlock'
            ? formatMath(node.attrs.latex ?? '', node.type.name === 'mathBlock')
            : ' '
        )).trim().slice(0, ASSISTANT_EXCERPT_LIMIT)
        if (text) excerpt = text
      }
    }
    onAskAssistant(excerpt)
  }, [editor, onAskAssistant])

  /**
   * Opens the shared viewer for the image the selected toolbar acts on.
   *
   * Only a src the document could legitimately display is accepted; a rejected
   * source closes nothing and requests nothing. The alt fallback is applied
   * here as well as in the toolbar so a legacy node with no alt still has an
   * accessible name in the full-screen view.
   */
  const openImagePreview = useCallback((image: ImagePreviewTarget) => {
    const src = safeDocumentImageSource(image.src)
    if (!src) return
    const alt = typeof image.alt === 'string' ? image.alt.trim() : ''
    setImagePreview({ docId: doc.id, src, alt: alt || '文档图片' })
  }, [doc.id])

  const closeImagePreview = useCallback(() => setImagePreview(null), [])

  // Geometry for floating table/image controls. Code chrome is an inline
  // node view and scrolls inside the paper without viewport overlays.
  const blocks = useBlockGeometry(editor)
  /*
   * Which table/image the floating bars belong to.
   *
   * These used to be `blocks.find(...)` — the first table or first image in the
   * viewport. With two on screen the bar sat beside one and its buttons acted on
   * the other, which is the worst class of bug in an editor: the wrong content
   * changes. The target now comes from the selection (lib/editor/selection-target)
   * and is only matched to measured geometry for placement, so the bar is absent
   * rather than guessing when the object is not selected.
   */
  const [objectTargets, setObjectTargets] = useState<{ table: number | null; image: number | null }>({ table: null, image: null })
  useEffect(() => {
    if (!editor) { setObjectTargets({ table: null, image: null }); return }
    const sync = () => {
      const image = selectedImage(editor.state)
      const table = activeTable(editor.state)
      setObjectTargets((current) => current.table === (table?.pos ?? null) && current.image === (image?.pos ?? null)
        ? current
        : { table: table?.pos ?? null, image: image?.pos ?? null })
    }
    sync()
    editor.on('selectionUpdate', sync)
    // A collaborator can delete the object under the bar; the tool must go with it.
    editor.on('transaction', sync)
    return () => { editor.off('selectionUpdate', sync); editor.off('transaction', sync) }
  }, [editor])
  const tableGeometry = objectTargets.table === null ? null : blocks.find((block) => block.kind === 'table' && block.pos === objectTargets.table) ?? null
  const imageGeometry = objectTargets.image === null ? null : blocks.find((block) => block.kind === 'image' && block.pos === objectTargets.image) ?? null
  // The doc id check is the synchronous half of the scoping: the clearing effect
  // above runs after a switch, this guard covers the render before it.
  const previewImage = imagePreview?.docId === doc.id ? imagePreview : null
  /*
   * Closing the viewer is part of the action, not something the generic viewer
   * is asked to guess: the assistant must open over a document that already has
   * its modal gone. The ordinary onClose path leaves the image selection alone,
   * so the toolbar is still there when the viewer dismisses.
   */
  const askAboutPreviewImage = previewImage && onAskImage
    ? () => {
      const image = { src: previewImage.src, alt: previewImage.alt }
      closeImagePreview()
      onAskImage(image)
    }
    : undefined
  // The gutter handle follows the pointer; it is pinned while its menu or a
  // drag is open so the target cannot change under the user mid-gesture.
  const blockAnchor = useBlockAnchor(editor)


  /*
   * Push the thread list into the editor whenever it changes.
   *
   * The markers are view-only decorations, so this is the only wiring they
   * need: the server stays the source of truth, and a thread that is resolved,
   * deleted or fetched after a reload re-tints the text without any of it
   * reaching the document body. `activeCommentId` rides along so opening a
   * thread in the panel lights up the exact sentence it is about.
   */
  useEffect(() => {
    if (!editor) return
    editor.commands.setCommentMarks(comments, activeCommentId)
  }, [editor, comments, activeCommentId])

  useEffect(() => {
    if (!editor) return
    editor.commands.setCommentDraft(commentDraft)
  }, [editor, commentDraft])

  useEffect(() => {
    if (!editor || !onCommentLocations) return
    let previous = ''
    const publish = () => {
      const locations = commentLocations(editor.state)
      const encoded = JSON.stringify(locations)
      if (encoded !== previous) { previous = encoded; onCommentLocations(locations) }
    }
    publish()
    editor.on('transaction', publish)
    return () => { editor.off('transaction', publish) }
  }, [editor, onCommentLocations])

  // Reveal the quoted text when a comment anchor is clicked in the side panel.
  useEffect(() => {
    const reveal = (event: Event) => {
      const id = (event as CustomEvent<{ id?: string }>).detail?.id
      if (!id || !editor) return
      const location = commentLocation(editor.state, id)
      if (location?.status !== 'attached' || location.from === undefined || location.to === undefined) return
      editor.chain().focus().setTextSelection({ from: location.from, to: location.to }).scrollIntoView().run()
    }
    window.addEventListener('mdoc-focus-anchor', reveal)
    return () => window.removeEventListener('mdoc-focus-anchor', reveal)
  }, [editor])

  useEffect(() => {
    if (!editor) return
    const update = () => {
      // Collaboration can update the body while focus is in the title or
      // another dialog. That must not reopen the dismissed slash menu.
      const inMenu = Boolean(document.activeElement?.closest('.slash-menu'))
      const trigger = editor.isEditable && (editor.view.hasFocus() || inMenu) && activeSlashTrigger(editor.state)
      if (!trigger) { setSlash(null); return }
      const { query, range } = trigger
      // Hide the menu when nothing matches so it cannot cover the document.
      const needle = query.trim().toLowerCase()
      const hasMatch = SLASH_ITEMS.some((item) => !needle
        || item.label.includes(needle)
        || item.hint.includes(needle)
        || item.keywords.some((word) => word.startsWith(needle)))
      if (!hasMatch) { setSlash(null); return }
      const coords = editor.view.coordsAtPos(range.to)
      // Same reason as the bubble menu: a slash menu under the keyboard is a slash
      // menu the writer cannot see.
      const view = visualViewportRect()
      setSlash({
        left: Math.max(12, Math.min(view.left + view.width - 280, coords.left)),
        top: Math.min(view.top + view.height - 60, coords.bottom + 6),
        query,
        range,
      })
    }
    const onTransaction = ({ transaction }: { transaction: Transaction }) => {
      if (transaction.docChanged || transaction.selectionSet) update()
    }
    editor.on('transaction', onTransaction)
    return () => { editor.off('transaction', onTransaction) }
  }, [editor])

  const rangeSelection = useCallback((atPos?: number) => {
    if (!editor || !editor.isEditable || restoreLock.current) return
    if (typeof atPos === 'number' && atPos >= 0 && atPos <= editor.state.doc.content.size) {
      editor.commands.setTextSelection(atPos)
    }
    const session = startLinkEdit(editor.state, doc.id, doc.id + ':' + (++linkSequence.current))
    linkSession.current = session
    onLink(session.prompt)
  }, [editor, doc.id, onLink])

  useEffect(() => {
    if (!editor) return
    const map = ({ transaction }: { transaction: Transaction }) => {
      if (linkSession.current) linkSession.current = mapLinkEdit(linkSession.current, transaction)
    }
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<LinkPrompt & { nextHref: string | null; nextText?: string }>).detail
      if (!detail || detail.documentId !== doc.id) return
      const session = linkSession.current
      if (!session || session.prompt.requestId !== detail.requestId || restoreLock.current || !editor.isEditable) return
      const tr = linkEditTransaction(editor.state, session, detail.nextHref, detail.nextText)
      linkSession.current = null
      if (!tr) {
        window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '原来的文字已被删除或替换，请重新选择后再设置链接。' }))
        return
      }
      const undoManager = yUndoPluginKey.getState(editor.state)?.undoManager
      undoManager?.stopCapturing()
      editor.view.dispatch(closeHistory(tr))
      editor.view.dispatch(closeHistory(editor.state.tr).setMeta('addToHistory', false))
      undoManager?.stopCapturing()
      editor.view.focus()
    }
    const cancel = (event: Event) => {
      const prompt = (event as CustomEvent<LinkPrompt | null>).detail
      if (!prompt || prompt.requestId === linkSession.current?.prompt.requestId) linkSession.current = null
    }
    editor.on('transaction', map)
    window.addEventListener('mdoc-insert-link', handler)
    window.addEventListener('mdoc-cancel-link', cancel)
    return () => {
      linkSession.current = null
      editor.off('transaction', map)
      window.removeEventListener('mdoc-insert-link', handler)
      window.removeEventListener('mdoc-cancel-link', cancel)
    }
  }, [editor, doc.id])

  /*
   * `Ctrl+K` with text selected asks for a link, by way of the shell.
   *
   * The shell owns the keyboard map and the editor owns the selection, so the key
   * crosses the boundary as an event rather than as a prop. The range is read here,
   * where it is authoritative, and the link prompt is opened through the same
   * `onLink` the toolbar uses — one prompt, two ways in.
   */
  useEffect(() => {
    if (!editor) return
    const openLink = () => {
      rangeSelection()
    }
    window.addEventListener('mdoc-link-selection', openLink)
    return () => window.removeEventListener('mdoc-link-selection', openLink)
  }, [editor, rangeSelection])

  useEffect(() => {
    const handler = () => {
      if (restoreLock.current) return
      if (provider) {
        onSaveStatus('saving')
        if (localDirty.current) void confirmSave.current()
        else onSaveStatus('saved')
        return
      }
      if (editor) persist(editor.getJSON(), true)
    }
    window.addEventListener('mdoc-force-save', handler)
    return () => window.removeEventListener('mdoc-force-save', handler)
  }, [provider, editor, doc.id, token, persist, onSaveStatus])

  function commentSelection() {
    const selection = editor?.state.selection
    if (selection && selection.to > selection.from) onSelection(captureCommentAnchor(editor!.state, selection))
  }

  /**
   * Uploads one image through the shared document upload client and returns
   * the URL it is served from.
   */
  async function putImage(file: File, signal?: AbortSignal): Promise<string> {
    return api.uploadDocumentImage(token, file, signal)
  }

  async function uploadImage(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    if (file.size > MAX_DOCUMENT_IMAGE_BYTES) { window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '图片不能超过 20 MB' })); return }
    try {
      setImageUrl(await putImage(file))
    } catch (error) {
      window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '图片上传失败：' + (error as Error).message }))
    }
  }

  /**
   * Uploads an image dropped or pasted into the editor and inserts it.
   *
   * Returns false for anything that is not an image, so the caller can let ProseMirror
   * handle the event itself — a pasted paragraph of text, a copied spreadsheet cell,
   * a PDF dragged in from the desktop: all of those have their own correct
   * behaviour and none of them is this function's business.
   *
   * Why it exists at all: before this, pasting a screenshot did nothing. The
   * clipboard carries an image as a File with no name, and the editor had no
   * handler, so the browser pasted whatever text alternative the source offered
   * (usually nothing) and the image was silently dropped.
   */
  async function insertImageFile(file: File): Promise<boolean> {
    if (!file.type.startsWith('image/')) return false
    if (file.size > MAX_DOCUMENT_IMAGE_BYTES) {
      window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '图片不能超过 20 MB' }))
      return true
    }
    /*
     * Reserve the spot now, at the position the gesture happened.
     *
     * The image used to be inserted where the caret was *when the upload
     * finished*: typing during a slow upload, or clicking into another paragraph
     * to keep working, moved the picture somewhere the writer never dropped it.
     * The reservation is a decoration (lib/editor/upload-placeholder), so it is
     * remapped through every later edit and never reaches the saved body.
     */
    const instance = mountedEditor.current
    const id = 'upload-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
    const at = instance && !instance.isDestroyed ? instance.state.selection.from : null
    if (instance && !instance.isDestroyed && at !== null) {
      instance.view.dispatch(addUpload(instance.state, {
        id,
        pos: at,
        status: 'uploading',
        name: file.name && file.name !== 'image.png' ? file.name.slice(0, 40) : '',
      }))
    }
    uploads.current.set(id, { file })
    await runUpload(id, uploads.current.get(id) ?? { file })
    return true
  }
  insertImageFileRef.current = insertImageFile

  /**
   * Uploads one reserved image and settles its placeholder.
   *
   * Focus is deliberately left alone: the writer may be typing two paragraphs
   * away, and `focus()` here would move the caret mid-word. The image is dropped
   * at the mapped position instead, and the transaction does not arrive through
   * `setImage` on the current selection.
   *
   * The record, not the File, is the unit of work: an assistant image starts as
   * a lazy loader, and a failed load or PUT leaves the record in place so the
   * in-document 重试 button can finish the job. Nothing reports success until
   * the image node has actually been dispatched.
   */
  async function runUpload(id: string, source: UploadRecord): Promise<UploadOutcome> {
    try {
      let file = source.file
      if (!file) {
        if (!source.load) throw new Error('图片数据已失效，请重新插入。')
        file = await source.load(source.controller?.signal ?? new AbortController().signal)
        /*
         * Checked here and not only at the call site: the assistant source is
         * arbitrary code on the other side of a promise, and a 40 MB file or an
         * HTML document must not reach the upload route or an image node.
         */
        if (!file.type.startsWith('image/')) throw new Error('返回的文件不是图片。')
        if (file.size > MAX_DOCUMENT_IMAGE_BYTES) throw new Error('图片不能超过 20 MB。')
        // Kept so a retry reuses the bytes rather than downloading them again.
        source.file = file
      }
      const named = file.name && file.name !== 'image.png'
        ? file
        : new File([file], 'pasted-' + Date.now() + '.' + (file.type.split('/')[1] || 'png'), { type: file.type })
      // A retry after a rejected insertion must not upload the same bytes twice.
      const url = source.url ?? await putImage(named, source.controller?.signal)
      source.url = url
      const instance = mountedEditor.current
      if (!instance || instance.isDestroyed) return { ok: false, message: '编辑器已关闭，图片未插入。' }
      /*
       * The room may have started syncing while the bytes were in flight. The
       * same rule as insertAssistantContent applies at the moment of writing:
       * a pre-sync write would be merged with the cloud body instead of landing
       * beside it. The placeholder stays, so the writer can retry in the
       * document once the room is ready.
       */
      if (source.assistant) {
        if (mountedEditor.current !== instance) return { ok: false, message: '文档已切换，图片未插入。' }
        const blocked = restoreLock.current
          ? '文档正在恢复版本，图片未插入。'
          : !instance.isEditable
            ? '文档当前不可编辑，图片未插入。'
            : provider?.wsconnected && !provider.synced
              ? '实时协作尚未同步完成，图片未插入。'
              : null
        if (blocked) {
          instance.view.dispatch(failUpload(instance.state, id, blocked))
          return { ok: false, message: blocked }
        }
      }
      const pos = uploadPosition(instance.state, id)
      if (pos === null) {
        // The document was switched or the reservation was removed: the upload
        // still succeeded, so do not lose the file silently.
        const message = '图片已上传，但插入位置已失效，请重新插入。'
        if (source.assistant) return { ok: false, message }
        window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '图片已上传，但文档已切换，请重新插入。链接：' + url }))
        return { ok: false, message }
      }
      const tr = instance.state.tr
      tr.setMeta(uploadPlaceholderKey, { type: 'remove', id })
      tr.insert(pos, instance.schema.nodes.image.create({ src: url, alt: source.alt || null }))
      /*
       * Its own undo step, like a paste: the image comes back out with one
       * Ctrl+Z instead of sharing a step with the typing around it. y-prosemirror
       * owns the manager in a room; local documents get the boundary from the
       * history plugin.
       */
      const undoManager = yUndoPluginKey.getState(instance.state)?.undoManager
      undoManager?.stopCapturing()
      // The assistant leaves the viewport where the writer put it; a paste or
      // drop keeps scrolling to the picture it just created.
      instance.view.dispatch(source.assistant ? tr : tr.scrollIntoView())
      undoManager?.stopCapturing()
      uploads.current.delete(id)
      return { ok: true, url }
    } catch (error) {
      const aborted = source.controller?.signal.aborted === true
      const message = aborted ? '图片插入已取消。' : '图片上传失败：' + ((error as Error).message || '未知错误')
      if (!aborted) {
        const instance = mountedEditor.current
        if (instance && !instance.isDestroyed && uploadPosition(instance.state, id) !== null) {
          instance.view.dispatch(failUpload(instance.state, id, message))
        } else if (!source.assistant) {
          // The legacy paste/drop path has no caller to return an error to.
          window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: message }))
        }
      }
      return { ok: false, message }
    }
  }

  /** Retry handler handed to the decoration plugin. */
  const retryUpload = useCallback((id: string) => {
    const record = uploads.current.get(id)
    if (!record || !editor) return
    /*
     * Re-arm at the placeholder's mapped position, not at the current caret:
     * the writer has probably clicked elsewhere while the upload failed, and a
     * retry must not move the picture to that new spot.
     */
    const pos = uploadPosition(editor.state, id)
    if (pos === null) return
    editor.view.dispatch(addUpload(editor.state, { id, pos, status: 'uploading', name: (record.alt || record.file?.name || '').slice(0, 40) }))
    // Via the ref: `runUpload` closes over the editor created by `useEditor`,
    // which is declared before it. Listing it as a dependency would make the
    // callback unstable on every render for no benefit, and the ref always
    // points at the current definition.
    void runUploadRef.current(id, record)
  }, [editor])
  const runUploadRef = useRef<(id: string, source: UploadRecord) => Promise<UploadOutcome>>(async () => ({ ok: false, message: '图片未上传。' }))
  runUploadRef.current = runUpload
  /*
   * The plugin is created inside `useEditor`, which must not depend on this
   * callback (it would rebuild the editor and drop the document). A ref carries
   * the live handler to the widget instead, so a retry button always calls the
   * current one.
   */
  const retryUploadRef = useRef(retryUpload)
  retryUploadRef.current = retryUpload

  function saveTitle(next: string) {
    const pending = writeTitle(next)
    titleRequest.current = pending
    return pending
  }

  async function writeTitle(next: string): Promise<Doc | null> {
    const clean = normalizeTitle(next).trim()
    titleDirty.current = false
    if (!clean) { setTitle(currentDocument.current.title); return currentDocument.current }
    const origin = titleOrigin.current
    titleWritePending.current = true
    setTitleSaving(true)
    setTitle(clean)
    try {
      // Content autosaves may advance the version, but a different manual
      // rename must be shown to the user rather than overwritten on a retry.
      for (let attempt = 0; attempt < 2; attempt++) {
        const latest = await request<{ document: Doc }>('/documents/' + doc.id, token)
        if (latest.document.titleMode !== 'auto' && (latest.document.title !== origin.title || origin.titleMode === 'auto')) {
          window.dispatchEvent(new CustomEvent('mdoc-updated', { detail: latest.document }))
          throw new Error('标题已在其他地方修改，请确认新名称后重试。')
        }
        try {
          const result = await request<{ document: Doc }>('/documents/' + doc.id, token, { method: 'PUT', body: JSON.stringify({ title: clean, expectedVersion: latest.document.version }) })
          if (live.current) setTitle(result.document.title)
          window.dispatchEvent(new CustomEvent('mdoc-updated', { detail: result.document }))
          return result.document
        } catch (error) {
          if ((error as { status?: number }).status !== 409 || attempt > 0) throw error
        }
      }
    } catch (error) {
      if (live.current) setTitle(currentDocument.current.title)
      window.dispatchEvent(new CustomEvent('mdoc-notice', { detail: '标题保存失败：' + (error as Error).message }))
      return null
    } finally {
      titleWritePending.current = false
      if (live.current) setTitleSaving(false)
    }
    return null
  }

  /*
   * A fresh symbol per editor instance, not per render: the handle is rebuilt
   * every render, so callers need something that only changes on a real
   * replacement. The instance is deliberately not exposed through the handle.
   */
  const editorIdentity = useMemo(() => Symbol('document-editor'), [editor])

  useImperativeHandle(ref, () => ({
    identity: editorIdentity,
    commentDraftAnchor: () => {
      if (!editor) return null
      const draft = commentMarksKey.getState(editor.state)?.draft
      return draft ? captureCommentAnchor(editor.state, draft) : null
    },
    snapshot: () => {
      if (!editor) throw new Error('编辑器正在加载，请稍后重试。')
      const vector = provider && ydoc ? Y.encodeStateVector(ydoc) : undefined
      return {
        documentId: doc.id,
        content: { schemaVersion: 1, doc: editor.getJSON() },
        title: titleDirty.current || titleWritePending.current ? title : currentDocument.current.title,
        stateVector: vector ? btoa(Array.from(vector, (byte) => String.fromCharCode(byte)).join('')) : undefined,
      }
    },
    flushTitle: async () => {
      if (COLLAB_URL && (!provider || !provider.wsconnected || !provider.synced || !ydoc)) throw new Error('等待实时协作同步完成后再恢复。')
      if (titleRequest.current && !await titleRequest.current) throw new Error('标题尚未保存成功，请先处理后再恢复。')
      if (titleDirty.current && !await saveTitle(title)) throw new Error('标题尚未保存成功，请先处理后再恢复。')
    },
    setLocked: (value) => {
      restoreLock.current = value
      setLocked(value)
      if (editor && !editor.isDestroyed) editor.setEditable(!value)
      if (value) window.clearTimeout(statusTimer.current)
    },
    /*
     * Recovery is an edit, so it goes through the editor.
     *
     * Writing the copy straight to the API left the open editor showing the old
     * body: the reload that followed was the only thing that could reveal the
     * text, and for a collaborative room the pending local state could put the
     * old body back on top. Dispatching the replacement as an ordinary document
     * transaction does what typing does - the writer sees it at once, the room
     * broadcasts it, autosave persists it, and the undo stack can take it back.
     */
    restoreBody: async (body) => {
      if (!editor || editor.isDestroyed) throw new Error('编辑器正在加载，请稍后再试。')
      /*
       * A connected room that has not synced yet is about to deliver the cloud
       * copy, and anything dispatched before that arrives is merged with it - the
       * recovered text would land next to the old body instead of replacing it.
       * So the write waits for the first sync, but only while a socket is
       * actually open: offline (no socket), there is nothing to merge with and
       * waiting would just fail the one case recovery matters most for.
       */
      if (provider?.wsconnected && !provider.synced) {
        const synced = await new Promise<boolean>((resolve) => {
          const done = (state: boolean) => { window.clearTimeout(timer); provider.off('sync', done); resolve(state) }
          const timer = window.setTimeout(() => { provider.off('sync', done); resolve(false) }, 8000)
          provider.on('sync', done)
        })
        if (!synced) throw new Error('实时协作同步超时，请稍后重试。')
      }
      if (!editor || editor.isDestroyed) throw new Error('文档已切换，请重新选择恢复。')
      const replacement = editor.schema.nodeFromJSON(body)
      /*
       * Marked dirty before the transaction lands. Without it the footer would
       * claim "saved" for a body that has never left the browser, and the
       * safety copy would be neither written nor cleared.
       */
      localDirty.current = true
      editor.view.dispatch(editor.state.tr.replaceWith(0, editor.state.doc.content.size, replacement.content))
      editor.commands.setTextSelection(1)
      editor.view.focus()
      /*
       * Only a collaborative session needs the confirmation timer: its autosave
       * goes through the room, so the footer has to be read back from the server.
       * Without a room, onUpdate already hands the body to the REST save path,
       * which reports its own status; polling there would never settle.
       */
      if (provider) {
        onSaveStatus('saving')
        window.clearTimeout(statusTimer.current)
        statusTimer.current = window.setTimeout(() => { void confirmPersisted() }, 1000)
      }
    },
    /*
     * Assistant output arrives as blocks, not as a replacement.
     *
     * The insertion point is derived here: immediately after the top-level block
     * that contains the end of the current selection. Inserting after that block
     * rather than replacing anything is deliberate - the selected text is the
     * assistant's prompt, not a range to overwrite.
     *
     * `insertContentAt` is not used: its default behaviour replaces the selected
     * range (and an empty paragraph) in ways that make "insert beside the caret"
     * impossible to express. One `tr.insert` of schema-validated nodes gives the
     * room, the undo stack and autosave exactly the transaction a paste would.
     */
    insertAssistantContent: (content) => {
      const instance = editor
      // A ref-held handle can outlive the document it was built for.
      if (!instance || mountedEditor.current !== instance || instance.isDestroyed) return false
      if (restoreLock.current || !instance.isEditable) return false
      /*
       * An open socket that has not synced yet is still about to deliver the
       * cloud body; a write dispatched now would be merged with it. Offline
       * (no socket) there is nothing to merge with, so the insertion is allowed
       * and autosave catches up.
       */
      if (provider?.wsconnected && !provider.synced) return false
      try {
        const parsed = instance.schema.nodeFromJSON(content?.doc)
        if (parsed.type !== instance.schema.topNodeType || !parsed.content.size) return false
        // Rejects nodes or marks the schema could not have produced.
        parsed.check()
        const { state } = instance
        const boundary = selectionBlockBoundary(state)
        if (!boundary) return false
        /*
         * `canReplace` counts top-level child indexes, not document positions:
         * the helper resolves the boundary back to that index (childCount at the
         * very end) so the slot being written is the one the transaction
         * inserts into.
         */
        if (!state.doc.canReplace(boundary.index, boundary.index, parsed.content)) return false
        const tr = state.tr.insert(boundary.pos, parsed.content)
        /*
         * Its own undo step, like a paste, instead of merging into the typing
         * that preceded it. The shared helper closes the capture window in both
         * engines: y-prosemirror owns the undo manager in a room, and in a local
         * document the history plugin sees the same transaction.
         *
         * No focus() and no scrollIntoView(): the assistant dock keeps the caret
         * and the writer keeps their place, while the insertion lands behind it.
         */
        return dispatchIsolatedEdit(instance, tr)
      } catch {
        // `nodeFromJSON` throws on unknown nodes/marks and `tr.insert` on an
        // unusable position; both are a rejection, never a half-written body.
        return false
      }
    },
    /*
     * Assistant images use the document's own image pipeline, not a second one.
     *
     * The position is reserved before `load` is called, exactly like a pasted
     * screenshot, so the picture lands where the caret was when the assistant
     * was asked - even if the writer keeps typing or the assistant takes a
     * while. The reservation is a decoration that is remapped through every
     * edit, and the actual `image` node is created only after `PUT /uploads`
     * succeeds, so a pending placeholder can never be mistaken for content.
     * The same `uploads` map drives the in-document 重试 button.
     */
    insertAssistantImage: async (load, alt) => {
      const instance = editor
      // A ref-held handle can outlive the document (or editor) it was built for.
      if (!instance || mountedEditor.current !== instance || instance.isDestroyed) {
        throw new Error('编辑器正在加载，请稍后再试。')
      }
      if (restoreLock.current || !instance.isEditable) throw new Error('文档当前不可编辑，无法插入图片。')
      // Same pre-sync rule as insertAssistantContent: a write now would merge
      // with the cloud body the room is about to deliver.
      if (provider?.wsconnected && !provider.synced) throw new Error('实时协作尚未同步完成，请稍后重试。')
      const boundary = selectionBlockBoundary(instance.state)
      if (!boundary) throw new Error('无法确定图片的插入位置。')
      // Reject an impossible slot before downloading anything. A probe node is
      // enough: the image's attributes do not affect where it may sit.
      const probe = instance.schema.nodes.image.create({ src: '' })
      if (!instance.state.doc.canReplace(boundary.index, boundary.index, Fragment.from(probe))) throw new Error('此处无法插入图片。')

      const id = 'upload-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8)
      const text = typeof alt === 'string' ? alt.trim() : ''
      /*
       * One dispatch, before the first await. `addUpload` only sets plugin meta,
       * so it changes no text and does not move the selection; from here on the
       * placeholder travels with the surrounding text through every later
       * transaction, including other people's.
       */
      instance.view.dispatch(addUpload(instance.state, {
        id,
        pos: boundary.pos,
        status: 'uploading',
        name: text.slice(0, 40),
      }))
      const record: UploadRecord = {
        load,
        alt: text,
        assistant: true,
        // Aborted by abortAssistantUploads when this editor instance goes away.
        controller: new AbortController(),
      }
      uploads.current.set(id, record)
      // Resolves only after the image node has actually been inserted; a failed
      // load or PUT rejects with the specific Chinese reason below.
      const outcome = await runUploadRef.current(id, record)
      if (!outcome.ok) throw new Error(outcome.message)
    },
  }))

  // The bubble only offers 改写 when there is something capturable right now;
  // useEditor re-renders on each transaction, so this tracks the live selection.
  const canCaptureRewrite =
    Boolean(rewriteSettings) &&
    Boolean(editor) &&
    editor!.isEditable &&
    !restoreLock.current &&
    captureWritingSelection(editor!.state) !== null

  return <>
    <EditorToolbar
      editor={editor}
      onInteract={() => setBubbleAnchor(null)}
      actions={{
        onLink: rangeSelection,
        onImage: () => setImagePrompt(true),
        onFind: openFind,
        onOutline: () => setNavigationPanel('outline'),
        onComment: () => { commentSelection(); window.dispatchEvent(new Event('mdoc-open-comments')) },
        onAskAssistant: askAssistant,
      }}
    />
    <div
      className="paper"
      /*
       * Clicking the blank paper below the last paragraph continues writing.
       *
       * The canvas has `min-height:45vh` but the paper keeps ~100px of padding
       * under it, and that band looked like part of the page while doing
       * nothing — the click landed on a div and no caret appeared, so a writer
       * who wanted to add a line at the end had to aim at the last line of text.
       * Now the blank area below the text is a place to write.
       *
       * Only a click that is not on the text, the title or a control qualifies:
       * the editor handles its own clicks (including a click under the last
       * block, which ProseMirror already resolves), and a link, checkbox or
       * button inside the body keeps its own behaviour.
       */
      onMouseDown={(event) => {
        if (!editor || !editor.isEditable) return
        const target = event.target as HTMLElement | null
        if (!target || target.closest('.tiptap-content, .document-heading, input, textarea, button, a, label')) return
        // Right and middle click belong to the context menu, not to the caret.
        if (event.button !== 0) return
        event.preventDefault()
        if (ensureTrailingParagraph(editor)) return
        editor.chain().focus('end').run()
      }}
    >
      <div className="document-heading">
        <div className="document-title-row">
          <span className="theme-decoration document-title-art" aria-hidden="true"><ArtIcon name="notebook" fallback={<FileText size={40} />} /></span>
          <div className="document-title-field">
          <div className="document-title-measure" aria-hidden="true"><span className="document-title-text">{title || '\u200b'}</span></div>
          <textarea
          ref={titleField}
          aria-label="文档标题"
          rows={1}
          wrap="soft"
          disabled={titleSaving || locked}
          maxLength={500}
          title={doc.titleMode === 'auto' ? '根据正文自动命名；手动修改后固定名称' : '修改文档标题'}
          value={title}
          onFocus={(event) => { titleEditing.current = true; titleOrigin.current = currentDocument.current; titleDirty.current = false; if (doc.titleMode === 'auto' && title === '未命名文档') event.currentTarget.select() }}
          onChange={(event) => { titleDirty.current = true; setTitle(event.currentTarget.value) }}
          onPaste={(event) => {
            const text = event.clipboardData.getData('text/plain')
            if (normalizeTitle(text) !== text && insertTitleText(event.currentTarget, text)) event.preventDefault()
          }}
          onCompositionStart={() => titleIme.current.start()}
          onCompositionEnd={() => titleIme.current.end()}
          onBlur={(event) => { titleEditing.current = false; if (titleDirty.current) void saveTitle(event.target.value); else setTitle(currentDocument.current.title) }}
          onKeyDown={(event) => {
            /*
             * Enter means "I have finished the title" — but only after the input
             * method has finished it. The first Enter a Chinese writer presses
             * confirms a candidate; this handler used to blur the field on it,
             * so a title being composed was committed half-written and the caret
             * left before the last character arrived.
             */
            if (event.nativeEvent.isComposing || titleIme.current.blocked(event.nativeEvent)) return
            if (event.key === 'Enter') {
              event.preventDefault()
              titleEditing.current = false
              if (titleDirty.current) void saveTitle(event.currentTarget.value)
              /*
               * Land in the body instead of nowhere.
               *
               * Blurring alone left focus on <body>: the next keystroke went to
               * no one, and the writer had to click into the text before
               * continuing. Enter on the title is the documented way to start
               * writing the document, so it now places the caret at the start of
               * the first block.
               */
              editor?.chain().focus('start').run()
              return
            }
            if (event.key === 'Escape') {
              titleDirty.current = false
              setTitle(currentDocument.current.title)
              event.currentTarget.blur()
            }
          }}
          /></div>
        </div>
        <div className="doc-meta"><DocumentCreatedTime doc={doc} /><span>最后编辑于 {formatDate(doc.updatedAt) || '刚刚'}</span>{doc.titleMode === 'auto' && <span className="title-mode-hint">根据正文自动命名，可直接修改</span>}</div>
      </div>
      <EditorContent editor={editor} />
    </div>
    <SlashMenu editor={editor} anchor={slash} query={slash?.query || ''} range={slash?.range || null} onClose={() => setSlash(null)} onImage={() => setImagePrompt(true)} />
    {editor && <BlockHandle
      editor={editor}
      anchor={blockAnchor.anchor}
      pin={blockAnchor.pin}
      refresh={blockAnchor.refresh}
      editable={editor.isEditable}
    />}
    <TableMenu editor={editor} table={tableGeometry} />
    <ImageToolbar editor={editor} image={imageGeometry} onViewImage={openImagePreview} />
    {previewImage && <ImageViewer
      src={previewImage.src}
      alt={previewImage.alt}
      onClose={closeImagePreview}
      actions={askAboutPreviewImage ? [{ label: '用这张图问 AI', run: askAboutPreviewImage }] : undefined}
    />}
    <BubbleToolbar
      editor={editor}
      /* The dialog covers the bubble's anchor; keeping the bar mounted under a
         modal would leave a focusable, invisible toolbar behind it. */
      anchor={rewriteSession ? null : bubbleAnchor}
      onLink={() => rangeSelection()}
      onComment={() => { commentSelection(); window.dispatchEvent(new Event('mdoc-open-comments')) }}
      onAskAssistant={askAssistant}
      onRewrite={canCaptureRewrite ? openRewrite : undefined}
    />
    <LinkPopover
      editor={editor}
      hidden={Boolean(bubbleAnchor || rewriteSession)}
      onEdit={(from) => rangeSelection(from)}
    />
    {imagePrompt && <Dialog
      title="插入图片"
      description="粘贴图片地址，或上传本地图片（20 MB 以内）。"
      confirmLabel="插入"
      onConfirm={() => {
        const clean = safeDocumentImageSource(imageUrl.trim())
        if (!clean) {
          setImageUrlError('请输入有效的 http/https 或本站图片地址')
          return
        }
        editor?.chain().focus().setImage({ src: clean }).run()
        setImageUrl('')
        setImageUrlError('')
        setBubbleAnchor(null)
        setImagePrompt(false)
      }}
      onClose={() => { setImageUrlError(''); setImagePrompt(false) }}
    >
      <div className="dialog-field">
        <label htmlFor="image-url">图片地址</label>
        <div className="image-insert-row">
          <input
            id="image-url"
            autoFocus
            placeholder="https://example.com/image.png"
            value={imageUrl}
            onChange={(event) => { setImageUrl(event.target.value); setImageUrlError('') }}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              event.preventDefault()
              const clean = safeDocumentImageSource(imageUrl.trim())
              if (!clean) {
                setImageUrlError('请输入有效的 http/https 或本站图片地址')
                return
              }
              editor?.chain().focus().setImage({ src: clean }).run()
              setImageUrl('')
              setImageUrlError('')
              setBubbleAnchor(null)
              setImagePrompt(false)
            }}
          />
          <label className="image-upload-btn secondary-btn">上传<input type="file" accept="image/png,image/jpeg,image/gif,image/webp" className="visually-hidden" onChange={(event) => void uploadImage(event)} /></label>
        </div>
        {imageUrlError && <p className="dialog-error" role="alert">{imageUrlError}</p>}
      </div>
    </Dialog>}
    {navigationPanel === 'find' && <FindReplace editor={editor} searchInput={findField} onClose={() => setNavigationPanel(null)} />}
    {navigationPanel === 'outline' && <OutlinePanel editor={editor} onClose={() => setNavigationPanel(null)} />}
    <div className="editor-footer">
      <span className="footer-count">字数 <span className="footer-count-value">{words}</span></span>
      <span className="meta-divider" />
      <span className={'footer-save ' + saveStatus}>{saveStatus === 'saved' && <Check className="theme-decoration footer-save-icon" size={14} aria-hidden="true" />}{saveStatus === 'saving' ? '正在保存…' : saveStatus === 'error' ? '保存失败' : '已保存'}</span>
      <span className="footer-spacer" />
      <span className="footer-hint">{provider
        ? <>实时协作已开启 <span className="footer-hint-divider">·</span> <kbd>Ctrl/⌘+S</kbd> 强制保存</>
        : <><kbd>Ctrl/⌘+S</kbd> 保存 <span className="footer-hint-divider">·</span> <kbd>Ctrl/⌘+Shift+E</kbd> 导出 Markdown</>}</span>
    </div>
    {/* Portal: the dialog must escape the paper's overflow/transform ancestors,
        while still belonging to the live editor that opened it. */}
    {rewriteSession && rewriteSession.docId === doc.id && rewriteSession.editor === editor && createPortal(
      <Dialog title="改写选段" onClose={closeRewrite}>
        <AiWritingRewrite
          source={rewriteSession.source}
          settings={rewriteSession.settings}
          targetChanged={rewriteStale}
          onApply={applyRewrite}
          onClose={closeRewrite}
        />
      </Dialog>,
      document.body,
    )}
  </>
})

export default DocumentEditor
