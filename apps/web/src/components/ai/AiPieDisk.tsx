'use client';

import { useEffect, useRef } from 'react';
import type { PointerEvent } from 'react';

type AiPieDiskProps = {
  values: number[];
  onSelect: (index: number) => void;
};

type Wedge = {
  index: number;
  start: number;
  end: number;
  value: number;
};

const FULL_TURN = 360;
const TAU = Math.PI * 2;
const START_ANGLE = -Math.PI / 2;

function PieDiskCanvas({ wedges }: { wedges: Wedge[] }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;

    if (!canvas) {
      return;
    }

    let frame = 0;
    let disposed = false;

    const paint = () => {
      const bounds = canvas.getBoundingClientRect();
      const width = bounds.width;
      const height = bounds.height;

      if (width < 1 || height < 1) {
        return;
      }

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pixelWidth = Math.max(1, Math.round(width * dpr));
      const pixelHeight = Math.max(1, Math.round(height * dpr));

      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }

      const context = canvas.getContext('2d');

      if (!context) {
        return;
      }

      context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0);
      context.clearRect(0, 0, width, height);

      const styles = window.getComputedStyle(canvas);
      const centerX = width / 2;
      const centerY = height / 2;
      const radius = Math.min(width, height) / 2;

      for (const { index, start, end, value } of wedges) {
        if (value <= 0 || end <= start) {
          continue;
        }

        const color = styles
          .getPropertyValue(`--ai-chart-color-${index + 1}`)
          .trim();

        if (!color) {
          continue;
        }

        const startAngle = START_ANGLE + (start / FULL_TURN) * TAU;
        const endAngle = START_ANGLE + (end / FULL_TURN) * TAU;

        context.beginPath();
        context.moveTo(centerX, centerY);
        context.arc(centerX, centerY, radius, startAngle, endAngle);
        context.closePath();
        context.fillStyle = color;
        context.fill();
      }
    };

    const schedule = () => {
      if (disposed || frame) {
        return;
      }

      frame = window.requestAnimationFrame(() => {
        frame = 0;
        paint();
      });
    };

    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null;
    observer?.observe(canvas);

    const themeObserver =
      typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null;
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    });

    schedule();

    return () => {
      disposed = true;

      if (frame) {
        window.cancelAnimationFrame(frame);
      }

      observer?.disconnect();
      themeObserver?.disconnect();
    };
  }, [wedges]);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      style={{
        display: 'block',
        width: '100%',
        height: '100%',
        pointerEvents: 'none',
      }}
    />
  );
}

export default function AiPieDisk({ values, onSelect }: AiPieDiskProps) {
  let total = 0;

  for (const value of values) {
    if (!Number.isFinite(value) || value < 0) {
      return null;
    }
    total += value;
  }

  if (!Number.isFinite(total) || total <= 0) {
    return null;
  }

  const wedges: Wedge[] = [];
  let consumed = 0;

  for (const [index, value] of values.entries()) {
    const start = (consumed / total) * FULL_TURN;
    consumed += value;
    const end =
      index === values.length - 1
        ? FULL_TURN
        : (consumed / total) * FULL_TURN;

    wedges.push({ index, start, end, value });
  }

  const handlePointer = (event: PointerEvent<HTMLDivElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const radius = Math.min(bounds.width, bounds.height) / 2;

    if (radius <= 0) {
      return;
    }

    const centerX = bounds.left + bounds.width / 2;
    const centerY = bounds.top + bounds.height / 2;
    const dx = event.clientX - centerX;
    const dy = event.clientY - centerY;

    if (dx * dx + dy * dy > radius * radius) {
      return;
    }

    const rawAngle = (Math.atan2(dx, -dy) * 180) / Math.PI;
    const clockwiseAngle = rawAngle < 0 ? rawAngle + FULL_TURN : rawAngle;

    const wedge = wedges.find(
      (candidate) =>
        candidate.value > 0 &&
        clockwiseAngle >= candidate.start &&
        clockwiseAngle < candidate.end,
    );

    if (wedge) {
      onSelect(wedge.index);
    }
  };

  return (
    <div
      className="ai-chart-pie-disc"
      role="presentation"
      aria-hidden="true"
      onPointerMove={handlePointer}
      onPointerDown={handlePointer}
    >
      <PieDiskCanvas wedges={wedges} />
    </div>
  );
}