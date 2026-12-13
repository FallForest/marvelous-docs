import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { createFocusReturn } from "../../lib/focus";
import {
  CSV_PREVIEW_PAGE_SIZE,
  csvPreviewChart,
  parseCsvPreview,
  type CsvPreview,
} from "../../lib/ai/csv-preview";
import AiVisualFigure from "./AiVisualFigure";
import "../../styles/ai-csv-preview.css";

/** Upper bound for the bytes we are willing to decode into text. */
const MAX_BYTES = 8 * 1024 * 1024;

export type AiCsvPreviewDialogProps = {
  /** Display name of the file; the loader is the only source of its bytes. */
  name: string;
  loadFile: (signal: AbortSignal) => Promise<Blob>;
  onClose: () => void;
};

type View = "table" | "chart";

function columnLabel(header: string[], index: number): string {
  const text = header[index]?.trim() ?? "";
  return text || `第 ${index + 1} 列`;
}

/** First column that already works as a value column on the first page. */
function pickNumericColumn(table: CsvPreview): number | null {
  for (let column = 0; column < table.header.length; column += 1) {
    if (csvPreviewChart(table, 0, null, column)) return column;
  }
  return null;
}

export default function AiCsvPreviewDialog({ name, loadFile, onClose }: AiCsvPreviewDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closedRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);

  const [table, setTable] = useState<CsvPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(0);
  const [view, setView] = useState<View>("table");
  const [labelColumn, setLabelColumn] = useState<number | null>(null);
  const [valueColumn, setValueColumn] = useState<number | null>(null);

  const close = useCallback(() => {
    if (closedRef.current) return;
    const dialog = dialogRef.current;
    if (!dialog?.open) return;
    closedRef.current = true;
    // Stop any in-flight read before the parent tears this dialog down.
    abortRef.current?.abort();
    dialog.close();
    // The parent unmounts on close, so the mount effect cleanup owns focus
    // restore; calling onClose again from there would double-fire.
    onClose();
  }, [onClose]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const handle = createFocusReturn();
    handle.record();
    dialog.showModal();
    return () => {
      // Close the native dialog first: focus cannot be handed back while the
      // modal still holds the focus trap.
      if (dialog.open) dialog.close();
      handle.restore({ overlay: dialog });
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    abortRef.current = controller;

    setLoading(true);
    setError(null);
    setTable(null);
    setPage(0);
    setView("table");
    setLabelColumn(null);
    setValueColumn(null);

    void (async () => {
      try {
        const blob = await loadFile(controller.signal);
        if (controller.signal.aborted) return;
        if (blob.size > MAX_BYTES) {
          setError("文件超过 8 MiB，无法预览。");
          return;
        }
        const buffer = await blob.slice(0, MAX_BYTES).arrayBuffer();
        if (controller.signal.aborted) return;

        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
        } catch {
          if (controller.signal.aborted) return;
          setError("文件不是有效的 UTF-8 文本，暂不支持该编码。");
          return;
        }

        let parsed: CsvPreview;
        try {
          parsed = parseCsvPreview(text);
        } catch (cause) {
          if (controller.signal.aborted) return;
          // The parser throws errors written for people; only those surface.
          setError(cause instanceof Error && cause.message.trim() ? cause.message : "表格内容无法解析。");
          return;
        }
        if (controller.signal.aborted) return;

        setTable(parsed);
        setValueColumn(pickNumericColumn(parsed));
      } catch {
        if (controller.signal.aborted) return;
        setError("表格加载失败，请重试。");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
        if (abortRef.current === controller) abortRef.current = null;
      }
    })();

    return () => {
      controller.abort();
      if (abortRef.current === controller) abortRef.current = null;
    };
  }, [loadFile]);

  const onCancel = (event: SyntheticEvent<HTMLDialogElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (event.target === event.currentTarget) close();
  };

  const totalRows = table?.rows.length ?? 0;
  const pageCount = Math.max(1, Math.ceil(totalRows / CSV_PREVIEW_PAGE_SIZE));
  const safePage = Math.min(page, pageCount - 1);
  const start = safePage * CSV_PREVIEW_PAGE_SIZE;
  const rows = table ? table.rows.slice(start, start + CSV_PREVIEW_PAGE_SIZE) : [];
  const end = start + rows.length;
  const canToggle = Boolean(table && totalRows > 0);

  let columnCount = table?.header.length ?? 0;
  for (const row of rows) columnCount = Math.max(columnCount, row.length);

  const chart = useMemo(() => {
    if (!table || view !== "chart" || valueColumn === null) return null;
    return csvPreviewChart(table, start, labelColumn, valueColumn);
  }, [table, view, labelColumn, valueColumn, start]);

  // csvPreviewChart is the only judge of whether the page can be charted, so the
  // notice explains its rejection instead of re-checking the cells here.
  let chartNotice = "";
  if (table && view === "chart" && !chart) {
    if (rows.length === 0) {
      chartNotice = "当前页没有数据行，无法绘制图表。";
    } else if (rows.length < 2) {
      chartNotice = "当前页数据不足 2 行，无法绘制图表。";
    } else if (valueColumn === null) {
      chartNotice = "没有可用的数值列，无法绘制图表。";
    } else {
      chartNotice = "当前页含无法识别为数字的值，无法绘制图表，请改用其他数值列。";
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="ai-csv-preview-dialog"
      aria-labelledby="ai-csv-preview-title"
      aria-busy={loading}
      onCancel={onCancel}
    >
      <header className="ai-csv-preview__header">
        <div className="ai-csv-preview__heading">
          <h2 id="ai-csv-preview-title" className="ai-csv-preview__title">
            表格预览
          </h2>
          <p className="ai-csv-preview__filename" title={name}>
            {name}
          </p>
        </div>
        <button type="button" className="ai-csv-preview__close" onClick={close}>
          关闭
        </button>
      </header>

      <div className="ai-csv-preview__body">
        {loading ? (
          <p className="ai-csv-preview__status" role="status">
            <span className="ai-csv-preview__spinner" aria-hidden="true" />
            正在载入表格…
          </p>
        ) : error ? (
          <p className="ai-csv-preview__error" role="alert">
            {error}
          </p>
        ) : table ? (
          <>
            <div className="ai-csv-preview__toolbar">
              <button
                type="button"
                className="ai-csv-preview__toggle"
                data-view={view}
                disabled={!canToggle}
                onClick={() => setView(view === "table" ? "chart" : "table")}
              >
                {view === "table" ? "查看图表" : "查看表格"}
              </button>

              {view === "chart" ? (
                <>
                  <label className="ai-csv-preview__field">
                    <span className="ai-csv-preview__field-label">标签列</span>
                    <select
                      className="ai-csv-preview__select"
                      value={labelColumn === null ? "" : String(labelColumn)}
                      onChange={(event) => {
                        const next = event.currentTarget.value;
                        setLabelColumn(next === "" ? null : Number(next));
                      }}
                    >
                      <option value="">行号</option>
                      {table.header.map((_, index) => (
                        <option key={index} value={String(index)}>
                          {columnLabel(table.header, index)}
                        </option>
                      ))}
                    </select>
                  </label>

                  <label className="ai-csv-preview__field">
                    <span className="ai-csv-preview__field-label">数值列</span>
                    <select
                      className="ai-csv-preview__select"
                      value={valueColumn === null ? "" : String(valueColumn)}
                      onChange={(event) => {
                        const next = event.currentTarget.value;
                        setValueColumn(next === "" ? null : Number(next));
                      }}
                    >
                      <option value="" disabled>
                        请选择数值列
                      </option>
                      {table.header.map((_, index) => (
                        <option key={index} value={String(index)}>
                          {columnLabel(table.header, index)}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              ) : null}

              <p className="ai-csv-preview__count">
                {table.limited ? `仅预览前 ${totalRows} 行` : `共 ${totalRows} 行`} · {table.header.length} 列
              </p>
            </div>

            {view === "chart" ? (
              <div className="ai-csv-preview__chart">
                {chart ? (
                  <AiVisualFigure visual={chart} />
                ) : (
                  <p className="ai-csv-preview__notice" role="status">
                    {chartNotice}
                  </p>
                )}
              </div>
            ) : totalRows === 0 ? (
              <p className="ai-csv-preview__notice" role="status">
                表格没有数据行。
              </p>
            ) : rows.length === 0 ? (
              <p className="ai-csv-preview__notice" role="status">
                当前页没有数据行。
              </p>
            ) : (
              <div className="ai-csv-preview__tablewrap">
                <table className="ai-csv-preview__table">
                  <thead>
                    <tr>
                      <th scope="col" className="ai-csv-preview__rownum">
                        #
                      </th>
                      {Array.from({ length: columnCount }, (_, index) => (
                        <th key={index} scope="col">
                          {columnLabel(table.header, index)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, rowIndex) => (
                      <tr key={start + rowIndex}>
                        <th scope="row" className="ai-csv-preview__rownum">
                          {start + rowIndex + 1}
                        </th>
                        {Array.from({ length: columnCount }, (_, index) => {
                          const text = row[index] ?? "";
                          return (
                            <td key={index} title={text.length > 12 && text.length <= 200 ? text : undefined}>
                              {text}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        ) : null}
      </div>

      {table && totalRows > 0 ? (
        <footer className="ai-csv-preview__footer">
          <p className="ai-csv-preview__range" role="status">
            {/* A limited preview cannot know the real row count, so the range
                stands alone; the toolbar already states the preview limit. */}
            {table.limited
              ? `第 ${start + 1}–${end} 行`
              : `第 ${start + 1}–${end} 行，共 ${totalRows} 行`}
          </p>
          <div className="ai-csv-preview__pager">
            <button
              type="button"
              className="ai-csv-preview__page"
              disabled={safePage === 0}
              onClick={() => setPage(Math.max(0, safePage - 1))}
            >
              上一页
            </button>
            <button
              type="button"
              className="ai-csv-preview__page"
              disabled={safePage >= pageCount - 1}
              onClick={() => setPage(Math.min(pageCount - 1, safePage + 1))}
            >
              下一页
            </button>
          </div>
        </footer>
      ) : null}
    </dialog>
  );
}