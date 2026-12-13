export type ImageMaskPoint = { x: number; y: number };
export type ImageMaskStroke = { width: number; points: ImageMaskPoint[] };

/** Default overlay tint (greenish); callers may pass an opaque theme color instead. */
const DEFAULT_OVERLAY_COLOR = "rgba(34, 197, 94, 0.5)";
const MAX_CANVAS_AREA = 8388608;
const MAX_BLOB_BYTES = 4000000;

function clampUnit(value: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(value) ? value : 0));
}

function paintStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: readonly ImageMaskStroke[],
  width: number,
  height: number,
): void {
  const minSide = Math.min(width, height);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const stroke of strokes) {
    const lineWidth = Math.max(0.5, clampUnit(stroke.width) * minSide);
    const points = stroke.points;
    if (!points || points.length === 0) continue;
    if (points.length === 1) {
      const dot = points[0];
      ctx.beginPath();
      ctx.arc(clampUnit(dot.x) * width, clampUnit(dot.y) * height, lineWidth / 2, 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.lineWidth = lineWidth;
    ctx.beginPath();
    points.forEach((point, index) => {
      const x = clampUnit(point.x) * width;
      const y = clampUnit(point.y) * height;
      if (index === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
  }
}

/**
 * Draws selection strokes onto the canvas.
 * - overlay: paints the selection so it is visible on top of the artwork.
 * - mask: opaque black everywhere, strokes punched out to full transparency.
 */
export function drawImageMask(
  canvas: HTMLCanvasElement,
  strokes: readonly ImageMaskStroke[],
  mode: "overlay" | "mask",
  color: string = DEFAULT_OVERLAY_COLOR,
): void {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Could not acquire a 2D canvas context for the image mask.");
  const { width, height } = canvas;
  if (width <= 0 || height <= 0) return;

  ctx.save();
  ctx.clearRect(0, 0, width, height);
  ctx.globalAlpha = 1;
  if (mode === "mask") {
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = "#000";
    ctx.fillRect(0, 0, width, height);
    ctx.globalCompositeOperation = "destination-out";
    ctx.fillStyle = "rgba(0, 0, 0, 1)";
    ctx.strokeStyle = "rgba(0, 0, 0, 1)";
  } else {
    ctx.globalCompositeOperation = "source-over";
    ctx.fillStyle = color;
    ctx.strokeStyle = color;
  }
  paintStrokes(ctx, strokes, width, height);
  ctx.globalCompositeOperation = "source-over";
  ctx.restore();
}

/** Renders the selection to a PNG and returns its bare base64 payload. */
export async function buildImageEditMask(
  width: number,
  height: number,
  strokes: readonly ImageMaskStroke[],
): Promise<string> {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new Error(`Mask size must be positive integers, received ${width}x${height}.`);
  }
  if (width * height > MAX_CANVAS_AREA) {
    throw new Error(`Mask size ${width}x${height} exceeds the ${MAX_CANVAS_AREA}px limit.`);
  }
  if (strokes.length === 0) throw new Error("At least one mask stroke is required.");

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  drawImageMask(canvas, strokes, "mask");

  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(
      (result) => (result ? resolve(result) : reject(new Error("Failed to encode the mask as PNG."))),
      "image/png",
    );
  });
  if (blob.size >= MAX_BLOB_BYTES) {
    throw new Error(`Mask PNG is ${blob.size} bytes, above the ${MAX_BLOB_BYTES} byte limit.`);
  }

  const dataUrl = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("Failed to read the mask PNG."));
    reader.readAsDataURL(blob);
  });
  const separator = dataUrl.indexOf(",");
  if (separator < 0) throw new Error("Mask PNG produced an invalid data URL.");
  return dataUrl.slice(separator + 1);
}
