import { useState } from "react";
import AiChartFrame from "./AiChartFrame";
import { formatChartNumber } from "./AiChartData";
import type { AiVisual } from "../../lib/ai/types";

type ScatterVisual = Extract<AiVisual, { type: "scatter" }>;
type Domain = [number, number];
type Tick = { value: number; fraction: number };
type ScatterPoint = { label: string; x: number; y: number };

const TICK_COUNT = 5;

function domainOf(points: ScatterPoint[], axis: "x" | "y"): Domain {
  if (points.length === 0) return [0, 1];

  let minimum = points[0][axis];
  let maximum = minimum;

  for (let index = 1; index < points.length; index += 1) {
    const value = points[index][axis];
    if (value < minimum) minimum = value;
    if (value > maximum) maximum = value;
  }

  return [minimum, maximum];
}

function fractionOf(value: number, [minimum, maximum]: Domain): number {
  if (minimum === maximum) return 0.5;

  const fraction = (value - minimum) / (maximum - minimum);
  return Math.min(1, Math.max(0, fraction));
}

function ticksFor([minimum, maximum]: Domain): Tick[] {
  if (minimum === maximum) {
    return [{ value: minimum, fraction: 0.5 }];
  }

  const span = maximum - minimum;
  return Array.from({ length: TICK_COUNT }, (_, index) => {
    const fraction = index / (TICK_COUNT - 1);
    return { value: minimum + span * fraction, fraction };
  });
}

export default function AiScatterFigure({
  visual,
}: {
  visual: ScatterVisual;
}) {
  const points = visual.items;
  const { xLabel, yLabel } = visual;
  const caption = visual.title.trim() || "散点图";

  const xDomain = domainOf(points, "x");
  const yDomain = domainOf(points, "y");
  const xTicks = ticksFor(xDomain);
  const yTicks = ticksFor(yDomain);

  const [selectedIndex, setSelectedIndex] = useState(0);
  const activeIndex =
    points.length > 0
      ? Math.min(Math.max(selectedIndex, 0), points.length - 1)
      : 0;

  const rows = points.map((point) => ({
    label: point.label,
    values: [formatChartNumber(point.x), formatChartNumber(point.y)],
  }));

  return (
    <AiChartFrame visual={visual} rows={rows} columns={[xLabel, yLabel]} caption={caption} activeIndex={activeIndex}>
      <div className="ai-scatter-frame">
        <div className="ai-scatter-y">
          <span className="ai-scatter-axis-name">{yLabel}</span>
          <div className="ai-scatter-ticks" aria-hidden="true">
            {yTicks.map((tick, index) => (
              <span
                key={`y-${index}`}
                style={{ top: `${(1 - tick.fraction) * 100}%` }}
              >
                {formatChartNumber(tick.value)}
              </span>
            ))}
          </div>
        </div>

        <div className="ai-scatter-plot">
          <div className="ai-scatter-points">
            {points.map((point, index) => {
              const isActive = index === activeIndex;
              const xText = formatChartNumber(point.x);
              const yText = formatChartNumber(point.y);

              return (
                <button
                  key={index}
                  type="button"
                  className="ai-scatter-point"
                  style={{
                    left: `${fractionOf(point.x, xDomain) * 100}%`,
                    top: `${(1 - fractionOf(point.y, yDomain)) * 100}%`,
                  }}
                  aria-label={`${point.label}：${xLabel} ${xText}，${yLabel} ${yText}`}
                  aria-current={isActive ? "true" : undefined}
                  onFocus={() => setSelectedIndex(index)}
                  onPointerEnter={() => setSelectedIndex(index)}
                  onClick={() => setSelectedIndex(index)}
                />
              );
            })}
          </div>
        </div>

        <div className="ai-scatter-x">
          <div className="ai-scatter-ticks" aria-hidden="true">
            {xTicks.map((tick, index) => (
              <span
                key={`x-${index}`}
                style={{ left: `${tick.fraction * 100}%` }}
              >
                {formatChartNumber(tick.value)}
              </span>
            ))}
          </div>
          <span className="ai-scatter-axis-name">{xLabel}</span>
        </div>
      </div>

    </AiChartFrame>
  );
}
