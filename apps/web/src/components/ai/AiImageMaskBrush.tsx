import { useRef, useState } from "react";
import { useImageMaskSelection } from "../../hooks/useImageMaskSelection";

type AiImageMaskBrushProps = {
  url: string;
  width: number;
  height: number;
  onApply: (maskBase64: string) => void;
};

export default function AiImageMaskBrush({ url, width, height, onApply }: AiImageMaskBrushProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [applying, setApplying] = useState(false);
  const {
    brushSize,
    setBrushSize,
    hasSelection,
    canRedo,
    undo,
    redo,
    clear,
    buildMask,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  } = useImageMaskSelection(canvasRef, width, height);

  const scale = Math.min(1, 1024 / Math.max(width, height, 1));
  const canvasWidth = Math.max(1, Math.round(width * scale));
  const canvasHeight = Math.max(1, Math.round(height * scale));
  const aspectRatio = canvasWidth / canvasHeight;

  const handleApply = async () => {
    setError(null);
    setApplying(true);
    try {
      const payload = await buildMask();
      if (typeof payload !== "string" || payload.length === 0) {
        throw new Error("empty mask payload");
      }
      onApply(payload);
    } catch {
      setError("选区生成失败，请重新涂抹后再试。");
    } finally {
      setApplying(false);
    }
  };

  return (
    <div className="ai-image-mask-root">
      <div
        className="ai-image-mask-stage"
        style={{
          aspectRatio,
          width: `min(100%, calc(max(100px, 100dvh - 250px) * ${aspectRatio}))`,
        }}
      >
        <img src={url} alt="原图" className="ai-image-mask-source" />
        <canvas
          ref={canvasRef}
          className="ai-image-mask-canvas"
          width={canvasWidth}
          height={canvasHeight}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
        />
      </div>
      <div className="ai-image-mask-controls">
        <label className="ai-image-mask-brush">
          画笔大小
          <input
            type="range"
            min={8}
            max={80}
            value={brushSize}
            onChange={(event) => setBrushSize(Number(event.target.value))}
          />
        </label>
        <button type="button" onClick={undo} disabled={!hasSelection}>
          撤销
        </button>
        <button type="button" onClick={redo} disabled={!canRedo}>
          重做
        </button>
        <button type="button" onClick={clear} disabled={!hasSelection}>
          清除
        </button>
        <button type="button" onClick={handleApply} disabled={!hasSelection || applying}>
          使用选区
        </button>
      </div>
      {error && (
        <p role="alert" className="ai-image-mask-error">
          {error}
        </p>
      )}
    </div>
  );
}
