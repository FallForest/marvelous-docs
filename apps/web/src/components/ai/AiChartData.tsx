type AiChartDataProps = {
  rows: readonly { label: string; values: readonly string[] }[];
  columns: readonly string[];
  caption: string;
  activeIndex: number;
  chartType: "bar" | "line" | "pie" | "scatter";
  valueUnit?: string;
  tableVisible?: boolean;
};

function expandExponential(value: string): string {
  const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]?\d+)$/i.exec(value);
  if (!match) {
    return value;
  }

  const sign = match[1] ?? "";
  const integer = match[2] ?? "";
  const fraction = match[3] ?? "";
  const exponent = Number(match[4] ?? "0");
  const digits = integer + fraction;
  const decimalIndex = integer.length + exponent;

  if (decimalIndex <= 0) {
    return `${sign}0.${"0".repeat(-decimalIndex)}${digits}`;
  }

  if (decimalIndex >= digits.length) {
    return `${sign}${digits}${"0".repeat(decimalIndex - digits.length)}`;
  }

  return `${sign}${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
}

export function formatChartNumber(value: number): string {
  const text = String(value);

  if (!Number.isFinite(value)) {
    return text;
  }

  if (value !== 0 && Math.abs(value) < 1e-9) {
    return text;
  }

  return text.includes("e") ? expandExponential(text) : text;
}

export function AiChartData({
  rows,
  columns,
  caption,
  activeIndex,
  chartType,
  valueUnit,
  tableVisible = false,
}: AiChartDataProps) {
  const activeRow = rows[activeIndex];
  const hasMultipleValues = (activeRow?.values.length ?? 0) > 1;
  const columnCount = rows.reduce(
    (count, row) => Math.max(count, row.values.length),
    columns.length,
  );
  const columnLabels = Array.from(
    { length: columnCount },
    (_, index) => columns[index] ?? `第 ${index + 1} 列`,
  );

  return (
    <>
      <output
        className="ai-line-reading"
        aria-live="polite"
        aria-atomic="true"
      >
        {activeRow ? (
          <>
            <span className="ai-line-reading-label">{activeRow.label}：</span>
            {activeRow.values.map((value, valueIndex) => {
              const columnLabel =
                columns[valueIndex] || `第 ${valueIndex + 1} 列`;

              return (
                <span
                  className="ai-line-reading-value"
                  key={`${valueIndex}-${columnLabel}`}
                >
                  {hasMultipleValues ? `${columnLabel}：` : ""}
                  {valueIndex === 0 && valueUnit ? `${value} ${valueUnit}` : value}
                </span>
              );
            })}
          </>
        ) : (
          <span className="ai-line-reading-empty">暂无选中数据</span>
        )}
      </output>

      {tableVisible && <div className={`ai-line-table ai-chart-data-${chartType}`}>
        <div
          className="ai-chart-table-scroll"
          role="region"
          aria-label={`${caption} 数据表`}
          tabIndex={0}
        >
          <table className="ai-line-table-grid">
            <caption>{caption}</caption>
            <thead>
              <tr>
                <th scope="col">标签</th>
                {columnLabels.map((columnLabel, columnIndex) => (
                  <th key={`${columnIndex}-${columnLabel}`} scope="col">
                    {columnLabel}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, rowIndex) => {
                const isActive = rowIndex === activeIndex;

                return (
                  <tr
                    key={`${rowIndex}-${row.label}`}
                    className={
                      isActive
                        ? "ai-line-table-row ai-line-table-row-active"
                        : "ai-line-table-row"
                    }
                    aria-current={isActive ? "true" : undefined}
                  >
                    <th scope="row">{row.label}</th>
                    {columnLabels.map((columnLabel, columnIndex) => (
                      <td key={`${columnIndex}-${columnLabel}`}>
                        {row.values[columnIndex] ?? ""}
                      </td>
                    ))}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>}
    </>
  );
}
