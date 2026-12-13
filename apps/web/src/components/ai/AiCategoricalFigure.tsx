import { useState } from 'react';
import AiChartFrame from './AiChartFrame';
import { formatChartNumber } from './AiChartData';
import AiPieDisk from './AiPieDisk';
import type { AiVisual } from '../../lib/ai/types';

type CategoricalVisual = Extract<AiVisual, { type: 'bar' | 'pie' }>;

/** One category, formatted once for both the list and the data table. */
type CategoryRow = {
  label: string;
  /** The raw value, kept for the bar width. */
  value: number;
  /** What the category list shows: the share for a pie, the value for a bar. */
  display: string;
  /** The data-table cells for this row. */
  values: string[];
};

const shareFormatter = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 2,
});

function formatShare(value: number, total: number): string {
  if (value <= 0 || total <= 0) return '0%';

  const share = (value / total) * 100;
  if (share < 0.01) return '<0.01%';

  return `${shareFormatter.format(share)}%`;
}

/** The one value formatter: a pie row carries its share beside the value. */
function formatCategoryRow(
  label: string,
  value: number,
  total: number,
  isPie: boolean,
): CategoryRow {
  const number = formatChartNumber(value);

  if (!isPie) {
    return { label, value, display: number, values: [number] };
  }

  const share = formatShare(value, total);

  return { label, value, display: share, values: [number, share] };
}

export default function AiCategoricalFigure({
  visual,
}: {
  visual: CategoricalVisual;
}) {
  const [selected, setSelected] = useState(0);
  const isPie = visual.type === 'pie';
  const values = visual.items.map((item) => item.value);
  const max = Math.max(...values);
  const total = values.reduce((sum, value) => sum + value, 0);
  const activeIndex = visual.items.length
    ? Math.min(selected, visual.items.length - 1)
    : -1;

  const rows = visual.items.map((item) =>
    formatCategoryRow(item.label, item.value, total, isPie),
  );
  const columns = isPie ? ['数值', '占比'] : ['数值'];
  const caption = visual.unit
    ? `数据表（单位：${visual.unit}）`
    : '数据表';

  const categories = (
    <ul className="ai-chart-categories">
      {rows.map((row, index) => (
        <li key={`${row.label}-${index}`}>
          <button
            type="button"
            className="ai-chart-category"
            aria-current={activeIndex === index || undefined}
            onFocus={() => setSelected(index)}
            onPointerEnter={() => setSelected(index)}
            onClick={() => setSelected(index)}
          >
            {isPie && (
              <span className="ai-chart-swatch" aria-hidden="true" />
            )}
            <span className="ai-chart-label">{row.label}</span>
            <span className="ai-chart-value">{row.display}</span>
            {!isPie && (
              <span className="ai-chart-bar" aria-hidden="true">
                <span
                  style={{
                    width: max > 0 ? `${(row.value / max) * 100}%` : 0,
                  }}
                />
              </span>
            )}
          </button>
        </li>
      ))}
    </ul>
  );

  return (
    <AiChartFrame
      visual={visual}
      rows={rows}
      columns={columns}
      caption={caption}
      activeIndex={activeIndex}
      valueUnit={visual.unit}
    >
      {isPie ? (
        <div className="ai-chart-pie-layout">
          <AiPieDisk values={values} onSelect={setSelected} />
          {categories}
        </div>
      ) : (
        categories
      )}
    </AiChartFrame>
  );
}
