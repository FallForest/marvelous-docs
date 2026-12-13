import { forwardRef, useCallback, useEffect, useId, useImperativeHandle, useRef, useState } from 'react';
import AiWritingBody, { type AiWritingBodyHandle } from './AiWritingBody';
import {
  appendWritingDraftVersion, draftTitle, normalizeWritingDraftHistory, sameWritingDraft,
  sanitizeWritingContent, type AiWritingDraft,
} from '../../lib/ai/writing-draft';
import type { AiWritingRewriteSettings } from '../../lib/ai/writing-rewrite';
import type { AiChatSaveState } from '../../lib/ai/types';
import type { DocJson } from '../../lib/types';
import { api } from '../../lib/endpoints';
import { newAiId } from '../../lib/ai/history';
import { downloadTextFile, prepareExportHtml } from '../../lib/export/download';
import { createFocusReturn } from '../../lib/focus';
import { formatDate } from '../../lib/format';
import DocumentVersionChanges from '../panels/DocumentVersionChanges';
import Select from '../ui/Select';
import '../../styles/ai-writing.css';

export interface AiWritingDialogHandle {
  flush: () => boolean;
  dismiss: () => boolean;
}

interface AiWritingDialogProps {
  token: string;
  markdown: string;
  initial?: AiWritingDraft;
  rewriteSettings?: AiWritingRewriteSettings;
  onDismiss: () => void;
  onSaveToLibrary: (draft: AiWritingDraft) => Promise<void>;
  onInsertIntoDocument?: (content: DocJson) => Promise<void>;
  insertDocumentTitle?: string;
  /** Persists the draft into the conversation; false means it could not be queued. */
  onDraftChange: (draft: AiWritingDraft) => boolean;
  /** Selected excerpts stay in the open assistant session instead of the chat record. */
  draftScope?: 'conversation' | 'selection';
  chatSaveState: AiChatSaveState;
  temporary: boolean;
  /** Re-queues the last conversation save after it failed. */
  onRetryChatSave: () => void;
  panel?: boolean;
  onTogglePanel?: () => void;
}

/** How long typing must settle before the draft is pushed into the conversation. */
const DRAFT_SAVE_DELAY_MS = 500;

/** Shown when the conversation refuses a draft so the editor stays open. */
const DRAFT_REJECTED_NOTICE = '稿件暂未保存到对话，请稍后重试（本次修改仍保留在编辑器中）';

const fileNameFor = (title: string) =>
  `${title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || '稿件'}.html`;

const ignorePreviewEmpty = () => {};

const AiWritingDialog = forwardRef<AiWritingDialogHandle, AiWritingDialogProps>(function AiWritingDialog({
  token,
  markdown,
  initial,
  rewriteSettings,
  onDismiss,
  onSaveToLibrary,
  onInsertIntoDocument,
  insertDocumentTitle,
  onDraftChange,
  draftScope = 'conversation',
  chatSaveState,
  temporary,
  onRetryChatSave,
  panel = false,
  onTogglePanel,
}, forwardedRef) {
  const initialContent = initial?.content;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleRef = useRef<HTMLInputElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const historyButtonRef = useRef<HTMLButtonElement | null>(null);
  const bodyRef = useRef<AiWritingBodyHandle | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  // The HTML download talks to its own endpoint, so it gets its own controller:
  // closing mid-render must not disturb the draft's initial Markdown load.
  const downloadAbortRef = useRef<AbortController | null>(null);
  const downloadingRef = useRef(false);
  const savingRef = useRef(false);
  const headingId = useId();
  const panelRef = useRef(panel);

  const [title, setTitle] = useState(() => initial?.title ?? draftTitle(markdown));
  const [doc, setDoc] = useState<DocJson | null>(() =>
    initialContent ? sanitizeWritingContent(initialContent) : null,
  );
  const [loading, setLoading] = useState(!initialContent);
  const [error, setError] = useState<string | null>(null);
  const [empty, setEmpty] = useState(false);
  const [notice, setNotice] = useState('');
  const [action, setAction] = useState<'save' | 'insert' | null>(null);
  const saving = action !== null;
  const [downloading, setDownloading] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const [edited, setEdited] = useState(false);
  const [draftPending, setDraftPending] = useState(false);
  const [draftRejected, setDraftRejected] = useState(false);
  const [history, setHistory] = useState(() => initial ? normalizeWritingDraftHistory(initial) : []);
  const [versionId, setVersionId] = useState<string | null>(null);
  const [historyBaseline, setHistoryBaseline] = useState<AiWritingDraft | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [showUnchanged, setShowUnchanged] = useState(false);
  const version = history.find(entry => entry.id === versionId);

  // The title input updates these synchronously, so a flush that races a title
  // keystroke against an editor change still writes the newest title.
  const latestTitleRef = useRef(title);
  const docRef = useRef<DocJson | null>(doc);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Any edit awaiting its debounce; opening the dialog alone never sets it.
  const draftPendingRef = useRef(false);
  const onDraftChangeRef = useRef(onDraftChange);
  const historyRef = useRef(history);
  // Manual typing shares the snapshot from the start of the editing session.
  // A rewrite or a restore captures its own boundary before changing the body.
  const checkpointRef = useRef<AiWritingDraft | null>(doc ? { title, content: doc } : null);

  useEffect(() => {
    onDraftChangeRef.current = onDraftChange;
  }, [onDraftChange]);

  useEffect(() => {
    docRef.current = doc;
  }, [doc]);

  // Persist the newest title plus the live editor body into the conversation.
  // Returns false when the caller could not queue the draft.
  const flushDraft = useCallback((): boolean => {
    if (draftTimerRef.current !== null) {
      clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    if (!draftPendingRef.current) return true;
    const content = bodyRef.current?.read()?.content ?? docRef.current;
    const nextTitle = latestTitleRef.current;
    if (!content) {
      draftPendingRef.current = false;
      setDraftPending(false);
      return true;
    }
    const current: AiWritingDraft = { title: nextTitle, content, history: historyRef.current };
    const checkpoint = checkpointRef.current;
    const newCheckpoint = checkpoint && !sameWritingDraft(current, checkpoint);
    const next = newCheckpoint
      ? appendWritingDraftVersion(current, checkpoint, newAiId(), new Date().toISOString())
      : { ...current, history: normalizeWritingDraftHistory(current) };
    const accepted = onDraftChangeRef.current(next);
    if (accepted) {
      if (newCheckpoint) checkpointRef.current = null;
      historyRef.current = next.history ?? [];
      setHistory(historyRef.current);
    }
    // A refused draft stays queued so the next dismiss/save retries it instead of
    // silently dropping the edit; it is simply no longer "in flight".
    draftPendingRef.current = !accepted;
    setDraftPending(false);
    setDraftRejected(!accepted);
    return accepted;
  }, []);

  const scheduleDraft = useCallback(() => {
    draftPendingRef.current = true;
    setDraftPending(true);
    setEdited(true);
    setDraftRejected(false);
    if (draftTimerRef.current !== null) clearTimeout(draftTimerRef.current);
    draftTimerRef.current = setTimeout(() => {
      draftTimerRef.current = null;
      flushDraft();
    }, DRAFT_SAVE_DELAY_MS);
  }, [flushDraft]);

  useImperativeHandle(forwardedRef, () => ({
    flush: () => savingRef.current ? false : flushDraft(),
    dismiss: () => handleDismiss(),
  }), [flushDraft]);

  // A queued debounce must never fire after the dialog is gone.
  useEffect(
    () => () => {
      if (draftTimerRef.current !== null) {
        clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
    },
    [],
  );

  // Open once on mount, restore outer focus on unmount; later renders must not re-show the dialog.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusReturn = createFocusReturn();
    focusReturn.record();
    if (!dialog.open) {
      if (panel) dialog.show();
      else dialog.showModal();
    }
    (initial?.title && titleRef.current ? titleRef.current : closeRef.current)?.focus();
    return () => {
      abortRef.current?.abort();
      downloadAbortRef.current?.abort();
      if (dialog.open) dialog.close();
      focusReturn.restore({ overlay: dialog });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Switch the native presentation on the same dialog node. The editor subtree
  // stays mounted, so its Tiptap state and undo history remain intact.
  useEffect(() => {
    if (panelRef.current === panel) return;
    const dialog = dialogRef.current;
    panelRef.current = panel;
    if (!dialog) return;
    const active = dialog.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
    if (dialog.open) dialog.close();
    if (panel) dialog.show();
    else dialog.showModal();
    active?.focus({ preventScroll: true });
  }, [panel]);

  // Load the draft from the server only when the caller did not hand one back already.
  useEffect(() => {
    if (initialContent) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const { content } = await api.convertMarkdown(token, markdown, controller.signal);
        if (controller.signal.aborted) return;
        const sanitized = sanitizeWritingContent(content);
        checkpointRef.current = { title: latestTitleRef.current, content: sanitized };
        setDoc(sanitized);
      } catch (cause) {
        if (controller.signal.aborted) return;
        setError(cause instanceof Error ? cause.message : '无法加载稿件，请重试');
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [initialContent, markdown, retryKey, token]);

  const readWorkingDraft = (): AiWritingDraft | null => {
    const content = bodyRef.current?.read()?.content;
    return content ? { title: latestTitleRef.current, content } : null;
  };

  const markRevisionBoundary = () => {
    flushDraft();
    checkpointRef.current = readWorkingDraft();
  };

  const returnToEditing = () => {
    setVersionId(null);
    setHistoryBaseline(null);
    if (!draftPendingRef.current) checkpointRef.current = readWorkingDraft();
    historyButtonRef.current?.focus();
  };

  const toggleHistory = () => {
    if (version) {
      returnToEditing();
      return;
    }
    flushDraft();
    const versions = historyRef.current;
    const latest = versions[versions.length - 1];
    const current = readWorkingDraft();
    if (!current || !latest) {
      setNotice('还没有可查看的稿件版本。');
      return;
    }
    setNotice('');
    setHistoryBaseline(current);
    setShowOriginal(false);
    setShowUnchanged(false);
    setVersionId(latest.id);
  };

  const restoreVersion = () => {
    if (!version) return;
    markRevisionBoundary();
    try {
      if (!bodyRef.current?.replace(sanitizeWritingContent(version.content))) {
        throw new Error('无法恢复这版稿件，请重试。');
      }
      latestTitleRef.current = version.title;
      setTitle(version.title);
      scheduleDraft();
      const accepted = flushDraft();
      returnToEditing();
      setNotice(accepted ? '已恢复这版稿件。' : DRAFT_REJECTED_NOTICE);
    } catch (cause) {
      setNotice(cause instanceof Error ? cause.message : '无法恢复这版稿件，请重试。');
    }
  };

  const handleDismiss = (): boolean => {
    if (savingRef.current) return false;
    // Flush whatever is still debouncing so the conversation keeps the newest
    // title/body; a dialog that was only opened has nothing pending and stays offline.
    if (!flushDraft()) {
      setNotice(DRAFT_REJECTED_NOTICE);
      return false;
    }
    abortRef.current?.abort();
    downloadAbortRef.current?.abort();
    onDismiss();
    return true;
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    // Record the pending title/body into the conversation before the library copy.
    flushDraft();
    const snapshot = bodyRef.current?.read();
    const cleanTitle = latestTitleRef.current.trim();
    if (!cleanTitle) {
      setNotice('标题不能为空');
      titleRef.current?.focus();
      return;
    }
    if (!snapshot || snapshot.empty) {
      setNotice('正文不能为空');
      return;
    }
    savingRef.current = true;
    setAction('save');
    setNotice('');
    try {
      await onSaveToLibrary({ title: cleanTitle, content: snapshot.content }); // App moves to the library on success.
      // The library copy now supersedes any queued conversation write for these edits.
      draftPendingRef.current = false;
      setDraftPending(false);
    } catch (cause) {
      const message = cause instanceof Error && cause.message ? `：${cause.message}` : '';
      setNotice(`保存失败${message}`);
    } finally {
      savingRef.current = false;
      setAction(null);
    }
  };

  const handleInsert = async () => {
    if (savingRef.current || !onInsertIntoDocument) return;
    const snapshot = bodyRef.current?.read();
    if (!snapshot || snapshot.empty) return;
    savingRef.current = true;
    setAction('insert');
    setNotice('');
    try {
      await onInsertIntoDocument(snapshot.content);
      // The document now owns this content; a refused conversation write keeps the dialog open.
      if (flushDraft()) onDismiss();
      else setNotice('稿件已插入文档。' + DRAFT_REJECTED_NOTICE);
    } catch (cause) {
      setNotice(
        cause instanceof Error && cause.message ? cause.message : '插入文档失败，请稍后重试。',
      );
    } finally {
      savingRef.current = false;
      setAction(null);
    }
  };

  const handleTitleChange = (value: string) => {
    latestTitleRef.current = value;
    setTitle(value);
    scheduleDraft();
  };

  const handleDownload = async () => {
    if (downloadingRef.current) return;
    const snapshot = bodyRef.current?.read();
    if (!snapshot || snapshot.empty) return;
    const filename = fileNameFor(title);
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    downloadingRef.current = true;
    setDownloading(true);
    setNotice('');
    try {
      // The server renders the same HTML a document export would, so native
      // MathML and the ai-visual snapshots below match it exactly. Only the
      // live snapshot travels; nothing is saved or created.
      const { html } = await api.renderDocumentHtml(
        token,
        { title, content: snapshot.content },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const prepared = await prepareExportHtml(html, () => import('../editor/document-visual-html'));
      // A close during the render must not deliver a file afterwards.
      if (controller.signal.aborted) return;
      downloadTextFile(filename, prepared.html, 'text/html;charset=utf-8');
      if (prepared.fallback) setNotice('部分图解未能嵌入，已保留源码');
    } catch (cause) {
      if (controller.signal.aborted) return;
      const message = cause instanceof Error && cause.message ? `：${cause.message}` : '';
      setNotice(`下载失败${message}`);
    } finally {
      if (downloadAbortRef.current === controller) downloadAbortRef.current = null;
      downloadingRef.current = false;
      setDownloading(false);
    }
  };

  const blocked = !doc || loading;
  // A draft restored from the conversation is already recorded there.
  const restored = Boolean(initialContent);

  // One short line describing where the conversation copy of this draft stands.
  // Only edits made here (or a restored draft) are reported; a merely opened
  // ordinary draft says nothing, and a temporary conversation keeps its wording.
  const draftStatus = draftScope === 'selection'
    ? '选段稿件仅保留在当前对话会话'
    : temporary
    ? '稿件保留在本次临时对话'
    : !edited && !restored
      ? ''
      : draftPending || chatSaveState === 'saving'
        ? '稿件保存中…'
        : chatSaveState === 'conflict' || draftRejected
          ? '稿件暂未保存，请在对话中重试'
          : chatSaveState === 'error'
            ? '稿件暂未保存，可以重试'
            : chatSaveState === 'saved'
              ? '稿件已保存到对话'
              : '';

  return (
    <dialog
      ref={dialogRef}
      className={`ai-writing-dialog${panel ? ' is-side-panel' : ''}`}
      aria-labelledby={headingId}
      aria-busy={loading || saving}
      onKeyDownCapture={(event) => {
        // Skip IME composition (incl. the 229 keyCode fallback) so candidate selection never
        // triggers dialog shortcuts.
        if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        // A nested formula editor opens its own dialog, and the shared Dialog owns
        // Escape there: its keystrokes must not save or dismiss this dialog. Only
        // the native Ctrl+S is still suppressed, since the nested editor has no save.
        const target = event.target;
        const nestedDialog = target instanceof Element ? target.closest('dialog,[role="dialog"]') : null;
        if (nestedDialog && nestedDialog !== event.currentTarget) {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') event.preventDefault();
          return;
        }
        // The Tiptap editor consumes Escape and the native cancel never fires, so intercept it
        // in the capture phase.
        if (event.key === 'Escape') {
          // Let the rewrite section cancel/close only itself when the event originates inside it.
          if (event.target instanceof HTMLElement && event.target.closest('.ai-writing-rewrite')) return;
          event.preventDefault();
          event.stopPropagation();
          if (version) returnToEditing();
          else handleDismiss();
          return;
        }
        // Ctrl/Cmd+S saves; the handler already locks, so repeated keydowns are harmless —
        // drop auto-repeat for a single trigger.
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
          event.preventDefault();
          event.stopPropagation();
          if (!version && !blocked && !event.repeat) void handleSave();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (version) returnToEditing();
        else if (!savingRef.current) handleDismiss();
      }}
    >
      <div className="ai-writing-frame">
        <header className="ai-writing-header">
          <h2 id={headingId}>编辑稿件</h2>
          <div className="ai-writing-header-actions">
            {(history.length > 0 || draftPending) && <button ref={historyButtonRef} type="button" onClick={toggleHistory} disabled={saving}>
              {version ? '返回编辑' : '版本历史'}
            </button>}
            {onTogglePanel && <button type="button" onClick={onTogglePanel} disabled={saving}>{panel ? '放大编辑' : '与对话并排'}</button>}
            <button ref={closeRef} type="button" onClick={handleDismiss} disabled={saving}>{panel ? '关闭稿件' : '返回对话'}</button>
          </div>
        </header>

        <div className="ai-writing-scroll">
          {loading && (
            <p className="ai-writing-notice" role="status">
              正在加载稿件…
            </p>
          )}
          {error && (
            <div className="ai-writing-notice" role="alert">
              <p>{error}</p>
              <button type="button" onClick={() => setRetryKey((value) => value + 1)}>
                重试
              </button>
            </div>
          )}
          {doc && (
            <div className="ai-writing-workspace" hidden={Boolean(version)}>
              <input
                ref={titleRef}
                className="ai-writing-title"
                aria-label="标题"
                placeholder="标题"
                value={title}
                maxLength={500}
                disabled={saving}
                onChange={(event) => handleTitleChange(event.target.value)}
              />
              <AiWritingBody
                ref={bodyRef}
                initial={doc}
                locked={saving}
                rewriteSettings={rewriteSettings}
                onEmptyChange={setEmpty}
                onDocumentChange={scheduleDraft}
                onBeforeRewrite={markRevisionBoundary}
              />
            </div>
          )}
          {version && historyBaseline && <section aria-label="稿件版本历史">
            <div className="ai-writing-history-tools">
              <Select
                value={version.id}
                onValueChange={setVersionId}
                label="选择稿件版本"
                options={history.map((entry, index) => ({ value: entry.id, label: `第 ${index + 1} 版 · ${formatDate(entry.createdAt)}` })).reverse()}
              />
              <div className="history-preview-tabs" role="group" aria-label="版本预览方式">
                <button type="button" aria-pressed={!showOriginal} onClick={() => setShowOriginal(false)}>与当前内容比较</button>
                <button type="button" aria-pressed={showOriginal} onClick={() => setShowOriginal(true)}>原始版本</button>
              </div>
            </div>
            {showOriginal ? <>
              <h3 className="history-original-title">{version.title || '未命名稿件'}</h3>
              <AiWritingBody key={version.id} initial={sanitizeWritingContent(version.content)} locked preview onEmptyChange={ignorePreviewEmpty} />
            </> : <DocumentVersionChanges
              baseline={historyBaseline}
              revision={version}
              subject="稿件"
              noChangesLabel="内容与当前稿件相同"
              showUnchanged={showUnchanged}
              onShowUnchangedChange={setShowUnchanged}
            />}
          </section>}
        </div>

        {notice && (
          <p className="ai-writing-notice" role="alert">
            {notice}
          </p>
        )}

        {version ? <div className="ai-writing-actions">
          <button type="button" className="ai-writing-save" onClick={restoreVersion}>恢复此版本</button>
        </div> : <div className="ai-writing-actions">
          {downloading && (
            <p className="ai-writing-status" role="status">
              正在生成 HTML…
            </p>
          )}
          {draftStatus && (
            <p className="ai-writing-status" role="status">
              {draftStatus}
            </p>
          )}
          {draftScope === 'conversation' && !temporary && (edited || restored) && chatSaveState === 'error' && !draftRejected && (
            <button type="button" onClick={onRetryChatSave} disabled={saving}>
              重试保存稿件
            </button>
          )}
          {onInsertIntoDocument && doc && (
            <button
              type="button"
              aria-label="插入当前文档"
              title={
                insertDocumentTitle
                  ? `${insertDocumentTitle}（插入到当前段落之后）`
                  : '插入到当前段落之后'
              }
              disabled={blocked || empty || saving}
              onClick={() => void handleInsert()}
            >
              {action === 'insert' ? '插入中…' : '插入当前文档'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleDownload()}
            disabled={blocked || empty || saving || downloading}
            aria-busy={downloading}
          >
            下载 HTML
          </button>
          <button
            type="button"
            className="ai-writing-save"
            onClick={() => void handleSave()}
            disabled={blocked || saving}
          >
            保存到文档库
          </button>
        </div>}
      </div>
    </dialog>
  );
});

export default AiWritingDialog;
