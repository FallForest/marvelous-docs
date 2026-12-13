import {
  useEffect,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from 'react';
import {
  drawImageMask,
  buildImageEditMask,
  type ImageMaskStroke,
} from '../lib/ai/image-mask';

type Point = { x: number; y: number };
type ActiveStroke = { pointerId: number; stroke: ImageMaskStroke };
type MaskHistory = { strokes: ImageMaskStroke[]; redo: ImageMaskStroke[] };

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

const pointFromEvent = (
  event: PointerEvent<HTMLCanvasElement>,
  rect: DOMRect,
): Point => ({
  x: clamp01((event.clientX - rect.left) / rect.width),
  y: clamp01((event.clientY - rect.top) / rect.height),
});

export function useImageMaskSelection(
  canvasRef: RefObject<HTMLCanvasElement>,
  width: number,
  height: number,
) {
  const [brushSize, setBrushSize] = useState(24);
  const [history, setHistory] = useState<MaskHistory>({ strokes: [], redo: [] });
  const activeRef = useRef<ActiveStroke | null>(null);

  const redraw = (extra?: ImageMaskStroke) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const strokes = extra ? [...history.strokes, extra] : history.strokes;
    drawImageMask(canvas, strokes, 'overlay');
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    drawImageMask(canvas, history.strokes, 'overlay');
  }, [canvasRef, history.strokes, width, height]);

  const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas || activeRef.current || !event.isPrimary || event.button !== 0) {
      return;
    }
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const brush = Math.min(
      1,
      Math.max(0.001, brushSize / Math.min(rect.width, rect.height)),
    );
    const stroke: ImageMaskStroke = {
      points: [pointFromEvent(event, rect)],
      width: brush,
    };
    activeRef.current = { pointerId: event.pointerId, stroke };
    canvas.setPointerCapture(event.pointerId);
    redraw(stroke);
  };

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const active = activeRef.current;
    const canvas = canvasRef.current;
    if (!active || !canvas || active.pointerId !== event.pointerId) return;
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    active.stroke.points.push(pointFromEvent(event, rect));
    redraw(active.stroke);
  };

  const onPointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    const active = activeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const canvas = canvasRef.current;
    if (canvas?.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
    activeRef.current = null;
    const stroke = active.stroke;
    setHistory((current) => ({
      strokes: [...current.strokes, stroke],
      redo: [],
    }));
  };

  const onPointerCancel = (event: PointerEvent<HTMLCanvasElement>) => {
    const active = activeRef.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const canvas = canvasRef.current;
    if (canvas?.hasPointerCapture(event.pointerId)) {
      canvas.releasePointerCapture(event.pointerId);
    }
    activeRef.current = null;
    redraw();
  };

  const undo = () => {
    if (activeRef.current) return;
    setHistory((current) => {
      if (!current.strokes.length) return current;
      const stroke = current.strokes[current.strokes.length - 1];
      return {
        strokes: current.strokes.slice(0, -1),
        redo: [...current.redo, stroke],
      };
    });
  };

  const redo = () => {
    if (activeRef.current) return;
    setHistory((current) => {
      if (!current.redo.length) return current;
      const stroke = current.redo[current.redo.length - 1];
      return {
        strokes: [...current.strokes, stroke],
        redo: current.redo.slice(0, -1),
      };
    });
  };

  const clear = () => {
    const active = activeRef.current;
    const canvas = canvasRef.current;
    if (active && canvas?.hasPointerCapture(active.pointerId)) {
      canvas.releasePointerCapture(active.pointerId);
    }
    activeRef.current = null;
    setHistory({ strokes: [], redo: [] });
  };

  const buildMask = () =>
    buildImageEditMask(width, height, history.strokes);

  return {
    brushSize,
    setBrushSize,
    hasSelection: history.strokes.length > 0,
    canRedo: history.redo.length > 0,
    undo,
    redo,
    clear,
    buildMask,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel,
  };
}

export default useImageMaskSelection;
