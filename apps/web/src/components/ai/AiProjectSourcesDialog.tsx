import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import { api } from "../../lib/endpoints";
import { createFocusReturn } from "../../lib/focus";
import { MAX_ATTACHMENT_BYTES, type AiProjectSource } from "../../lib/ai";
import { formatDate } from "../../lib/format";
import { hrefWithDocument } from "../../lib/url";
import "../../styles/ai-project-sources.css";
import AiProjectDocumentPicker from "./AiProjectDocumentPicker";

/** Mirrors the assistant's supported set; the byte ceiling is shared. */
const NAME_LIMIT = 80;
const TEXT_LIMIT = 24000;

const SUPPORTED_MIME = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);
const SUPPORTED_EXT = /\.(png|jpe?g|webp|pdf|txt|md|markdown|csv|json|docx|pptx|xlsx)$/i;
const RASTER_MIME = new Set(["image/png", "image/jpeg", "image/webp"]);
const RASTER_EXT = /\.(png|jpe?g|webp)$/i;
const TEXT_EXT = /\.(txt|md|markdown|csv|json)$/i;
const ACCEPT = [
  ".png,.jpg,.jpeg,.webp,.pdf,.txt,.md,.markdown,.csv,.json,.docx,.pptx,.xlsx",
  "image/png,image/jpeg,image/webp,application/pdf,text/plain,text/markdown,text/csv,application/json",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
].join(",");

type PreviewMode = "image" | "text" | "meta";

type PreviewState =
  | { status: "loading"; mode: PreviewMode }
  | { status: "error"; mode: PreviewMode; message: string }
  | { status: "ready"; mode: "image"; url: string }
  | { status: "ready"; mode: "text"; text: string }
  | { status: "ready"; mode: "meta"; note: string };

export type AiProjectSourcesDialogProps = {
  token: string;
  activeDocumentId?: string | null;
  project: { id: string; name: string };
  toolsAvailable: boolean;
  /**
   * A chat-only project member may browse, preview, and download the project's
   * materials but never add or delete one. The list stays fully usable; the
   * upload and text forms and every destructive control are omitted.
   */
  readOnly?: boolean;
  onClose: () => void;
};

function isSupportedFile(file: File): boolean {
  return SUPPORTED_MIME.has(file.type) || SUPPORTED_EXT.test(file.name);
}

/** Reads one picked file as canonical base64, abortable while streaming. */
function readFileBase64(file: File, signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new DOMException("已取消", "AbortError"));
      return;
    }
    const reader = new FileReader();
    const onAbort = () => {
      reader.abort();
      reject(new DOMException("已取消", "AbortError"));
    };
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    reader.onload = () => {
      cleanup();
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error("无法读取文件内容，请重新选择。"));
        return;
      }
      const comma = result.indexOf(",");
      resolve(comma >= 0 ? result.slice(comma + 1) : result);
    };
    reader.onerror = () => {
      cleanup();
      reject(new Error("无法读取文件内容，请重新选择。"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    reader.readAsDataURL(file);
  });
}

function formatBytes(size: number): string {
  if (!Number.isFinite(size) || size <= 0) return "0 B";
  if (size < 1024) return Math.round(size) + " B";
  if (size < 1024 * 1024) return (size / 1024).toFixed(size < 10 * 1024 ? 1 : 0) + " KB";
  return (size / (1024 * 1024)).toFixed(1) + " MB";
}

function safeFilename(name: string): string {
  const clean = name
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "-")
    .replace(/^[.\s-]+|[.\s-]+$/g, "")
    .slice(0, 160);
  return clean || "资料";
}

function sourceTypeLabel(source: AiProjectSource): string {
  if (source.kind === "document") return "文档快照";
  if (source.kind === "text") return "文本";
  if (source.kind === "reply") return "AI 回复";
  const mime = (source.mimeType || "").toLowerCase();
  if (RASTER_MIME.has(mime) || RASTER_EXT.test(source.name)) return "图片";
  if (mime === "application/pdf") return "PDF";
  if (mime.includes("wordprocessingml")) return "Word 文档";
  if (mime.includes("presentationml")) return "演示文稿";
  if (mime.includes("spreadsheetml")) return "表格";
  if (mime === "text/csv") return "CSV";
  if (mime === "application/json") return "JSON";
  if (mime.startsWith("text/") || TEXT_EXT.test(source.name)) return "文本文件";
  return "文件";
}

function previewModeFor(source: AiProjectSource): PreviewMode {
  if (source.kind === "document") return "text";
  if (source.kind !== "file") return "text";
  const mime = (source.mimeType || "").toLowerCase();
  if (RASTER_MIME.has(mime) || RASTER_EXT.test(source.name)) return "image";
  if (mime.startsWith("text/") || mime === "application/json" || TEXT_EXT.test(source.name)) return "text";
  return "meta";
}

function metaNoteFor(source: AiProjectSource): string {
  const mime = (source.mimeType || "").toLowerCase();
  if (mime === "application/pdf") return "PDF 请下载后查看。";
  if (mime.includes("wordprocessingml") || mime.includes("presentationml") || mime.includes("spreadsheetml")) {
    return "此 Office 文档不支持直接预览，请下载后查看。";
  }
  return "此文件不支持直接预览，请下载后查看。";
}

/**
 * Manages the files and text a project carries into every chat.
 *
 * Sources are listed once and mutated in place: an add inserts the server's
 * returned DTO, a delete removes only its row, so an action error never wipes
 * the list or the text form. Previewing fetches one protected blob, turns a
 * raster or plain-text body into a safe local view, and revokes the object URL
 * as soon as the row collapses, another row opens, the project changes, or the
 * dialog unmounts. Office and PDF bodies stay download-only; nothing is ever
 * injected as HTML.
 */
export default function AiProjectSourcesDialog({
  token,
  activeDocumentId,
  project,
  toolsAvailable,
  readOnly = false,
  onClose,
}: AiProjectSourcesDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  /** The text form lives in a collapsed `<details>`; only a save may collapse it. */
  const textDetailsRef = useRef<HTMLDetailsElement>(null);
  const textSummaryRef = useRef<HTMLElement>(null);
  const closedRef = useRef(false);
  const mountedRef = useRef(false);
  const addingRef = useRef(false);
  const deletingRef = useRef<string | null>(null);
  const listAbortRef = useRef<AbortController | null>(null);
  const mutationAbortRef = useRef<AbortController | null>(null);
  const previewAbortRef = useRef<AbortController | null>(null);
  const downloadAbortRef = useRef<AbortController | null>(null);
  const previewIdRef = useRef<string | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const downloadUrlsRef = useRef<Set<string>>(new Set());
  const downloadTimersRef = useRef<Set<number>>(new Set());
  /** Rows this dialog added or removed, so a stale list response cannot undo it. */
  const localAddsRef = useRef<Map<string, AiProjectSource>>(new Map());
  const localDeletesRef = useRef<Set<string>>(new Set());

  const [sources, setSources] = useState<AiProjectSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [listError, setListError] = useState("");
  const [formName, setFormName] = useState("");
  const [formText, setFormText] = useState("");
  const [formError, setFormError] = useState("");
  const [actionError, setActionError] = useState("");
  const [notice, setNotice] = useState("");
  const [uploading, setUploading] = useState(false);
  const [addingText, setAddingText] = useState(false);
  const [addingDocument, setAddingDocument] = useState(false);
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewState | null>(null);

  const titleId = useId();
  const fileHintId = useId();
  const nameId = useId();
  const textId = useId();
  const formErrorId = useId();
  const listTitleId = useId();
  const listErrorId = useId();
  const panelPrefix = useId();

  const releasePreviewUrl = useCallback(() => {
    if (!previewUrlRef.current) return;
    URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = null;
  }, []);

  const closePreview = useCallback(() => {
    previewAbortRef.current?.abort();
    previewAbortRef.current = null;
    previewIdRef.current = null;
    releasePreviewUrl();
    setPreviewId(null);
    setPreview(null);
  }, [releasePreviewUrl]);

  const clearDownloads = useCallback(() => {
    for (const timer of downloadTimersRef.current) window.clearTimeout(timer);
    downloadTimersRef.current.clear();
    for (const url of downloadUrlsRef.current) URL.revokeObjectURL(url);
    downloadUrlsRef.current.clear();
  }, []);

  const close = useCallback(() => {
    if (closedRef.current) return;
    const dialog = dialogRef.current;
    if (!dialog?.open) return;
    closedRef.current = true;
    listAbortRef.current?.abort();
    mutationAbortRef.current?.abort();
    previewAbortRef.current?.abort();
    downloadAbortRef.current?.abort();
    releasePreviewUrl();
    dialog.close();
    onClose();
  }, [onClose, releasePreviewUrl]);

  const dismiss = useCallback(() => {
    if (confirmingId) {
      setConfirmingId(null);
      return;
    }
    if (previewIdRef.current) {
      closePreview();
      return;
    }
    close();
  }, [close, closePreview, confirmingId]);

  const loadSources = useCallback(async () => {
    listAbortRef.current?.abort();
    const controller = new AbortController();
    listAbortRef.current = controller;
    setLoading(true);
    setListError("");

    try {
      const result = await api.aiProjectSources(token, project.id, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      // A list request started before an add or delete may answer with a stale
      // page. Keep this dialog's own settled mutations on top of it.
      const serverIds = new Set(result.sources.map((source) => source.id));
      for (const id of serverIds) localAddsRef.current.delete(id);
      for (const id of [...localDeletesRef.current]) {
        if (!serverIds.has(id)) localDeletesRef.current.delete(id);
      }
      const extras = [...localAddsRef.current.values()].filter((source) => !serverIds.has(source.id));
      const merged = [
        ...extras,
        ...result.sources.filter((source) => !localDeletesRef.current.has(source.id)),
      ];
      setSources(merged);
      const active = previewIdRef.current;
      if (active && !merged.some((source) => source.id === active)) closePreview();
    } catch {
      if (controller.signal.aborted || !mountedRef.current) return;
      setListError("未能加载项目资料，请检查网络后重试。");
    } finally {
      if (listAbortRef.current === controller) {
        listAbortRef.current = null;
        if (mountedRef.current) setLoading(false);
      }
    }
  }, [closePreview, project.id, token]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusReturn = createFocusReturn();
    focusReturn.record();
    closedRef.current = false;
    if (!dialog.open) dialog.showModal();
    const initial =
      dialog.querySelector<HTMLElement>("[data-initial-focus='true']") ??
      dialog.querySelector<HTMLElement>(".ai-project-sources__close");
    initial?.focus({ preventScroll: true });

    return () => {
      closedRef.current = true;
      if (dialog.open) dialog.close();
      focusReturn.restore({ overlay: dialog });
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      listAbortRef.current?.abort();
      mutationAbortRef.current?.abort();
      previewAbortRef.current?.abort();
      downloadAbortRef.current?.abort();
      listAbortRef.current = null;
      mutationAbortRef.current = null;
      previewAbortRef.current = null;
      downloadAbortRef.current = null;
      releasePreviewUrl();
      clearDownloads();
    };
  }, [clearDownloads, releasePreviewUrl]);

  // A switched project is a different collection: drop its list, its form and
  // every in-flight request or object URL that belonged to the old one.
  useEffect(() => {
    listAbortRef.current?.abort();
    mutationAbortRef.current?.abort();
    downloadAbortRef.current?.abort();
    listAbortRef.current = null;
    mutationAbortRef.current = null;
    downloadAbortRef.current = null;
    closePreview();
    clearDownloads();
    localAddsRef.current.clear();
    localDeletesRef.current.clear();
    setSources([]);
    setListError("");
    setFormError("");
    setActionError("");
    setNotice("");
    setConfirmingId(null);
    setFormName("");
    setFormText("");
  }, [clearDownloads, closePreview, project.id]);

  useEffect(() => {
    void loadSources();
    return () => {
      listAbortRef.current?.abort();
      listAbortRef.current = null;
    };
  }, [loadSources]);

  const handleCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== "Escape") return;
    // The assistant's outer dialog also watches Escape; one press must never
    // close both surfaces.
    event.preventDefault();
    event.stopPropagation();
    dismiss();
  };

  async function uploadFile(event: ChangeEvent<HTMLInputElement>) {
    const input = event.currentTarget;
    const file = input.files?.[0] ?? null;
    // The native picker cannot keep a selection; clearing lets the same file
    // be chosen again after a validation or network error.
    input.value = "";
    if (readOnly || !file || addingRef.current) return;

    setFormError("");
    setNotice("");
    if (!isSupportedFile(file)) {
      setFormError("不支持这种文件类型，请选择 PNG、JPG、WEBP、PDF、TXT、MD、CSV、JSON、DOCX、PPTX 或 XLSX。");
      return;
    }
    if (file.size <= 0) {
      setFormError("文件内容为空，请重新选择。");
      return;
    }
    if (file.size > MAX_ATTACHMENT_BYTES) {
      setFormError("单个文件不能超过 8 MiB。");
      return;
    }

    addingRef.current = true;
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    setUploading(true);
    try {
      const base64 = await readFileBase64(file, controller.signal);
      if (controller.signal.aborted) return;
      const { source } = await api.createAiProjectSource(
        token,
        project.id,
        { kind: "file", name: file.name, base64 },
        controller.signal,
      );
      if (controller.signal.aborted || !mountedRef.current) return;
      localAddsRef.current.set(source.id, source);
      localDeletesRef.current.delete(source.id);
      setSources((previous) =>
        previous.some((item) => item.id === source.id) ? previous : [source, ...previous],
      );
      setNotice("已上传「" + source.name + "」。");
    } catch {
      if (!controller.signal.aborted && mountedRef.current) {
        setFormError("上传失败，请检查网络后重试。已选文件不会被保留。");
      }
    } finally {
      addingRef.current = false;
      if (mutationAbortRef.current === controller) mutationAbortRef.current = null;
      if (mountedRef.current) setUploading(false);
    }
  }

  async function addText(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || addingRef.current) return;

    const cleanName = formName.trim();
    const cleanText = formText.trim();
    setNotice("");
    if (!cleanName) {
      setFormError("请输入资料名称。");
      nameRef.current?.focus();
      return;
    }
    if (cleanName.length > NAME_LIMIT) {
      setFormError("资料名称不能超过 " + NAME_LIMIT + " 个字符。");
      nameRef.current?.focus();
      return;
    }
    if (!cleanText) {
      setFormError("请输入文本内容。");
      textRef.current?.focus();
      return;
    }
    if (formText.length > TEXT_LIMIT) {
      setFormError("文本内容不能超过 " + TEXT_LIMIT + " 个字符。");
      textRef.current?.focus();
      return;
    }

    addingRef.current = true;
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    setAddingText(true);
    setFormError("");
    try {
      const { source } = await api.createAiProjectSource(
        token,
        project.id,
        { kind: "text", name: cleanName, text: cleanText },
        controller.signal,
      );
      if (controller.signal.aborted || !mountedRef.current) return;
      localAddsRef.current.set(source.id, source);
      localDeletesRef.current.delete(source.id);
      setSources((previous) =>
        previous.some((item) => item.id === source.id) ? previous : [source, ...previous],
      );
      setFormName("");
      setFormText("");
      setNotice("已添加文本「" + source.name + "」。");
      // Only a settled save folds the form away; the draft is already gone.
      if (textDetailsRef.current) textDetailsRef.current.open = false;
      textSummaryRef.current?.focus();
    } catch {
      // A failed add leaves both fields exactly as typed.
      if (!controller.signal.aborted && mountedRef.current) {
        setFormError("未能添加文本，请检查网络后重试。");
      }
    } finally {
      addingRef.current = false;
      if (mutationAbortRef.current === controller) mutationAbortRef.current = null;
      if (mountedRef.current) setAddingText(false);
    }
  }

  async function addDocument(documentId: string) {
    if (readOnly || addingRef.current) throw new Error("当前项目为只读。");
    addingRef.current = true;
    const controller = new AbortController();
    mutationAbortRef.current = controller;
    setAddingDocument(true);
    setActionError("");
    setNotice("");
    try {
      const { source } = await api.createAiProjectSource(
        token,
        project.id,
        { kind: "document", documentId },
        controller.signal,
      );
      if (controller.signal.aborted || !mountedRef.current) throw new DOMException("已取消", "AbortError");
      localAddsRef.current.set(source.id, source);
      localDeletesRef.current.delete(source.id);
      setSources((previous) => [source, ...previous.filter((item) => item.id !== source.id)]);
      if (previewIdRef.current === source.id) closePreview();
      setNotice("已添加或更新文档快照「" + source.name + "」。");
    } catch (error) {
      if (!controller.signal.aborted && mountedRef.current) {
        setActionError("未能添加文档快照，请检查网络和文档访问权限后重试。");
      }
      throw error;
    } finally {
      addingRef.current = false;
      if (mutationAbortRef.current === controller) mutationAbortRef.current = null;
      if (mountedRef.current) setAddingDocument(false);
    }
  }

  async function openPreview(source: AiProjectSource) {
    if (previewIdRef.current === source.id) {
      closePreview();
      return;
    }
    previewAbortRef.current?.abort();
    releasePreviewUrl();
    const controller = new AbortController();
    previewAbortRef.current = controller;
    const mode = previewModeFor(source);
    previewIdRef.current = source.id;
    setPreviewId(source.id);
    setPreview({ status: "loading", mode });
    setActionError("");

    try {
      const blob = await api.aiProjectSourceBlob(token, project.id, source.id, controller.signal);
      if (controller.signal.aborted || previewAbortRef.current !== controller || !mountedRef.current) {
        return;
      }
      if (mode === "image") {
        const type = (blob.type || source.mimeType || "").toLowerCase();
        if (!RASTER_MIME.has(type)) {
          setPreview({ status: "ready", mode: "meta", note: metaNoteFor(source) });
          return;
        }
        const url = URL.createObjectURL(blob);
        previewUrlRef.current = url;
        setPreview({ status: "ready", mode: "image", url });
      } else if (mode === "text") {
        const text = await blob.text();
        if (controller.signal.aborted || previewAbortRef.current !== controller || !mountedRef.current) {
          return;
        }
        setPreview({ status: "ready", mode: "text", text });
      } else {
        setPreview({ status: "ready", mode: "meta", note: metaNoteFor(source) });
      }
    } catch {
      if (controller.signal.aborted || previewAbortRef.current !== controller || !mountedRef.current) {
        return;
      }
      setPreview({ status: "error", mode, message: "预览载入失败，请下载后查看。" });
    } finally {
      if (previewAbortRef.current === controller) previewAbortRef.current = null;
    }
  }

  async function downloadSource(source: AiProjectSource) {
    if (downloadAbortRef.current) return;
    const controller = new AbortController();
    downloadAbortRef.current = controller;
    setDownloadingId(source.id);
    setActionError("");

    try {
      const blob = await api.aiProjectSourceBlob(token, project.id, source.id, controller.signal);
      if (controller.signal.aborted || !mountedRef.current) return;
      const url = URL.createObjectURL(blob);
      downloadUrlsRef.current.add(url);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = safeFilename(source.name);
      anchor.rel = "noopener";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // A deferred revoke keeps a slow browser from racing the click.
      const timer = window.setTimeout(() => {
        URL.revokeObjectURL(url);
        downloadUrlsRef.current.delete(url);
        downloadTimersRef.current.delete(timer);
      }, 1000);
      downloadTimersRef.current.add(timer);
    } catch {
      if (!controller.signal.aborted && mountedRef.current) {
        setActionError("未能下载「" + source.name + "」，请稍后重试。");
      }
    } finally {
      if (downloadAbortRef.current === controller) downloadAbortRef.current = null;
      if (mountedRef.current) setDownloadingId(null);
    }
  }

  async function deleteSource(source: AiProjectSource) {
    if (readOnly || deletingRef.current) return;
    deletingRef.current = source.id;
    setDeletingId(source.id);
    setActionError("");

    try {
      await api.deleteAiProjectSource(token, project.id, source.id);
      if (!mountedRef.current) return;
      localAddsRef.current.delete(source.id);
      localDeletesRef.current.add(source.id);
      setSources((previous) => previous.filter((item) => item.id !== source.id));
      if (previewIdRef.current === source.id) closePreview();
      setConfirmingId(null);
      setNotice("已删除「" + source.name + "」。");
    } catch {
      if (mountedRef.current) {
        // The confirmation stays open so the outcome is not hidden.
        setActionError("未能删除「" + source.name + "」，请稍后重试。");
      }
    } finally {
      deletingRef.current = null;
      if (mountedRef.current) setDeletingId(null);
    }
  }

  const busy = loading || uploading || addingText || addingDocument || deletingId !== null;
  const countLabel = loading ? "正在加载" : sources.length + " 份资料";

  return (
    <dialog
      ref={dialogRef}
      className="ai-project-sources"
      aria-labelledby={titleId}
      aria-modal="true"
      aria-busy={busy}
      onCancel={handleCancel}
      onKeyDown={handleKeyDown}
    >
      <header className="ai-project-sources__header">
        <div className="ai-project-sources__heading">
          <h2 id={titleId} className="ai-project-sources__title">
            项目资料
          </h2>
          <p className="ai-project-sources__subtitle" title={project.name}>
            {project.name} · {countLabel}{readOnly ? " · 只读" : ""}
          </p>
        </div>
        <button type="button" className="ai-project-sources__close" onClick={close}>
          关闭
        </button>
      </header>

      <p className="visually-hidden" role="status">
        {uploading
          ? "正在上传文件…"
          : addingText || addingDocument
            ? "正在添加文本…"
            : deletingId
              ? "正在删除资料…"
              : downloadingId
                ? "正在下载资料…"
                : ""}
      </p>

      <div className="ai-project-sources__body">
        {!toolsAvailable && (
          <div className="ai-project-sources__tools-off" role="note">
            <strong>暂不可分析文档与图片</strong>
            <p>
              原始文件仍可上传保存，文本资料也可以正常添加和使用；但当前无法解析文档或图片内容，也无法据此回答。
            </p>
          </div>
        )}

        <section
          className="ai-project-sources__list-section"
          aria-labelledby={listTitleId}
          aria-busy={loading}
        >
          <div className="ai-project-sources__list-head">
            <h3 id={listTitleId}>已保存资料</h3>
            <span aria-hidden="true">{sources.length}</span>
          </div>

          {actionError && (
            <p className="ai-project-sources__action-error" role="alert">
              {actionError}
            </p>
          )}

          {loading && (
            <p className="ai-project-sources__status" role="status">
              正在加载资料…
            </p>
          )}

          {!loading && listError && (
            <div className="ai-project-sources__list-error" role="alert">
              <p id={listErrorId}>{listError}</p>
              <button type="button" onClick={() => void loadSources()}>
                重试
              </button>
            </div>
          )}

          {!loading && !listError && sources.length === 0 && (
            <p className="ai-project-sources__empty">
              {readOnly
                ? "还没有资料。项目所有者或编辑成员添加后会显示在这里。"
                : "还没有资料。上传文件，或添加一段文本，之后在项目的对话里就能引用它们。"}
            </p>
          )}

          {!loading && !listError && sources.length > 0 && (
            <ul className="ai-project-sources__list" aria-label="项目资料">
              {sources.map((source, index) => {
                const panelId = panelPrefix + "-preview-" + index;
                const isPreviewing = previewId === source.id;
                const isConfirming = confirmingId === source.id;
                const isDeleting = deletingId === source.id;
                const isDownloading = downloadingId === source.id;
                const date = formatDate(source.createdAt);
                return (
                  <li key={source.id} className="ai-project-sources__row">
                    <div className="ai-project-sources__row-main">
                      <div className="ai-project-sources__identity">
                        <span className="ai-project-sources__name" title={source.name}>
                          {source.name}
                        </span>
                        <span className="ai-project-sources__meta">
                          <span>{sourceTypeLabel(source)}</span>
                          <span aria-hidden="true"> · </span>
                          <span>{formatBytes(source.size)}</span>
                          {date && (
                            <>
                              <span aria-hidden="true"> · </span>
                              <span>{date}</span>
                            </>
                          )}
                        </span>
                      </div>
                      <div className="ai-project-sources__row-actions">
                        <button
                          type="button"
                          className="ai-project-sources__button"
                          aria-expanded={isPreviewing}
                          aria-controls={isPreviewing ? panelId : undefined}
                          aria-label={"预览「" + source.name + "」"}
                          onClick={() => void openPreview(source)}
                        >
                          {isPreviewing ? "收起" : "预览"}
                        </button>
                        <button
                          type="button"
                          className="ai-project-sources__button"
                          aria-label={"下载「" + source.name + "」"}
                          disabled={downloadingId !== null}
                          onClick={() => void downloadSource(source)}
                        >
                          {isDownloading ? "下载中…" : "下载"}
                        </button>
                        {source.kind === "document" && source.documentId && (
                          <a
                            className="ai-project-sources__button"
                            href={hrefWithDocument(window.location.href, source.documentId)}
                            target="_blank"
                            rel="noopener noreferrer"
                            aria-label={"在新标签页打开原文档「" + source.name + "」"}
                          >
                            打开原文档
                          </a>
                        )}
                        {!readOnly && (
                          <button
                            type="button"
                            className="ai-project-sources__button ai-project-sources__button--danger"
                            aria-label={"删除「" + source.name + "」"}
                            disabled={deletingId !== null}
                            onClick={() => {
                              setActionError("");
                              setConfirmingId(source.id);
                            }}
                          >
                            删除
                          </button>
                        )}
                      </div>
                    </div>

                    {isPreviewing && (
                      <div
                        className="ai-project-sources__preview"
                        id={panelId}
                        role="region"
                        aria-label={"预览「" + source.name + "」"}
                      >
                        <div className="ai-project-sources__preview-head">
                          <span>预览</span>
                          <button
                            type="button"
                            className="ai-project-sources__preview-close"
                            aria-label="收起预览"
                            onClick={closePreview}
                          >
                            收起
                          </button>
                        </div>

                        {(!preview || preview.status === "loading") && (
                          <p className="ai-project-sources__status" role="status">
                            正在载入预览…
                          </p>
                        )}

                        {preview?.status === "error" && (
                          <div className="ai-project-sources__preview-error">
                            <p role="alert">{preview.message}</p>
                            <button
                              type="button"
                              className="ai-project-sources__button"
                              onClick={() => void downloadSource(source)}
                            >
                              下载
                            </button>
                          </div>
                        )}

                        {preview?.status === "ready" && preview.mode === "image" && (
                          <img
                            className="ai-project-sources__image"
                            src={preview.url}
                            alt={source.name + " 的预览"}
                            referrerPolicy="no-referrer"
                            onError={() => {
                              releasePreviewUrl();
                              if (mountedRef.current) {
                                setPreview({
                                  status: "error",
                                  mode: "image",
                                  message: "图片预览失败，请下载后查看。",
                                });
                              }
                            }}
                          />
                        )}

                        {preview?.status === "ready" && preview.mode === "text" && (
                          <pre className="ai-project-sources__text" tabIndex={0}>
                            {preview.text || "（空文本）"}
                          </pre>
                        )}

                        {preview?.status === "ready" && preview.mode === "meta" && (
                          <div className="ai-project-sources__meta-panel">
                            <p>{preview.note}</p>
                            <dl>
                              <div>
                                <dt>名称</dt>
                                <dd>{source.name}</dd>
                              </div>
                              <div>
                                <dt>类型</dt>
                                <dd>{sourceTypeLabel(source)}</dd>
                              </div>
                              <div>
                                <dt>大小</dt>
                                <dd>{formatBytes(source.size)}</dd>
                              </div>
                            </dl>
                            <button
                              type="button"
                              className="ai-project-sources__button"
                              onClick={() => void downloadSource(source)}
                            >
                              下载
                            </button>
                          </div>
                        )}
                      </div>
                    )}

                    {!readOnly && isConfirming && (
                      <div
                        className="ai-project-sources__confirm"
                        role="group"
                        aria-label={"确认删除「" + source.name + "」"}
                      >
                        <p>
                          删除「{source.name}」后，引用它的对话将无法再使用这份资料，且无法恢复。
                        </p>
                        <div className="ai-project-sources__confirm-actions">
                          <button
                            type="button"
                            className="ai-project-sources__button"
                            disabled={isDeleting}
                            onClick={() => setConfirmingId(null)}
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            className="ai-project-sources__button ai-project-sources__button--danger-solid"
                            disabled={isDeleting}
                            onClick={() => void deleteSource(source)}
                          >
                            {isDeleting ? "删除中…" : "确认删除"}
                          </button>
                        </div>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {!readOnly && <>
        <AiProjectDocumentPicker
          token={token}
          activeDocumentId={activeDocumentId}
          existingDocumentIds={sources.flatMap((source) => source.kind === "document" && source.documentId ? [source.documentId] : [])}
          disabled={loading || addingRef.current || deletingId !== null}
          onAdd={addDocument}
        />
        <div className="ai-project-sources__add">
          <div className="ai-project-sources__add-copy">
            <h3>文件资料</h3>
            <p id={fileHintId}>
              支持 PNG、JPG、WEBP、PDF、TXT、MD、CSV、JSON、DOCX、PPTX、XLSX，单个不超过 8 MiB。
            </p>
          </div>
          <label
            className={
              "ai-project-sources__upload" +
              (uploading || addingText ? " is-busy" : "")
            }
          >
            {uploading ? "上传中…" : "上传文件"}
            <input
              className="ai-project-sources__file-input"
              type="file"
              accept={ACCEPT}
              aria-describedby={fileHintId}
              data-initial-focus="true"
              disabled={uploading || addingText}
              onChange={(event) => void uploadFile(event)}
            />
          </label>
        </div>

        {/* Collapsed by default so the list and the upload row stay in view. */}
        <details ref={textDetailsRef} className="ai-project-sources__text-add">
          <summary ref={textSummaryRef} className="ai-project-sources__text-summary">
            添加文本
          </summary>
          <form
            className="ai-project-sources__text-form"
            onSubmit={(event) => void addText(event)}
            noValidate
            aria-busy={addingText}
          >
            <div className="ai-project-sources__field">
              <div className="ai-project-sources__field-head">
                <label htmlFor={nameId}>资料名称</label>
                <span aria-hidden="true">
                  {formName.length}/{NAME_LIMIT}
                </span>
              </div>
              <input
                ref={nameRef}
                id={nameId}
                className="ai-project-sources__input"
                value={formName}
                maxLength={NAME_LIMIT}
                required
                aria-required="true"
                aria-invalid={formError ? true : undefined}
                aria-describedby={formError ? formErrorId : undefined}
                autoComplete="off"
                placeholder="例如：品牌用语规范"
                onChange={(event) => {
                  setFormName(event.target.value);
                  if (formError) setFormError("");
                }}
              />
            </div>

            <div className="ai-project-sources__field">
              <div className="ai-project-sources__field-head">
                <label htmlFor={textId}>文本内容</label>
                <span aria-hidden="true">
                  {formText.length}/{TEXT_LIMIT}
                </span>
              </div>
              <textarea
                ref={textRef}
                id={textId}
                className="ai-project-sources__textarea"
                value={formText}
                maxLength={TEXT_LIMIT}
                rows={4}
                required
                aria-required="true"
                aria-invalid={formError ? true : undefined}
                aria-describedby={formError ? formErrorId : undefined}
                placeholder="粘贴需要长期参考的说明、规范或片段…"
                onChange={(event) => {
                  setFormText(event.target.value);
                  if (formError) setFormError("");
                }}
              />
            </div>

            {formError && (
              <p className="ai-project-sources__form-error" id={formErrorId} role="alert">
                {formError}
              </p>
            )}

            <div className="ai-project-sources__form-foot">
              <p>内容按纯文本保存，预览不会渲染 HTML。</p>
              <button
                type="submit"
                className="ai-project-sources__primary"
                disabled={addingText || uploading}
              >
                {addingText ? "保存中…" : "保存文本"}
              </button>
            </div>
          </form>
        </details>
        </>}

        {notice && (
          <p className="ai-project-sources__notice" role="status">
            {notice}
          </p>
        )}
      </div>
    </dialog>
  );
}
