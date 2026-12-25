import { useEffect, useId, useRef, useState } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import {
  AlertCircle, BookOpen, Check, FileText, Globe, Image as ImageIcon, Loader2, MessageCircle, Paperclip,
  Plus, Sparkles, X,
} from 'lucide-react'
import type { AiMode } from '../../lib/ai/types'
import { formatFileSize } from '../../lib/format'
import ArtIcon from '../ui/ArtIcon'
import Popover from '../ui/Popover'

export type AiComposerAttachment = {
  key: string
  name: string
  size: number
  uploading?: boolean
  error?: string
  /** Caller can open the area picker for this attachment. */
  canSelectArea?: boolean
  /** The attachment is already cropped to a painted selection. */
  hasSelectedArea?: boolean
  /** Caller can open the read-only table preview for this attachment. */
  canPreview?: boolean
}

export type AiEditReference = {
  /** Image URL or data URL used for the thumbnail. */
  display: string
  name: string
  /** True when the reference includes a painted selection instead of the whole image. */
  selectedArea?: boolean
}

export type AiToolsComposerProps = {
  disabled: boolean
  toolsAvailable: boolean
  imageEditAvailable: boolean
  /** Overrides the attach gate; image editing can accept raster input without tools. */
  canAttach?: boolean
  /** Overrides the search gate; search is never offered in image mode. */
  canWebSearch?: boolean
  accept?: string
  webSearch: boolean
  onWebSearchChange: (next: boolean) => void
  /** Off by default; study answers are text-only, so callers omit it in image mode. */
  studyMode?: boolean
  onStudyModeChange?: (next: boolean) => void
  /** Caller-owned capability gate; the study row is disabled when false. */
  canStudy?: boolean
  onChoose: (files: File[]) => void
  attachments: readonly AiComposerAttachment[]
  onRemove: (key: string) => void
  onSelectAttachmentArea?: (key: string) => void
  onClearAttachmentArea?: (key: string) => void
  onPreviewAttachment?: (key: string) => void
  editReference?: AiEditReference
  onRemoveEditReference?: () => void
  /** Current composer mode. Omitted by callers that still own mode selection. */
  mode?: AiMode
  onModeChange?: (mode: AiMode) => void
  /** Image generation/editing is available in this session. */
  imageModeAvailable?: boolean
  /** Manual text (chat) and automatic routing are available. */
  textAvailable?: boolean
  /** Use writing instructions for the next accepted text turn only. */
  writingMode?: boolean
  onWritingModeChange?: (next: boolean) => void
  /** Open the caller-owned workspace document reference picker. */
  onChooseDocuments?: () => void
  canChooseDocuments?: boolean
  /** Open the caller-owned personal AI file library picker. */
  onChooseLibraryFiles?: () => void
  canChooseLibraryFiles?: boolean
  /** The open modal dialog; a popover inside it must portal into that dialog. */
  portalContainer?: HTMLElement | null
  /** The textarea, rendered above the control row. */
  children?: ReactNode
  /** Inline control rendered directly to the right of the + trigger (e.g. model picker). */
  afterPlus?: ReactNode
  /** Right-hand composer controls (send, stop, voice...). */
  actions?: ReactNode
}

const FILE_ACCEPT = [
  '.png', '.jpg', '.jpeg', '.webp', '.pdf', '.txt', '.md', '.csv', '.json', '.docx', '.pptx', '.xlsx',
  'image/png', 'image/jpeg', 'image/webp', 'application/pdf', 'text/plain', 'text/markdown', 'text/csv',
  'application/json',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
].join(',')

const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g

/**
 * The attachment, mode and search controls for the assistant compose bar.
 *
 * The controls are collapsed behind one plus trigger so the default surface is
 * just the textarea. Everything stays presentational: uploads, capability
 * checks and image-edit state belong to the caller. It owns only the disclosure
 * state and the hidden file input, which resets after every choice so choosing
 * the same file twice still emits a change.
 */
export default function AiToolsComposer({
  disabled,
  toolsAvailable,
  imageEditAvailable,
  canAttach,
  canWebSearch,
  accept,
  webSearch,
  onWebSearchChange,
  studyMode = false,
  onStudyModeChange,
  canStudy = false,
  onChoose,
  attachments,
  onRemove,
  onSelectAttachmentArea,
  onClearAttachmentArea,
  onPreviewAttachment,
  editReference,
  onRemoveEditReference,
  mode = 'auto',
  onModeChange,
  imageModeAvailable = false,
  textAvailable = true,
  writingMode = false,
  onWritingModeChange,
  onChooseDocuments,
  canChooseDocuments = false,
  onChooseLibraryFiles,
  canChooseLibraryFiles = false,
  portalContainer = null,
  children,
  afterPlus,
  actions,
}: AiToolsComposerProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const plusRef = useRef<HTMLButtonElement | null>(null)
  const [toolsOpen, setToolsOpen] = useState(false)
  const inputId = useId()
  const limitId = useId()
  const menuId = useId()
  const attachAllowed = canAttach ?? toolsAvailable
  const searchAllowed = canWebSearch ?? toolsAvailable
  const attachDisabled = disabled || !attachAllowed
  const searchDisabled = disabled || !searchAllowed
  const imageUnavailable = disabled || !imageModeAvailable || !onModeChange
  const textUnavailable = disabled || !textAvailable || !onModeChange
  const studyUnavailable = disabled || !canStudy || !onStudyModeChange
  const visibleAttachments = attachments.slice(0, 4)
  // Study answers are text-only, so the preference is kept but only counts as
  // active while the study capability is actually offered in this mode.
  const studyActive = studyMode && canStudy && mode !== 'image'
  const hasActiveTools = mode !== 'auto' || webSearch || studyActive || writingMode
  /*
   * Resolve the portal target when the menu opens, from this component's own
   * trigger ref. The caller passes `dialogRef.current` while rendering, which is
   * null on the first render and never refreshes when only this child re-renders
   * (opening the menu), so the menu used to portal to <body> behind the modal
   * <dialog> where it is inert. Reading closest('dialog') here is current at the
   * open render; a supplied container still wins.
   */
  const resolvedPortalContainer = toolsOpen
    ? portalContainer ?? plusRef.current?.closest('dialog') ?? null
    : portalContainer

  useEffect(() => {
    if (disabled) setToolsOpen(false)
  }, [disabled])

  const handleChoose = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.currentTarget
    const files = Array.from(input.files ?? [])
    input.value = ''
    if (files.length) onChoose(files)
  }

  const openFilePicker = () => {
    setToolsOpen(false)
    fileInputRef.current?.click()
  }

  const openDocumentPicker = () => {
    setToolsOpen(false)
    onChooseDocuments?.()
  }

  const chooseMode = (next: AiMode) => {
    setToolsOpen(false)
    onModeChange?.(next)
  }

  return <div className="ai-input-shell ai-input-card">
    <input
      ref={fileInputRef}
      id={inputId}
      className="ai-file-input"
      type="file"
      accept={accept ?? FILE_ACCEPT}
      multiple
      hidden
      tabIndex={-1}
      disabled={attachDisabled}
      onChange={handleChoose}
    />
    <span className="visually-hidden" id={limitId}>最多 4 个附件，单个不超过 8 MiB</span>

    {editReference && <div className="ai-edit-reference">
      {editReference.display
        ? <img
          className="ai-edit-reference-image"
          src={editReference.display}
          alt=""
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
        />
        : <span className="ai-edit-reference-placeholder" aria-hidden="true"><ImageIcon size={15} /></span>}
      <span className="ai-edit-reference-copy">
        <b>{editReference.selectedArea ? '局部编辑参考图' : '编辑参考图'}</b>
        <small title={safeName(editReference.name)}>{safeName(editReference.name)}</small>
        {!imageEditAvailable && <small className="ai-edit-reference-note">图片编辑当前不可用</small>}
      </span>
      {onRemoveEditReference && <button
        type="button"
        className="ai-edit-reference-remove"
        aria-label={'移除参考图「' + safeName(editReference.name) + '」'}
        title="移除参考图"
        disabled={disabled}
        onClick={onRemoveEditReference}
      >
        <X size={13} aria-hidden="true" />
      </button>}
    </div>}

    {visibleAttachments.length > 0 && <ul className="ai-attachments" aria-label="已选附件">
      {visibleAttachments.map((attachment) => {
        const name = safeName(attachment.name)
        const error = cleanText(attachment.error || '').slice(0, 200)
        const uploading = attachment.uploading === true
        const statusKind = uploading ? 'uploading' : error ? 'error' : 'ready'
        const statusText = uploading ? '上传中…' : error || '已就绪'
        const ready = statusKind === 'ready'
        const canPickArea = ready && attachment.canSelectArea === true
        const hasSelectedArea = ready && attachment.hasSelectedArea === true
        const selectArea = canPickArea && onSelectAttachmentArea ? onSelectAttachmentArea : undefined
        const clearArea = hasSelectedArea && onClearAttachmentArea ? onClearAttachmentArea : undefined
        const preview = ready && attachment.canPreview === true && onPreviewAttachment
          ? onPreviewAttachment
          : undefined
        return <li
          key={attachment.key}
          className={'ai-attachment is-' + statusKind}
          aria-busy={uploading || undefined}
        >
          <FileText className="ai-attachment-icon" size={15} aria-hidden="true" />
          <span className="ai-attachment-copy">
            <span className="ai-attachment-name" title={name}>{name}</span>
            <span className="ai-attachment-meta">
              <span className="ai-attachment-size">{formatFileSize(attachment.size)}</span>
              <span
                className={'ai-attachment-status is-' + statusKind}
                role={statusKind === 'error' ? 'alert' : undefined}
              >
                {statusKind === 'uploading' && <Loader2 size={12} className="motion-breathe" aria-hidden="true" />}
                {statusKind === 'error' && <AlertCircle size={12} aria-hidden="true" />}
                {statusKind === 'ready' && <Check size={12} aria-hidden="true" />}
                <span>{statusText}</span>
              </span>
            </span>
            {(selectArea || clearArea || preview) && <span className="ai-attachment-actions">
              {selectArea && <button
                type="button"
                className="ai-attachment-action"
                aria-label={(hasSelectedArea ? '重新圈选' : '圈选编辑') + '「' + name + '」'}
                disabled={disabled}
                onClick={() => selectArea(attachment.key)}
              >
                {hasSelectedArea ? '重新圈选' : '圈选编辑'}
              </button>}
              {clearArea && <button
                type="button"
                className="ai-attachment-action"
                aria-label={'清除选区「' + name + '」'}
                disabled={disabled}
                onClick={() => clearArea(attachment.key)}
              >
                清除选区
              </button>}
              {preview && <button
                type="button"
                className="ai-attachment-action"
                aria-label={'预览表格「' + name + '」'}
                disabled={disabled}
                onClick={() => preview(attachment.key)}
              >
                预览表格
              </button>}
            </span>}
          </span>
          <button
            type="button"
            className="ai-attachment-remove"
            aria-label={'移除附件「' + name + '」'}
            title="移除附件"
            disabled={disabled}
            onClick={() => onRemove(attachment.key)}
          >
            <X size={13} aria-hidden="true" />
          </button>
        </li>
      })}
    </ul>}

    {children}

    <div className="ai-composer-controls">
      <div className="ai-composer-controls-left">
        <div className="ai-tools-anchor">
          <button
            ref={plusRef}
            type="button"
            className={'ai-composer-plus' + (toolsOpen ? ' is-open' : '')}
            aria-label="添加工具"
            aria-haspopup="menu"
            aria-expanded={toolsOpen}
            aria-controls={menuId}
            title="添加工具"
            disabled={disabled}
            onClick={(event) => {
              // Some browsers do not focus a button on tap; focus it explicitly so
              // the menu's focus return has a real anchor and Escape reaches it.
              if (!toolsOpen) event.currentTarget.focus({ preventScroll: true })
              setToolsOpen((open) => !open)
            }}
          >
            <Plus size={18} aria-hidden="true" />
          </button>
          <Popover
            open={toolsOpen}
            onClose={() => setToolsOpen(false)}
            align="left"
            className="ai-composer-tool-menu"
            label="添加工具"
            id={menuId}
            portalContainer={resolvedPortalContainer}
          >
            <button
              type="button"
              className="ai-composer-tool-row"
              role="menuitem"
              aria-label="添加附件"
              aria-controls={inputId}
              aria-describedby={attachAllowed ? limitId : undefined}
              disabled={attachDisabled}
              onClick={openFilePicker}
            >
              <span className="ai-composer-tool-icon" aria-hidden="true"><ArtIcon name="paperclip" fallback={<Paperclip size={15} />} /></span>
              <span className="ai-composer-tool-copy">
                <span className="ai-composer-tool-label">添加照片和文件</span>
                <small className="ai-composer-tool-hint">图片、PDF 与文档</small>
              </span>
            </button>

            <button
              type="button"
              className="ai-composer-tool-row"
              role="menuitem"
              aria-label="从附件库添加"
              disabled={disabled || !canChooseLibraryFiles || !onChooseLibraryFiles}
              onClick={() => {
                setToolsOpen(false)
                onChooseLibraryFiles?.()
              }}
            >
              <span className="ai-composer-tool-icon" aria-hidden="true">
                <ArtIcon name="document" fallback={<FileText size={15} />} />
              </span>
              <span className="ai-composer-tool-copy">
                <span className="ai-composer-tool-label">从附件库添加</span>
                <small className="ai-composer-tool-hint">添加已保存的个人文件</small>
              </span>
            </button>

            <button
              type="button"
              className="ai-composer-tool-row"
              role="menuitem"
              aria-label="从文档库引用"
              disabled={disabled || !canChooseDocuments || !onChooseDocuments}
              onClick={openDocumentPicker}
            >
              <span className="ai-composer-tool-icon" aria-hidden="true">
                <ArtIcon name="document" fallback={<FileText size={15} />} />
              </span>
              <span className="ai-composer-tool-copy">
                <span className="ai-composer-tool-label">从文档库引用</span>
                <small className="ai-composer-tool-hint">引用工作区文档内容</small>
              </span>
            </button>

            <button
              type="button"
              className="ai-composer-tool-row"
              role="menuitemcheckbox"
              aria-checked={writingMode}
              aria-label="写作稿件"
              disabled={textUnavailable || studyActive || !onWritingModeChange}
              onClick={() => {
                setToolsOpen(false)
                onWritingModeChange?.(!writingMode)
              }}
            >
              <span className="ai-composer-tool-icon" aria-hidden="true">
                <ArtIcon name="notebook" fallback={<FileText size={15} />} />
              </span>
              <span className="ai-composer-tool-copy">
                <span className="ai-composer-tool-label">写作稿件</span>
                <small className="ai-composer-tool-hint">让下一条文字回答成为可编辑稿件</small>
              </span>
              {writingMode && <Check className="ai-composer-tool-check" size={14} aria-hidden="true" />}
            </button>

            <button
              type="button"
              className="ai-composer-tool-row"
              role="menuitemradio"
              aria-checked={mode === 'image'}
              aria-label="创建图像"
              disabled={imageUnavailable}
              onClick={() => chooseMode('image')}
            >
              <span className="ai-composer-tool-icon" aria-hidden="true">
                <ArtIcon name="ai-create-image" fallback={<ImageIcon size={15} />} />
              </span>
              <span className="ai-composer-tool-copy">
                <span className="ai-composer-tool-label">创建图像</span>
                <small className="ai-composer-tool-hint">切到图片模式</small>
              </span>
              {mode === 'image' && <Check className="ai-composer-tool-check" size={14} aria-hidden="true" />}
            </button>

            <button
              type="button"
              className="ai-composer-tool-row"
              role="menuitemcheckbox"
              aria-checked={webSearch}
              aria-label="联网搜索"
              disabled={searchDisabled}
              onClick={() => {
                setToolsOpen(false)
                onWebSearchChange(!webSearch)
              }}
            >
              <span className="ai-composer-tool-icon" aria-hidden="true">
                <ArtIcon name="web-globe" fallback={<Globe size={15} />} />
              </span>
              <span className="ai-composer-tool-copy">
                <span className="ai-composer-tool-label">联网搜索</span>
                <small className="ai-composer-tool-hint">查找并引用网页</small>
              </span>
              {webSearch && <Check className="ai-composer-tool-check" size={14} aria-hidden="true" />}
            </button>

            <button
              type="button"
              className="ai-composer-tool-row"
              role="menuitemcheckbox"
              aria-checked={studyActive}
              aria-label="学习模式"
              disabled={studyUnavailable}
              onClick={() => {
                setToolsOpen(false)
                onStudyModeChange?.(!studyMode)
              }}
            >
              <span className="ai-composer-tool-icon" aria-hidden="true">
                <ArtIcon name="notebook" fallback={<BookOpen size={15} />} />
              </span>
              <span className="ai-composer-tool-copy">
                <span className="ai-composer-tool-label">学习模式</span>
                <small className="ai-composer-tool-hint">按主题分步讲解</small>
              </span>
              {studyActive && <Check className="ai-composer-tool-check" size={14} aria-hidden="true" />}
            </button>

            <button
              type="button"
              className="ai-composer-tool-row"
              role="menuitemradio"
              aria-checked={mode === 'chat'}
              aria-label="只对话"
              disabled={textUnavailable}
              onClick={() => chooseMode('chat')}
            >
              <span className="ai-composer-tool-icon" aria-hidden="true">
                <ArtIcon name="comment" fallback={<MessageCircle size={15} />} />
              </span>
              <span className="ai-composer-tool-copy">
                <span className="ai-composer-tool-label">只对话</span>
                <small className="ai-composer-tool-hint">用文字回答</small>
              </span>
              {mode === 'chat' && <Check className="ai-composer-tool-check" size={14} aria-hidden="true" />}
            </button>

            <button
              type="button"
              className="ai-composer-tool-row"
              role="menuitemradio"
              aria-checked={mode === 'auto'}
              aria-label="自动判断"
              disabled={textUnavailable}
              onClick={() => chooseMode('auto')}
            >
              <span className="ai-composer-tool-icon" aria-hidden="true">
                <ArtIcon name="brand-spark" fallback={<Sparkles size={15} />} />
              </span>
              <span className="ai-composer-tool-copy">
                <span className="ai-composer-tool-label">自动判断</span>
                <small className="ai-composer-tool-hint">按需要选用工具</small>
              </span>
              {mode === 'auto' && <Check className="ai-composer-tool-check" size={14} aria-hidden="true" />}
            </button>
          </Popover>
        </div>
        {afterPlus}

        {hasActiveTools && <div className="ai-composer-active-tools" role="group" aria-label="正在使用的工具">
          {mode === 'image' && <button
            type="button"
            className="ai-composer-active-tool"
            aria-label="退出图片模式，切回自动判断"
            title="切回自动判断"
            disabled={disabled || !onModeChange}
            onClick={() => chooseMode('auto')}
          >
            <ArtIcon name="ai-create-image" fallback={<ImageIcon size={13} aria-hidden="true" />} />
            <span>创建图像</span>
            <X size={12} aria-hidden="true" />
          </button>}
          {webSearch && <button
            type="button"
            className="ai-composer-active-tool"
            aria-label="关闭联网搜索"
            title="关闭联网搜索"
            disabled={disabled}
            onClick={() => onWebSearchChange(false)}
          >
            <ArtIcon name="web-globe" fallback={<Globe size={13} aria-hidden="true" />} />
            <span>联网搜索</span>
            <X size={12} aria-hidden="true" />
          </button>}
          {studyActive && <button
            type="button"
            className="ai-composer-active-tool"
            aria-label="关闭学习模式"
            title="关闭学习模式"
            disabled={disabled || !onStudyModeChange}
            onClick={() => onStudyModeChange?.(false)}
          >
            <ArtIcon name="notebook" fallback={<BookOpen size={13} aria-hidden="true" />} />
            <span>学习模式</span>
            <X size={12} aria-hidden="true" />
          </button>}
          {writingMode && <button
            type="button"
            className="ai-composer-active-tool ai-composer-writing-tool"
            aria-label="关闭写作稿件模式"
            title="关闭写作稿件模式"
            disabled={disabled || !onWritingModeChange}
            onClick={() => onWritingModeChange?.(false)}
          >
            <ArtIcon name="notebook" fallback={<FileText size={13} aria-hidden="true" />} />
            <span>写作稿件</span>
            <X size={12} aria-hidden="true" />
          </button>}
          {mode === 'chat' && <button
            type="button"
            className="ai-composer-active-tool"
            aria-label="退出只对话，切回自动判断"
            title="切回自动判断"
            disabled={disabled || !onModeChange}
            onClick={() => chooseMode('auto')}
          >
            <ArtIcon name="comment" fallback={<MessageCircle size={13} aria-hidden="true" />} />
            <span>只对话</span>
            <X size={12} aria-hidden="true" />
          </button>}
        </div>}
      </div>
      <div className="ai-composer-actions">{actions}</div>
    </div>
  </div>
}

function cleanText(value: string): string {
  return value.replace(UNSAFE_TEXT, ' ').replace(/\s+/g, ' ').trim()
}

function safeName(value: string): string {
  return cleanText(value).slice(0, 120) || '未命名附件'
}

