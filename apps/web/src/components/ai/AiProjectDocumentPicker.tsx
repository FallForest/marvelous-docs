import { useCallback, useEffect, useId, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { api } from "../../lib/endpoints";
import type { Doc } from "../../lib/types";
import ArtIcon from "../ui/ArtIcon";
import { Dialog } from "../ui/Dialog";
import "../../styles/ai-project-document-picker.css";

export type AiProjectDocumentPickerProps = {
  token: string;
  activeDocumentId?: string | null;
  existingDocumentIds: readonly string[];
  disabled?: boolean;
  onAdd: (documentId: string) => Promise<void>;
};

export type AiChatDocumentPickerProps = {
  token: string;
  activeDocumentId?: string | null;
  selectedDocumentIds: readonly string[];
  remaining: number;
  sharedProject?: boolean;
  onConfirm: (documents: readonly { id: string; title: string }[]) => void;
  onClose: () => void;
};

function sortWorkspaceDocuments(documents: readonly Doc[], activeDocumentId?: string | null): Doc[] {
  return [...documents].sort((a, b) => {
    if (a.id === activeDocumentId) return -1;
    if (b.id === activeDocumentId) return 1;
    return (b.updatedAt || "").localeCompare(a.updatedAt || "");
  });
}

function searchWorkspaceDocuments(documents: readonly Doc[], query: string): Doc[] {
  const needle = query.trim().toLocaleLowerCase();
  return documents.filter((doc) => !needle || doc.title.toLocaleLowerCase().includes(needle)).slice(0, needle ? 30 : 5);
}

/** The workspace document catalogue shared by both reference pickers. */
function useWorkspaceDocuments(token: string, initiallyLoading = false) {
  const [documents, setDocuments] = useState<Doc[]>([]);
  const [loading, setLoading] = useState(initiallyLoading);
  const [error, setError] = useState("");
  const requestVersion = useRef(0);
  const requestAbort = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    const version = ++requestVersion.current;
    requestAbort.current?.abort();
    const controller = new AbortController();
    requestAbort.current = controller;
    setLoading(true);
    setError("");
    try {
      const result = await api.documents(token, controller.signal);
      if (version === requestVersion.current) setDocuments(result.documents.filter((doc) => doc.kind !== "folder" && !doc.expiresAt));
    } catch (cause) {
      if (version === requestVersion.current && !controller.signal.aborted) setError(cause instanceof Error && cause.message ? cause.message : "无法加载工作区文档，请重试。");
    } finally {
      if (requestAbort.current === controller) requestAbort.current = null;
      if (version === requestVersion.current) setLoading(false);
    }
  }, [token]);

  const cancel = useCallback(() => {
    requestVersion.current += 1;
    requestAbort.current?.abort();
    requestAbort.current = null;
    setLoading(false);
  }, []);

  useEffect(() => () => { requestVersion.current += 1; requestAbort.current?.abort(); }, []);
  return { documents, loading, error, load, cancel };
}

/** Adds workspace documents as chat references without changing their ACLs. */
export function AiChatDocumentPicker({ token, activeDocumentId, selectedDocumentIds, remaining, sharedProject = false, onConfirm, onClose }: AiChatDocumentPickerProps) {
  const { documents, loading, error, load } = useWorkspaceDocuments(token, true);
  const [query, setQuery] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const searchId = useId();
  const selectedIds = useMemo(() => new Set(selectedDocumentIds), [selectedDocumentIds]);

  useEffect(() => {
    void load();
  }, [load]);

  const sorted = useMemo(() => sortWorkspaceDocuments(documents, activeDocumentId), [documents, activeDocumentId]);
  const matches = useMemo(() => searchWorkspaceDocuments(sorted, query), [query, sorted]);
  const selectable = Math.max(0, remaining);
  const toggleSelected = (id: string) => setSelected((current) => {
    if (current.includes(id)) return current.filter((item) => item !== id);
    if (selectedIds.has(id) || current.length >= selectable) return current;
    return [...current, id];
  });
  const confirm = () => {
    const byId = new Map(sorted.map((doc) => [doc.id, doc]));
    const unique = [...new Set(selected)].slice(0, selectable).flatMap((id) => {
      const doc = byId.get(id);
      return doc && !selectedIds.has(id) ? [{ id: doc.id, title: doc.title?.trim() || "无标题文档" }] : [];
    });
    if (unique.length) onConfirm(unique);
    onClose();
  };

  const description = sharedProject
    ? "项目成员可以查看对话回复。引用文档不会授予他们原文档的访问权限。"
    : "选择工作区文档作为本次对话的引用。";

  return <Dialog title="从文档库引用" description={description} onClose={onClose}>
    <div className="ai-project-document-picker-body ai-chat-document-picker">
      <label htmlFor={searchId}>搜索文档标题</label>
      <input id={searchId} className="ai-project-sources__input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="输入标题筛选" autoFocus />
      {loading && <p role="status">正在加载工作区文档…</p>}
      {error && <div className="ai-project-document-picker-error" role="alert">{error} <button className="ai-project-sources__button" type="button" onClick={() => void load()}>重试</button></div>}
      {!loading && !error && documents.length === 0 && <p>工作区中没有可引用的文档。</p>}
      {!loading && !error && documents.length > 0 && <div className="ai-project-document-picker-list" role="group" aria-label="工作区文档">
        {matches.map((doc) => {
          const alreadySelected = selectedIds.has(doc.id);
          const checked = alreadySelected || selected.includes(doc.id);
          const unavailable = alreadySelected || (!checked && selected.length >= selectable);
          return <label key={doc.id} className={'ai-chat-document-picker-row' + (checked ? " is-selected" : "")}>
            <input type="checkbox" checked={checked} disabled={unavailable} onChange={() => toggleSelected(doc.id)} />
            <span className="ai-project-document-picker-title">{doc.title?.trim() || "无标题文档"}</span>
            <span className="ai-project-document-picker-state">{alreadySelected ? "已引用" : doc.id === activeDocumentId ? "当前文档" : "文档"}</span>
          </label>;
        })}
        {matches.length === 0 && <p>没有匹配的文档，请调整标题搜索。</p>}
      </div>}
      <p role="status">已选择 {selected.length} 个，还可添加 {Math.max(0, selectable - selected.length)} 个。</p>
      <div className="ai-chat-document-picker-actions">
        <button className="secondary-btn" type="button" onClick={onClose}>取消</button>
        <button className="primary-btn" type="button" disabled={selected.length === 0} onClick={confirm}>添加引用</button>
      </div>
    </div>
  </Dialog>;
}

export default function AiProjectDocumentPicker({ token, activeDocumentId, existingDocumentIds, disabled = false, onAdd }: AiProjectDocumentPickerProps) {
  const { documents, loading, error, load, cancel } = useWorkspaceDocuments(token);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const addLock = useRef(false);
  const inputId = useId();
  const known = useMemo(() => new Set(existingDocumentIds), [existingDocumentIds]);

  function toggle(event: SyntheticEvent<HTMLDetailsElement>) {
    const nextOpen = event.currentTarget.open;
    if (nextOpen) void load();
    if (!nextOpen) {
      cancel();
      setConfirming(false);
      setFeedback("");
    }
  }

  const sorted = useMemo(() => sortWorkspaceDocuments(documents, activeDocumentId), [documents, activeDocumentId]);
  const matches = useMemo(() => searchWorkspaceDocuments(sorted, query), [query, sorted]);
  const selected = sorted.find((doc) => doc.id === selectedId);

  async function add() {
    if (!selected || disabled || addLock.current) return;
    addLock.current = true;
    setBusy(true);
    setFeedback("");
    try {
      await onAdd(selected.id);
      setFeedback(known.has(selected.id) ? "文档快照已更新。" : "文档快照已添加。");
      setConfirming(false);
    } catch (cause) {
      setFeedback(cause instanceof Error && cause.message ? cause.message : "添加失败，请稍后重试。");
    } finally {
      addLock.current = false;
      setBusy(false);
    }
  }

  return <details className="ai-project-document-picker ai-project-sources__text-add" onToggle={toggle}>
    <summary className="ai-project-sources__text-summary"><ArtIcon name="document" fallback="▤" />从工作区选文档</summary>
    <div className="ai-project-document-picker-body">
      <p className="ai-project-document-picker-note">项目成员可查看最多 24,000 字符的文本快照；工作区文档更改不会自动同步，再次添加可更新快照。</p>
      {loading && <p role="status">正在加载工作区文档…</p>}
      {error && <div className="ai-project-document-picker-error" role="alert">{error} <button className="ai-project-sources__button" type="button" onClick={() => void load()}>重试</button></div>}
      {!loading && !error && documents.length === 0 && <p>工作区中没有可添加的文档。</p>}
      {!loading && !error && documents.length > 0 && <>
        <label htmlFor={inputId}>搜索文档标题</label>
        <input className="ai-project-sources__input" id={inputId} type="search" value={query} onChange={(event) => { setQuery(event.target.value); setSelectedId(""); setConfirming(false); }} placeholder="输入标题筛选" />
        <div ref={listRef} className="ai-project-document-picker-list" role="listbox" aria-label="工作区文档">
          {matches.map((doc, index) => <button key={doc.id} type="button" role="option" tabIndex={index === matches.findIndex((item) => item.id === selectedId) || (!selectedId && index === 0) ? 0 : -1} aria-selected={selectedId === doc.id} className={selectedId === doc.id ? "is-selected" : ""} onKeyDown={(event) => {
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
            event.preventDefault();
            const next = event.key === "Home" ? 0 : event.key === "End" ? matches.length - 1 : (index + (event.key === "ArrowDown" ? 1 : -1) + matches.length) % matches.length;
            setSelectedId(matches[next].id);
            setConfirming(false);
            listRef.current?.querySelectorAll<HTMLButtonElement>("[role=option]")[next]?.focus();
          }} onClick={() => { setSelectedId(doc.id); setConfirming(false); setFeedback(""); }}>
            <span className="ai-project-document-picker-title">{doc.title?.trim() || "无标题文档"}</span>
            <span className="ai-project-document-picker-state">{known.has(doc.id) ? "已添加 · 可更新" : doc.id === activeDocumentId ? "当前文档" : "文档"}</span>
          </button>)}
          {matches.length === 0 && <p>没有匹配的文档，请调整标题搜索。</p>}
        </div>
      </>}
      {selected && <div className="ai-project-document-picker-confirm">
        <span title={selected.title}>{selected.title?.trim() || "无标题文档"}</span>
        {!confirming ? <button className="ai-project-sources__primary" type="button" disabled={disabled || busy} onClick={() => setConfirming(true)}>{known.has(selected.id) ? "更新文档快照" : "添加文档快照"}</button> : <>
          <p>{known.has(selected.id) ? "确认用当前内容更新项目中的文档快照？" : "确认将此文档快照加入项目？"}</p>
          <button className="ai-project-sources__primary" type="button" disabled={disabled || busy} onClick={() => void add()}>{busy ? known.has(selected.id) ? "正在更新…" : "正在添加…" : known.has(selected.id) ? "确认更新快照" : "确认添加快照"}</button>
          <button className="ai-project-sources__button" type="button" disabled={busy} onClick={() => setConfirming(false)}>返回</button>
        </>}
      </div>}
      {feedback && <p role="status" className="ai-project-document-picker-feedback">{feedback}</p>}
    </div>
  </details>;
}
