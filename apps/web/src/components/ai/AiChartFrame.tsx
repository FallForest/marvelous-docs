import { useRef, useState, type ReactNode } from 'react'
import { MoreHorizontal } from 'lucide-react'
import type { AiVisual } from '../../lib/ai/types'
import { copyText } from '../../lib/clipboard'
import { formatAnswerTableCsv, formatAnswerTableTsv } from '../../lib/ai/answer-table'
import { downloadTextFile } from '../../lib/export/download'
import Popover from '../ui/Popover'
import { AiChartData } from './AiChartData'

type ChartVisual = Extract<AiVisual, { type: 'bar' | 'pie' | 'line' | 'scatter' }>
type Props = {
  visual: ChartVisual
  rows: readonly { label: string; values: readonly string[] }[]
  columns: readonly string[]
  caption: string
  activeIndex: number
  valueUnit?: string
  children: ReactNode
}

const TITLES = { bar: '柱状图', pie: '饼图', line: '折线图', scatter: '散点图' } as const

export default function AiChartFrame({ visual, rows, columns, caption, activeIndex, valueUnit, children }: Props) {
  const trigger = useRef<HTMLButtonElement>(null)
  const [tableVisible, setTableVisible] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [feedback, setFeedback] = useState('')
  const [downloading, setDownloading] = useState(false)
  const title = visual.title.trim() || TITLES[visual.type]
  const portalContainer = menuOpen ? trigger.current?.closest<HTMLElement>('dialog[open]') : undefined
  const chartRows = () => {
    const headers = columns.map((column, index) => index === 0 && valueUnit ? column + '（' + valueUnit + '）' : column)
    return [['标签', ...headers], ...rows.map((row) => [row.label, ...row.values])]
  }

  async function copyTable() {
    setMenuOpen(false)
    const text = formatAnswerTableTsv(chartRows())
    setFeedback(await copyText(text) ? '数据已复制' : '复制失败')
  }

  function downloadCsv() {
    setMenuOpen(false)
    const csv = formatAnswerTableCsv(chartRows())
    const filename = title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim() || '图表'
    downloadTextFile(filename + '.csv', csv, 'text/csv;charset=utf-8')
    setFeedback('已下载数据表 CSV')
  }

  async function download() {
    if (downloading) return
    setMenuOpen(false)
    setDownloading(true)
    setFeedback('准备图片中…')
    try {
      const { downloadAiVisualPng } = await import('./visual-snapshot')
      await downloadAiVisualPng(visual)
      setFeedback('已开始下载')
    } catch {
      setFeedback('下载失败')
    } finally {
      setDownloading(false)
    }
  }

  return <figure className={`ai-visual ai-visual-${visual.type}`}>
    <figcaption className="ai-chart-caption">
      <span>{title}</span>
      {rows.length > 0 && <span className="ai-chart-frame-toolbar" data-ai-visual-control="" data-ai-ui="">
        <span className="ai-chart-options-status" role="status">{feedback}</span>
        <span className="ai-chart-options-anchor">
          <button
            ref={trigger}
            type="button"
            className="ai-visual-options-trigger"
            aria-label="图表选项"
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            onClick={(event) => {
              if (!menuOpen) {
                event.currentTarget.focus({ preventScroll: true })
                if (!downloading) setFeedback('')
              }
              setMenuOpen(!menuOpen)
            }}
          ><MoreHorizontal size={16} aria-hidden="true" /></button>
          <Popover open={menuOpen} onClose={() => setMenuOpen(false)} label="图表选项" className="ai-chart-options" portalContainer={portalContainer}>
            <button className="menu-item" role="menuitem" type="button" onClick={() => {
              setTableVisible(!tableVisible)
              setMenuOpen(false)
            }}>{tableVisible ? '返回图表' : '查看数据表'}</button>
            <button className="menu-item" role="menuitem" type="button" onClick={() => void copyTable()}>复制数据表</button>
            <button className="menu-item" role="menuitem" type="button" onClick={downloadCsv}>下载数据表 CSV</button>
            <button className="menu-item" role="menuitem" type="button" disabled={downloading} onClick={() => void download()}>下载图表为 PNG</button>
          </Popover>
        </span>
      </span>}
    </figcaption>
    <div hidden={tableVisible}>{children}</div>
    {rows.length > 0 && <AiChartData rows={rows} columns={columns} caption={caption} activeIndex={activeIndex} chartType={visual.type} valueUnit={valueUnit} tableVisible={tableVisible} />}
  </figure>
}
