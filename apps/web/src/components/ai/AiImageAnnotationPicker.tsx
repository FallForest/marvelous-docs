import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from 'react';

import { buildImageEditMask } from '../../lib/ai/image-mask';
import '../../styles/ai-image-annotation.css';

export type AiImageAnnotationPickerProps = {
  url: string;
  width: number;
  height: number;
  onApply: (mask: string, prompt: string) => Promise<boolean>;
};

type AnnotationPin = {
  id: number;
  x: number;
  y: number;
  text: string;
};

const MAX_PINS = 6;
const MAX_NOTE_LENGTH = 240;
/** Normalized diameter of a single-point mask stroke. */
const STROKE_WIDTH = 0.18;
const STAGE_MAX_WIDTH = 640;
const PROMPT_HEADER = '请按以下标注编辑图片，尽量保留其余区域。';

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

const toPercentNumber = (value: number) => Math.round(clamp01(value) * 100);

export default function AiImageAnnotationPicker({
  url,
  width,
  height,
  onApply,
}: AiImageAnnotationPickerProps) {
  const [pins, setPins] = useState<AnnotationPin[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const nextIdRef = useRef(1);
  const pendingFocusRef = useRef<number | null>(null);
  const busyRef = useRef(false);
  const textareaRefs = useRef(new Map<number, HTMLTextAreaElement>());

  const safeWidth = Number.isFinite(width) && width > 0 ? width : 1;
  const safeHeight = Number.isFinite(height) && height > 0 ? height : 1;
  const stageWidth = Math.min(STAGE_MAX_WIDTH, Math.round(safeWidth));
  /** Relative diameter of the preview ring around a pin. */
  const ringSizePercent = STROKE_WIDTH * Math.min(1, safeHeight / safeWidth) * 100;

  // Focus the textarea of the annotation that was just created. Reading and
  // clearing the pending id inside the effect keeps this StrictMode-safe (the
  // doubly-invoked effect simply finds nothing left to focus).
  useEffect(() => {
    const id = pendingFocusRef.current;
    if (id === null) return;
    const node = textareaRefs.current.get(id);
    if (!node) return;
    pendingFocusRef.current = null;
    node.focus();
  });

  const prompt = useMemo(
    () =>
      [
        PROMPT_HEADER,
        ...pins.map(
          (pin, index) =>
            `${index + 1}. 画面左起 ${toPercentNumber(pin.x)}%、上起 ${toPercentNumber(
              pin.y,
            )}%：${pin.text.trim()}`,
        ),
      ].join('\n'),
    [pins],
  );

  const notesReady =
    pins.length > 0 && pins.every((pin) => pin.text.trim().length > 0);
  const canSend = notesReady && !busy;

  const handleStageClick = (event: MouseEvent<HTMLButtonElement>) => {
    if (pins.length >= MAX_PINS) return;
    const rect = event.currentTarget.getBoundingClientRect();
    // Keyboard activation (Enter/Space) reports detail 0: annotate the center.
    const keyboard = event.detail === 0;
    const x =
      keyboard || rect.width === 0
        ? 0.5
        : clamp01((event.clientX - rect.left) / rect.width);
    const y =
      keyboard || rect.height === 0
        ? 0.5
        : clamp01((event.clientY - rect.top) / rect.height);

    const id = nextIdRef.current;
    nextIdRef.current += 1;
    pendingFocusRef.current = id;
    setError(null);
    setPins((prev) =>
      prev.length >= MAX_PINS ? prev : [...prev, { id, x, y, text: '' }],
    );
  };

  const updateText = (id: number, text: string) => {
    setPins((prev) =>
      prev.map((pin) => (pin.id === id ? { ...pin, text } : pin)),
    );
  };

  const removePin = (id: number) => {
    textareaRefs.current.delete(id);
    setError(null);
    setPins((prev) => prev.filter((pin) => pin.id !== id));
  };

  const handleSend = async () => {
    if (!notesReady || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const mask = await buildImageEditMask(
        Math.round(safeWidth),
        Math.round(safeHeight),
        pins.map((pin) => ({
          width: STROKE_WIDTH,
          points: [{ x: pin.x, y: pin.y }],
        })),
      );
      const applied = await onApply(mask, prompt);
      if (!applied) {
        setError('未能应用这次修改，请重试；标注内容已保留。');
      }
    } catch {
      setError('生成标注蒙版失败，请重试；标注内容已保留。');
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <div className="ai-image-annotation">
      <div className="ai-image-annotation-content">
        <div
          className="ai-image-annotation-canvas"
          style={{ position: 'relative', width: `min(100%, ${stageWidth}px)` }}
        >
          <button
            type="button"
            className="ai-image-annotation-stage"
            style={{ width: `min(100%, ${stageWidth}px)` }}
            onClick={handleStageClick}
            disabled={busy}
            aria-label={
              pins.length >= MAX_PINS
                ? '标注数量已达上限 6 个'
                : '点击图片添加标注'
            }
            aria-describedby="ai-image-annotation-hint"
          >
            <img
              className="ai-image-annotation-image"
              src={url}
              alt="待标注的图片"
              style={{
                width: '100%',
                height: 'auto',
                display: 'block',
                border: 'none',
                padding: 0,
              }}
              draggable={false}
            />
          </button>
          <div
            className="ai-image-annotation-pins"
            aria-hidden="true"
            style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
          >
            {pins.map((pin, index) => (
              <span
                key={pin.id}
                className="ai-image-annotation-pin-anchor"
                style={{
                  position: 'absolute',
                  left: `${clamp01(pin.x) * 100}%`,
                  top: `${clamp01(pin.y) * 100}%`,
                  width: `${ringSizePercent}%`,
                  aspectRatio: '1 / 1',
                  transform: 'translate(-50%, -50%)',
                }}
              >
                <span className="ai-image-annotation-pin">
                  <span className="ai-image-annotation-pin-number">
                    {index + 1}
                  </span>
                </span>
              </span>
            ))}
          </div>
        </div>

        <div className="ai-image-annotation-panel">
          <div className="ai-image-annotation-notes">
            {pins.length === 0 ? (
              <p className="ai-image-annotation-empty">
                点击图片上的位置添加标注。
              </p>
            ) : (
              <ol className="ai-image-annotation-note-list">
                {pins.map((pin, index) => {
                  const noteId = `ai-image-annotation-note-${pin.id}`;
                  const label = `标注 ${index + 1}`;
                  return (
                    <li key={pin.id} className="ai-image-annotation-note">
                      <div className="ai-image-annotation-note-head">
                        <label
                          className="ai-image-annotation-note-label"
                          htmlFor={noteId}
                        >
                          {label}
                        </label>
                        <button
                          type="button"
                          className="ai-image-annotation-remove"
                          onClick={() => removePin(pin.id)}
                          disabled={busy}
                          aria-label={`删除标注 ${index + 1}`}
                        >
                          删除
                        </button>
                      </div>
                      <textarea
                        id={noteId}
                        className="ai-image-annotation-note-input"
                        value={pin.text}
                        maxLength={MAX_NOTE_LENGTH}
                        rows={2}
                        disabled={busy}
                        placeholder="描述这里的修改，例如：换成蓝色"
                        onChange={(event) =>
                          updateText(pin.id, event.target.value)
                        }
                        ref={(node) => {
                          if (node) textareaRefs.current.set(pin.id, node);
                          else textareaRefs.current.delete(pin.id);
                        }}
                      />
                    </li>
                  );
                })}
              </ol>
            )}
          </div>

          {error ? (
            <p className="ai-image-annotation-error" role="alert">
              {error}
            </p>
          ) : null}

          <div className="ai-image-annotation-actions">
            <button
              type="button"
              className="ai-image-annotation-send"
              onClick={handleSend}
              disabled={!canSend}
              aria-busy={busy}
            >
              发送修改
            </button>
          </div>

          <p
            id="ai-image-annotation-hint"
            className="ai-image-annotation-hint"
          >
            {pins.length >= MAX_PINS
              ? '最多添加 6 个标注，删除后可重新添加。'
              : '点击图片添加标注，最多 6 个；每个标注都需要填写说明。'}
          </p>
        </div>
      </div>
    </div>
  );
}