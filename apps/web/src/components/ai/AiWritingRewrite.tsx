import {
  useEffect,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import {
  requestWritingRewrite,
  type AiWritingRewriteSettings,
} from '../../lib/ai/writing-rewrite';
import '../../styles/ai-writing-rewrite.css';

type RewriteStatus = 'idle' | 'streaming' | 'completed' | 'error';

const STALE_TARGET_NOTICE = '选中的文字已更改，请重新选择。';

type Props = {
  source: string;
  settings: AiWritingRewriteSettings;
  targetChanged?: boolean;
  onApply: (replacement: string) => boolean;
  onClose: () => void;
};

export default function AiWritingRewrite({
  source,
  settings,
  targetChanged = false,
  onApply,
  onClose,
}: Props) {
  const [instruction, setInstruction] = useState('');
  const [preview, setPreview] = useState('');
  const [previewRequirement, setPreviewRequirement] = useState('');
  const [status, setStatus] = useState<RewriteStatus>('idle');
  const [notice, setNotice] = useState('');
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const busy = status === 'streaming';
  const hasPreview = preview.trim().length > 0;
  const canApply =
    !targetChanged &&
    status === 'completed' &&
    preview.trim().length > 0 &&
    previewRequirement === instruction.trim();

  useEffect(() => {
    // The shared Dialog focuses its own initial target first; deferring one frame
    // lets that initial focus settle before the form takes focus.
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    return () => {
      const controller = controllerRef.current;
      controllerRef.current = null;
      controller?.abort();
    };
  }, []);

  const abortActive = () => {
    const controller = controllerRef.current;
    controllerRef.current = null;
    controller?.abort();
  };

  const clearResult = () => {
    setPreview('');
    setPreviewRequirement('');
    setStatus('idle');
  };

  const handleClose = () => {
    abortActive();
    onClose();
  };

  const handleRequirementChange = (event: ChangeEvent<HTMLTextAreaElement>) => {
    setInstruction(event.target.value);
    // A different requirement invalidates any in-flight or finished rewrite.
    abortActive();
    clearResult();
    setNotice('');
  };

  const handleStop = () => {
    if (!controllerRef.current) return;
    abortActive();
    clearResult();
    setNotice('已停止改写。');
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (targetChanged) {
      setNotice(STALE_TARGET_NOTICE);
      return;
    }
    if (controllerRef.current) return;
    const requirement = instruction.trim();
    if (!requirement) {
      setNotice('请填写改写要求。');
      inputRef.current?.focus();
      return;
    }

    const controller = new AbortController();
    controllerRef.current = controller;
    const current = () => controllerRef.current === controller && !controller.signal.aborted;
    setPreview('');
    setPreviewRequirement('');
    setNotice('');
    setStatus('streaming');

    try {
      const result: string = await requestWritingRewrite(
        settings,
        source,
        requirement,
        controller.signal,
        (text: string) => {
          if (current()) setPreview(text);
        },
      );
      if (!current()) return;
      if (!result.trim()) {
        setStatus('error');
        setNotice('未生成可应用的改写结果。');
        return;
      }
      setPreview(result);
      setPreviewRequirement(requirement);
      setStatus('completed');
    } catch (cause) {
      if (!current()) return;
      setPreview('');
      setPreviewRequirement('');
      setStatus('error');
      setNotice(cause instanceof Error && cause.message ? cause.message : '改写失败，请稍后重试。');
    } finally {
      if (controllerRef.current === controller) controllerRef.current = null;
    }
  };

  const handleApply = () => {
    if (!canApply) return;
    if (!onApply(preview)) {
      setStatus('error');
      setNotice('所选文字已更改，未应用改写。');
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    handleClose();
  };

  return (
    <section className="ai-writing-rewrite" aria-label="AI 改写" onKeyDown={handleKeyDown}>
      <p className="ai-writing-rewrite-label">选中的原文</p>
      <p className="ai-writing-rewrite-source">{source}</p>
      <form onSubmit={handleSubmit}>
        <label className="ai-writing-rewrite-label">
          改写要求
          <textarea
            ref={inputRef}
            className="ai-writing-rewrite-textarea"
            rows={2}
            value={instruction}
            onChange={handleRequirementChange}
            disabled={busy}
          />
        </label>
        <div className="ai-writing-rewrite-actions">
          <button type="submit" disabled={busy || targetChanged}>生成改写</button>
          {busy ? <button type="button" onClick={handleStop}>停止改写</button> : null}
        </div>
      </form>
      {targetChanged ? (
        <p className="ai-writing-rewrite-error" role="alert">{STALE_TARGET_NOTICE}</p>
      ) : null}
      {hasPreview ? <p className="ai-writing-rewrite-label">改写预览</p> : null}
      {hasPreview ? (
        <pre className="ai-writing-rewrite-preview" aria-busy={busy}>{preview}</pre>
      ) : null}
      <div className="ai-writing-rewrite-actions">
        <button type="button" className="primary-btn" onClick={handleApply} disabled={!canApply}>应用改写</button>
        <button type="button" onClick={handleClose}>关闭改写</button>
      </div>
      {/* The live region stays mounted so every state change is announced; only
          the working state earns screen space once a preview is on screen. */}
      <p
        role="status"
        aria-live="polite"
        className={busy || status === 'error' ? undefined : 'visually-hidden'}
      >
        {busy ? '正在改写…' : status === 'completed' ? '改写完成。' : status === 'error' ? '改写失败。' : '等待改写。'}
      </p>
      {notice ? <p className="ai-writing-rewrite-error" role="alert">{notice}</p> : null}
    </section>
  );
}