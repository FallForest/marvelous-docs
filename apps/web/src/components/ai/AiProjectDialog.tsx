import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type SyntheticEvent,
} from "react";
import { createFocusReturn } from "../../lib/focus";
import type { AiProject, AiProjectInput, AiProjectMemoryMode } from "../../lib/ai";
import Select from "../ui/Select";
import "../../styles/ai-projects.css";

const NAME_LIMIT = 80;
const INSTRUCTIONS_LIMIT = 4000;

/** The three memory choices, in the order the form offers them. */
const MEMORY_OPTIONS: ReadonlyArray<{ value: AiProjectMemoryMode; label: string }> = [
  { value: "project-only", label: "仅项目记忆" },
  { value: "default", label: "默认记忆" },
  { value: "off", label: "关闭跨对话参考" },
];

/** Help shown for the selected memory scope. */
const AUTOMATIC_MEMORY_HELP = "同时开启全局设置中的“参考我保存的记忆”和“参考历史对话”后，文本提问会自动提炼本项目的历史对话，并随对话变化更新记忆。";

const MEMORY_HELP: Record<AiProjectMemoryMode, string> = {
  "project-only": "参考范围限于本项目（含已保存的项目记忆）。" + AUTOMATIC_MEMORY_HELP,
  default: "包含已保存的项目记忆，也可按全局设置参考账号记忆和历史。" + AUTOMATIC_MEMORY_HELP,
  off: "不参考跨对话内容和项目记忆；回答只使用当前对话、项目指令和项目资料。",
};

/** Older records have no stored choice, and the safest reading is no recall. */
function memoryModeOf(project: AiProject): AiProjectMemoryMode {
  return project.memoryMode ?? "off";
}

/**
 * One actionable message per operation. A rejected or refused request shows
 * this instead of the server's own text: the writer needs to know what to do,
 * not what the backend logged.
 */
const FAILURE = {
  create: "未能创建项目，请检查网络后重试。",
  save: "未能保存项目设置，请检查网络后重试。",
  delete: "未能删除项目，请稍后重试。",
  move: "未能移动对话，请稍后重试。",
} as const;

export type AiProjectDialogProps =
  | {
      kind: "create";
      onSave: (input: AiProjectInput) => Promise<boolean>;
      onClose: () => void;
    }
  | {
      kind: "settings";
      project: AiProject;
      onSave: (input: AiProjectInput) => Promise<boolean>;
      onDelete: () => Promise<boolean>;
      onClose: () => void;
    }
  | {
      kind: "move";
      projects: readonly AiProject[];
      projectId: string | null;
      onMove: (id: string | null) => Promise<boolean>;
      onClose: () => void;
    };

/**
 * Create, edit, or move a conversation between AI projects.
 *
 * The surface is one native <dialog>: `showModal()` supplies the top layer and
 * its focus trap, and `createFocusReturn` hands focus back to the trigger when
 * the caller unmounts it. Escape is consumed here so a project dialog opened
 * from the assistant never also closes the assistant behind it. A submission
 * resolves `true` only when the caller accepted it; `false`, a rejection, or a
 * validation failure keeps every field exactly as the writer left it and raises
 * an actionable inline alert. The one exception is a delete in flight, which
 * owns Escape until it settles.
 */
export default function AiProjectDialog(props: AiProjectDialogProps) {
  const { onClose } = props;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const closedRef = useRef(false);
  const pendingRef = useRef(false);

  // A pre-sharing project has no stored role and belongs to its only caller.
  // An edit member may change instructions only; a chat member gets no
  // settings surface at all, but the fields still stay locked if one is
  // mounted by a stale caller.
  const role = props.kind === "settings" ? props.project.role ?? "owner" : "owner";
  const shared = props.kind === "settings" && props.project.isShared === true;
  const canEditProject = role === "owner" || role === "edit";
  const canEditName = role === "owner";
  const memoryLocked = role !== "owner" || shared;

  const [name, setName] = useState(props.kind === "settings" ? props.project.name : "");
  const [instructions, setInstructions] = useState(
    props.kind === "settings" ? props.project.instructions : "",
  );
  // A new project starts inside its own project; an existing record without a
  // stored choice is treated as off. A shared project is always project-only,
  // whatever an older row may have stored. The move form never renders this.
  const [memoryMode, setMemoryMode] = useState<AiProjectMemoryMode>(
    props.kind === "settings"
      ? shared
        ? "project-only"
        : memoryModeOf(props.project)
      : props.kind === "create"
        ? "project-only"
        : "off",
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [target, setTarget] = useState<string | null>(
    props.kind === "move" ? props.projectId : null,
  );
  // A delete in flight owns the surface: dismissing it would hide the outcome
  // the writer is waiting for, so Escape and the close buttons wait it out.
  const deleting = pending && props.kind === "settings" && confirmingDelete;

  const titleId = useId();
  const nameId = useId();
  const instructionsId = useId();
  const memoryModeId = useId();
  const memoryHelpId = useId();
  const errorId = useId();

  const close = useCallback(() => {
    if (closedRef.current) return;
    const dialog = dialogRef.current;
    if (!dialog?.open) return;
    closedRef.current = true;
    dialog.close();
    // The caller unmounts this dialog, so the mount effect cleanup restores
    // focus. Restoring here as well would hand it back twice.
    onClose();
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusReturn = createFocusReturn();
    focusReturn.record();
    // StrictMode runs mount, cleanup, then mount again. The cleanup marks the
    // dialog closed, so a fresh mount has to clear that before showing it.
    closedRef.current = false;
    if (!dialog.open) dialog.showModal();
    const initial =
      props.kind === "move"
        ? dialog.querySelector<HTMLElement>("[data-initial-focus='true']") ??
          dialog.querySelector<HTMLElement>(".ai-project-dialog__close")
        : nameRef.current && !nameRef.current.disabled
          ? nameRef.current
          : dialog.querySelector<HTMLElement>(
            "textarea:not([disabled]), select:not([disabled]), .ai-project-dialog__close",
          );
    initial?.focus({ preventScroll: true });
    return () => {
      closedRef.current = true;
      // Close the native dialog first: focus cannot return while the modal
      // still holds the focus trap.
      if (dialog.open) dialog.close();
      focusReturn.restore({ overlay: dialog });
    };
    // The dialog opens once per mounted instance; changing `kind` remounts it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (deleting) return;
    close();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.key !== "Escape") return;
    // The assistant's outer dialog also listens for Escape. Consume the press
    // here so one key never tears down both surfaces.
    event.preventDefault();
    event.stopPropagation();
    if (deleting) return;
    close();
  };

  async function saveProject() {
    if (props.kind === "move" || pendingRef.current) return;
    // A chat member has no writable field; a stale mount must not issue a PUT
    // the server would refuse anyway.
    if (props.kind === "settings" && !canEditProject) {
      setError("你没有修改这个项目的权限。");
      return;
    }
    const cleanName = name.trim();
    if (!cleanName) {
      setError("请输入项目名称。");
      nameRef.current?.focus();
      return;
    }
    if (cleanName.length > NAME_LIMIT) {
      setError(`项目名称不能超过 ${NAME_LIMIT} 个字符。`);
      nameRef.current?.focus();
      return;
    }
    if (instructions.length > INSTRUCTIONS_LIMIT) {
      setError(`项目指令不能超过 ${INSTRUCTIONS_LIMIT} 个字符。`);
      return;
    }

    pendingRef.current = true;
    setPending(true);
    setError("");
    const failure = props.kind === "create" ? FAILURE.create : FAILURE.save;
    const { onSave } = props;
    try {
      const accepted = await onSave({
        name: cleanName,
        instructions: instructions.trim(),
        // Shared projects are locked to project-only memory; sending anything
        // else would be refused by the server, so the same value is sent even
        // from an owner whose select is disabled.
        memoryMode: shared ? "project-only" : memoryMode,
      });
      // A refusal leaves the project list alone, so the form stays open with
      // every field intact and says what to do next.
      if (accepted) close();
      else if (!closedRef.current) setError(failure);
    } catch {
      if (!closedRef.current) setError(failure);
    } finally {
      pendingRef.current = false;
      if (!closedRef.current) setPending(false);
    }
  }

  async function deleteProject() {
    if (props.kind !== "settings" || role !== "owner" || pendingRef.current) return;
    pendingRef.current = true;
    setPending(true);
    setError("");
    const { onDelete } = props;
    try {
      const accepted = await onDelete();
      if (accepted) close();
      else if (!closedRef.current) setError(FAILURE.delete);
    } catch {
      if (!closedRef.current) setError(FAILURE.delete);
    } finally {
      pendingRef.current = false;
      if (!closedRef.current) setPending(false);
    }
  }

  async function moveConversation() {
    if (props.kind !== "move" || pendingRef.current) return;
    if (target === props.projectId) return;
    pendingRef.current = true;
    setPending(true);
    setError("");
    const { onMove } = props;
    try {
      const accepted = await onMove(target);
      if (accepted) close();
      else if (!closedRef.current) setError(FAILURE.move);
    } catch {
      if (!closedRef.current) setError(FAILURE.move);
    } finally {
      pendingRef.current = false;
      if (!closedRef.current) setPending(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (props.kind === "move") void moveConversation();
    else void saveProject();
  }

  const heading =
    props.kind === "create" ? "新建项目" : props.kind === "settings" ? "项目设置" : "移动到项目";
  const subtitle =
    props.kind === "create"
      ? "给项目取一个名称，写下其中对话要长期遵循的指令。"
      : props.kind === "settings"
        ? props.project.name + (shared ? " · 共享项目" : "")
        : "选择一个项目，或把这段对话移出项目。";
  const moveUnchanged = props.kind === "move" && target === props.projectId;

  return (
    <dialog
      ref={dialogRef}
      className="ai-project-dialog"
      aria-labelledby={titleId}
      aria-modal="true"
      aria-busy={pending}
      onCancel={onCancel}
      onKeyDown={onKeyDown}
    >
      <header className="ai-project-dialog__header">
        <div className="ai-project-dialog__heading">
          <h2 id={titleId} className="ai-project-dialog__title">
            {heading}
          </h2>
          <p className="ai-project-dialog__subtitle" title={props.kind === "settings" ? props.project.name : undefined}>
            {subtitle}
          </p>
        </div>
        <button
          type="button"
          className="ai-project-dialog__close"
          aria-label="关闭"
          disabled={deleting}
          onClick={close}
        >
          关闭
        </button>
      </header>

      <form className="ai-project-dialog__form" onSubmit={submit} noValidate>
        {props.kind !== "move" ? (
          <div className="ai-project-dialog__body">
            <div className="ai-project-dialog__field">
              <div className="ai-project-dialog__field-head">
                <label className="ai-project-dialog__label" htmlFor={nameId}>
                  项目名称
                </label>
                <span className="ai-project-dialog__count" aria-hidden="true">
                  {name.length}/{NAME_LIMIT}
                </span>
              </div>
              <input
                ref={nameRef}
                id={nameId}
                className="ai-project-dialog__input"
                value={name}
                maxLength={NAME_LIMIT}
                required
                aria-required="true"
                aria-describedby={error ? errorId : undefined}
                autoComplete="off"
                placeholder="例如：产品发布计划"
                disabled={!canEditName}
                onChange={(event) => {
                  setName(event.target.value);
                  if (error) setError("");
                }}
              />
            </div>

            <div className="ai-project-dialog__field">
              <div className="ai-project-dialog__field-head">
                <label className="ai-project-dialog__label" htmlFor={instructionsId}>
                  项目指令
                </label>
                <span className="ai-project-dialog__count" aria-hidden="true">
                  {instructions.length}/{INSTRUCTIONS_LIMIT}
                </span>
              </div>
              <textarea
                id={instructionsId}
                className="ai-project-dialog__textarea"
                value={instructions}
                maxLength={INSTRUCTIONS_LIMIT}
                rows={6}
                aria-describedby={error ? errorId : undefined}
                placeholder="选填。例如：回答时先给结论，再给出可执行的步骤。"
                disabled={!canEditProject}
                onChange={(event) => {
                  setInstructions(event.target.value);
                  if (error) setError("");
                }}
              />
            </div>

            <div className="ai-project-dialog__field">
              <label className="ai-project-dialog__label" htmlFor={memoryModeId}>
                项目记忆范围
              </label>
              <Select
                label="项目记忆范围"
                id={memoryModeId}
                className="ai-project-dialog__select"
                value={memoryMode}
                options={MEMORY_OPTIONS}
                disabled={memoryLocked}
                describedBy={error ? `${memoryHelpId} ${errorId}` : memoryHelpId}
                onValueChange={(value) => {
                  setMemoryMode(value as AiProjectMemoryMode);
                  if (error) setError("");
                }}
              />
              <p className="ai-project-dialog__help" id={memoryHelpId}>
                {shared
                  ? "共享项目使用“仅项目记忆”。" + AUTOMATIC_MEMORY_HELP
                  : memoryLocked
                    ? "只有项目所有者可以修改记忆设置。"
                    : MEMORY_HELP[memoryMode]}
              </p>
              {props.kind === "settings" && role === "edit" && (
                <p className="ai-project-dialog__help" role="note">
                  作为编辑成员，你可以修改项目指令；名称、记忆和删除仅项目所有者可操作。
                </p>
              )}
            </div>

            {props.kind === "settings" && role === "owner" && (confirmingDelete ? (
                <div
                  className="ai-project-dialog__delete-confirm"
                  role="group"
                  aria-label="确认删除项目"
                >
                  <p className="ai-project-dialog__delete-copy">
                    删除后，该项目及其所有对话都会被永久删除，且无法恢复。
                  </p>
                  <div className="ai-project-dialog__delete-actions">
                    <button
                      type="button"
                      className="ai-project-dialog__secondary"
                      disabled={pending}
                      onClick={() => setConfirmingDelete(false)}
                    >
                      不删除
                    </button>
                    <button
                      type="button"
                      className="ai-project-dialog__danger"
                      disabled={pending}
                      onClick={() => void deleteProject()}
                    >
                      {pending ? "删除中…" : "确认删除"}
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  className="ai-project-dialog__delete"
                  disabled={pending}
                  onClick={() => {
                    setError("");
                    setConfirmingDelete(true);
                  }}
                >
                  删除项目
                </button>
              ))}
          </div>
        ) : (
          <div className="ai-project-dialog__body">
            <div
              className="ai-project-dialog__move-list"
              role="listbox"
              aria-label="选择项目"
              aria-describedby={error ? errorId : undefined}
            >
              {props.projectId !== null && (
                <button
                  type="button"
                  role="option"
                  aria-selected={target === null}
                  data-initial-focus={target === null ? "true" : undefined}
                  className={
                    "ai-project-dialog__option" +
                    (target === null ? " is-selected" : "")
                  }
                  onClick={() => {
                    setTarget(null);
                    if (error) setError("");
                  }}
                >
                  <span className="ai-project-dialog__option-name">移出项目</span>
                  <span className="ai-project-dialog__option-note">不归入任何项目</span>
                </button>
              )}
              {props.projects.map((project) => {
                const selected = target === project.id;
                return (
                  <button
                    key={project.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    data-initial-focus={selected ? "true" : undefined}
                    className={
                      "ai-project-dialog__option" + (selected ? " is-selected" : "")
                    }
                    onClick={() => {
                      setTarget(project.id);
                      if (error) setError("");
                    }}
                  >
                    <span className="ai-project-dialog__option-name">{project.name}</span>
                    {project.id === props.projectId && (
                      <span className="ai-project-dialog__option-note">当前项目</span>
                    )}
                  </button>
                );
              })}
              {props.projects.length === 0 && props.projectId === null && (
                <p className="ai-project-dialog__empty">暂无可选项目。</p>
              )}
            </div>
          </div>
        )}

        {error && (
          <p className="ai-project-dialog__error" id={errorId} role="alert">
            {error}
          </p>
        )}

        <footer className="ai-project-dialog__footer">
          <div className="ai-project-dialog__footer-actions">
            <button
              type="button"
              className="ai-project-dialog__secondary"
              disabled={deleting}
              onClick={close}
            >
              取消
            </button>
            <button
              type="submit"
              className="ai-project-dialog__primary"
              disabled={pending || moveUnchanged || (props.kind === "settings" && !canEditProject)}
            >
              {props.kind === "create"
                ? pending
                  ? "创建中…"
                  : "创建项目"
                : props.kind === "settings"
                  ? pending
                    ? "保存中…"
                    : "保存项目"
                  : pending
                    ? "移动中…"
                    : "移动对话"}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}
