"use client";

import { useEffect, useRef } from "react";
import { calculateExplore, type AiExploreTopic } from "../../lib/ai/explore";

type AiExplorePlotProps = {
  topic: AiExploreTopic;
  values: Record<string, number>;
};

type Palette = {
  accent: string;
  accentStrong: string;
  text: string;
  muted: string;
  neutral: string;
  surface: string;
};

const WIDTH = 440;
const HEIGHT = 220;
const SANS = "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', sans-serif";

function readPalette(canvas: HTMLCanvasElement): Palette {
  const css = getComputedStyle(canvas);
  const host = canvas.closest("[data-theme]");
  const theme = host?.getAttribute("data-theme");
  const dark = theme ? theme === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  const read = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;

  return {
    accent: read("--accent", dark ? "#5eead4" : "#0d9488"),
    accentStrong: read("--accent-strong", dark ? "#99f6e4" : "#0f766e"),
    text: read("--text", dark ? "#e2e8f0" : "#0f172a"),
    muted: read("--text-muted", dark ? "#94a3b8" : "#64748b"),
    neutral: read("--border", dark ? "#334155" : "#cbd5e1"),
    surface: read("--surface", dark ? "#0f172a" : "#ffffff"),
  };
}

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, Number.isFinite(value) ? value : min));
}

function pressureAt(topic: AiExploreTopic, values: Record<string, number>, volume: number) {
  const value = Number(calculateExplore(topic, { ...values, v: volume }));
  return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function niceStep(raw: number) {
  const safe = Math.max(raw, 1e-6);
  const magnitude = 10 ** Math.floor(Math.log10(safe));
  const normalized = safe / magnitude;
  const nice =
    normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 2.5 ? 2.5 : normalized <= 5 ? 5 : 10;
  return nice * magnitude;
}

function formatTick(value: number) {
  if (value >= 1000) return `${(value / 1000).toFixed(value % 1000 === 0 ? 0 : 1)}k`;
  if (value >= 10) return `${Math.round(value)}`;
  if (value >= 1) return `${Math.round(value * 10) / 10}`;
  return `${Math.round(value * 100) / 100}`;
}

function drawTriangle(
  ctx: CanvasRenderingContext2D,
  values: Record<string, number>,
  colors: Palette,
) {
  const unit = 140 / 12;
  const legA = clamp(values.a ?? 8, 1, 12);
  const legB = clamp(values.b ?? 9, 1, 12);
  const ax = 144;
  const ay = 176;
  const bx = ax + legB * unit;
  const by = ay;
  const cx = ax;
  const cy = ay - legA * unit;

  ctx.save();
  ctx.beginPath();
  ctx.moveTo(ax, ay);
  ctx.lineTo(bx, by);
  ctx.lineTo(cx, cy);
  ctx.closePath();
  ctx.fillStyle = colors.accent;
  ctx.globalAlpha = 0.12;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = colors.accentStrong;
  ctx.lineWidth = 2;
  ctx.lineJoin = "round";
  ctx.stroke();

  const mark = Math.min(9, (unit * legA) / 2, (unit * legB) / 2);
  ctx.beginPath();
  ctx.moveTo(ax + mark, ay);
  ctx.lineTo(ax + mark, ay - mark);
  ctx.lineTo(ax, ay - mark);
  ctx.strokeStyle = colors.muted;
  ctx.lineWidth = 1.4;
  ctx.stroke();

  ctx.fillStyle = colors.text;
  ctx.font = `600 17px ui-serif, Georgia, serif`;
  ctx.textAlign = "right";
  ctx.textBaseline = "middle";
  ctx.fillText("a", ax - 7, (ay + cy) / 2);

  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillText("b", (ax + bx) / 2, ay + 6);

  const dx = bx - cx;
  const dy = by - cy;
  const length = Math.hypot(dx, dy) || 1;
  ctx.textBaseline = "middle";
  ctx.fillText(
    "c",
    (bx + cx) / 2 + (dy / length) * 13,
    (by + cy) / 2 - (dx / length) * 13,
  );
  ctx.restore();
}

function drawCircleShape(
  ctx: CanvasRenderingContext2D,
  values: Record<string, number>,
  colors: Palette,
) {
  const unit = 79 / 12;
  const radiusValue = clamp(values.r ?? 8, 1, 12);
  const radius = radiusValue * unit;
  const cx = WIDTH / 2;
  const cy = HEIGHT / 2;

  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, radius, 0, Math.PI * 2);
  ctx.fillStyle = colors.accent;
  ctx.globalAlpha = 0.12;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.strokeStyle = colors.accentStrong;
  ctx.lineWidth = 2;
  ctx.stroke();

  const angle = -Math.PI / 4;
  const edgeX = cx + Math.cos(angle) * radius;
  const edgeY = cy + Math.sin(angle) * radius;
  ctx.beginPath();
  ctx.moveTo(cx, cy);
  ctx.lineTo(edgeX, edgeY);
  ctx.strokeStyle = colors.muted;
  ctx.lineWidth = 1.4;
  ctx.stroke();

  ctx.beginPath();
  ctx.arc(cx, cy, 2.4, 0, Math.PI * 2);
  ctx.fillStyle = colors.muted;
  ctx.fill();

  ctx.fillStyle = colors.text;
  ctx.font = `600 17px ui-serif, Georgia, serif`;
  ctx.textAlign = "left";
  ctx.textBaseline = "middle";
  ctx.fillText("r", (cx + edgeX) / 2 + 6, (cy + edgeY) / 2 - 6);
  ctx.restore();
}

function drawGasPlot(
  ctx: CanvasRenderingContext2D,
  topic: AiExploreTopic,
  values: Record<string, number>,
  colors: Palette,
) {
  const left = 54;
  const right = 424;
  const top = 23;
  const bottom = 178;
  const p5 = pressureAt(topic, values, 5);
  const step = niceStep(Math.max(p5, 1) / 4);
  const ticks = Math.max(4, Math.ceil((p5 + step * 0.5) / step));
  const yUpper = step * ticks;
  const x = (volume: number) => left + ((volume - 5) / 95) * (right - left);
  const y = (pressure: number) =>
    bottom - (Math.min(Math.max(pressure, 0), yUpper) / yUpper) * (bottom - top);

  ctx.save();
  ctx.font = `500 15px ${SANS}`;
  ctx.textBaseline = "middle";
  ctx.textAlign = "right";

  for (let index = 0; index <= ticks; index += 1) {
    const value = step * index;
    const py = y(value);
    ctx.beginPath();
    ctx.moveTo(left, py);
    ctx.lineTo(right, py);
    ctx.strokeStyle = colors.neutral;
    ctx.globalAlpha = 0.5;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.fillStyle = colors.muted;
    ctx.fillText(formatTick(value), left - 7, py);
  }

  ctx.strokeStyle = colors.neutral;
  ctx.globalAlpha = 0.9;
  ctx.beginPath();
  ctx.moveTo(left, top);
  ctx.lineTo(left, bottom);
  ctx.lineTo(right, bottom);
  ctx.stroke();
  ctx.globalAlpha = 1;

  ctx.textAlign = "center";
  ctx.textBaseline = "top";
  ctx.fillStyle = colors.muted;
  for (const volume of [5, 25, 50, 75, 100]) {
    const px = x(volume);
    ctx.beginPath();
    ctx.moveTo(px, bottom);
    ctx.lineTo(px, bottom + 4);
    ctx.strokeStyle = colors.neutral;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillText(`${volume}`, px, bottom + 7);
  }

  ctx.strokeStyle = colors.text;
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  ctx.moveTo(left, bottom);
  ctx.lineTo(right, bottom);
  ctx.stroke();

  const samples = 96;
  ctx.beginPath();
  for (let index = 0; index <= samples; index += 1) {
    const volume = 5 + (95 * index) / samples;
    const px = x(volume);
    const py = y(pressureAt(topic, values, volume));
    if (index === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.strokeStyle = colors.accentStrong;
  ctx.lineWidth = 2.4;
  ctx.lineJoin = "round";
  ctx.lineCap = "round";
  ctx.stroke();

  const chosen = clamp(values.v ?? 50, 5, 100);
  const markerX = x(chosen);
  const markerY = y(pressureAt(topic, values, chosen));
  ctx.beginPath();
  ctx.moveTo(markerX, bottom);
  ctx.lineTo(markerX, markerY);
  ctx.setLineDash([3, 4]);
  ctx.strokeStyle = colors.muted;
  ctx.globalAlpha = 0.85;
  ctx.lineWidth = 1.2;
  ctx.stroke();
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;

  ctx.beginPath();
  ctx.arc(markerX, markerY, 4, 0, Math.PI * 2);
  ctx.fillStyle = colors.accentStrong;
  ctx.fill();
  ctx.strokeStyle = colors.surface;
  ctx.lineWidth = 1.5;
  ctx.stroke();

  ctx.fillStyle = colors.text;
  ctx.font = `600 16px ${SANS}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "alphabetic";
  ctx.fillText("v (L)", (left + right) / 2, 208);

  ctx.save();
  ctx.translate(11, (top + bottom) / 2);
  ctx.rotate(-Math.PI / 2);
  ctx.font = `600 14px ${SANS}`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("p (kPa)", 0, 0);
  ctx.restore();

  ctx.restore();
}

export default function AiExplorePlot({ topic, values }: AiExplorePlotProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const draw = () => {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, WIDTH * 2, HEIGHT * 2);
      ctx.scale(2, 2);
      const colors = readPalette(canvas);
      if (topic === "pythagorean") {
        drawTriangle(ctx, values, colors);
      } else if (topic === "circle-area") {
        drawCircleShape(ctx, values, colors);
      } else {
        drawGasPlot(ctx, topic, values, colors);
      }
    };

    draw();

    const host = canvas.closest("[data-theme]");
    const targets = new Set<Element>([document.documentElement]);
    if (host) targets.add(host);
    const observer = new MutationObserver(draw);
    for (const target of targets) {
      observer.observe(target, {
        attributes: true,
        attributeFilter: ["data-theme", "class", "style"],
      });
    }

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", draw);
    return () => {
      observer.disconnect();
      media.removeEventListener("change", draw);
    };
  }, [topic, values]);

  return (
    <canvas
      ref={canvasRef}
      className="ai-explore-canvas"
      width={880}
      height={440}
      aria-hidden="true"
      style={{ display: "block" }}
    />
  );
}