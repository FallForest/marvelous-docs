'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import AiChartFrame from './AiChartFrame'
import { formatChartNumber } from './AiChartData'
import type { AiVisual } from '../../lib/ai/types'

type LineVisual = Extract<AiVisual, { type: 'line' }>

const EDGE = 12

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

export default function AiLineFigure({ visual }: { visual: LineVisual }) {
  const items = useMemo(
    () => visual.items.filter((item) => Number.isFinite(item.value)).slice(0, 16),
    [visual.items],
  )
  const [selected, setSelected] = useState(() => Math.max(0, items.length - 1))
  const plotRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)

  const data = useMemo(() => {
    const values = items.map((item) => item.value)
    const min = values.length > 0 ? Math.min(...values) : 0
    const max = values.length > 0 ? Math.max(...values) : 0
    const mid = min / 2 + max / 2
    const span = max - min
    const points = items.map((item, index) => {
      let raw = 0.5
      if (span > 0) {
        raw = Number.isFinite(span)
          ? (item.value - min) / span
          : (item.value / 2 - min / 2) / (max / 2 - min / 2)
      }
      return {
        x: items.length > 1 ? (index / (items.length - 1)) * 100 : 50,
        y: 100 - clamp(raw, 0, 1) * 100,
      }
    })
    return { min, mid, max, points }
  }, [items])

  useEffect(() => {
    const canvas = canvasRef.current
    const plot = plotRef.current
    if (!canvas || !plot) return
    let frame = 0
    let disposed = false

    const paint = () => {
      const rect = canvas.getBoundingClientRect()
      const width = rect.width
      const height = rect.height
      if (width < 1 || height < 1) return
      const dpr = Math.min(window.devicePixelRatio || 1, 2)
      const pixelWidth = Math.max(1, Math.round(width * dpr))
      const pixelHeight = Math.max(1, Math.round(height * dpr))
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth
        canvas.height = pixelHeight
      }
      const context = canvas.getContext('2d')
      if (!context) return
      context.setTransform(pixelWidth / width, 0, 0, pixelHeight / height, 0, 0)
      context.clearRect(0, 0, width, height)
      const styles = window.getComputedStyle(canvas)
      const color =
        styles.getPropertyValue('--ai-line-color').trim() ||
        styles.color ||
        '#3b82f6'
      context.strokeStyle = color
      context.lineWidth = 2
      context.lineJoin = 'round'
      context.lineCap = 'round'
      context.beginPath()
      data.points.forEach((point, index) => {
        const x = EDGE + (point.x / 100) * Math.max(0, width - 2 * EDGE)
        const y = EDGE + (point.y / 100) * Math.max(0, height - 2 * EDGE)
        if (index === 0) context.moveTo(x, y)
        else context.lineTo(x, y)
      })
      context.stroke()
    }

    const schedule = () => {
      if (disposed || frame) return
      frame = window.requestAnimationFrame(() => {
        frame = 0
        paint()
      })
    }

    const observer =
      typeof ResizeObserver === 'function' ? new ResizeObserver(schedule) : null
    observer?.observe(plot)
    window.addEventListener('resize', schedule)

    const themeObserver =
      typeof MutationObserver === 'function' ? new MutationObserver(schedule) : null
    themeObserver?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class', 'style', 'data-theme'],
    })

    const media =
      typeof window.matchMedia === 'function'
        ? window.matchMedia('(prefers-color-scheme: dark)')
        : null
    media?.addEventListener?.('change', schedule)

    schedule()

    return () => {
      disposed = true
      if (frame) window.cancelAnimationFrame(frame)
      observer?.disconnect()
      window.removeEventListener('resize', schedule)
      themeObserver?.disconnect()
      media?.removeEventListener?.('change', schedule)
    }
  }, [data])

  const activeIndex = Math.min(selected, Math.max(0, items.length - 1))

  if (items.length < 2) {
    return (
      <AiChartFrame visual={visual} rows={[]} columns={['数值']} caption={visual.unit ? `数据表（单位：${visual.unit}）` : '数据表'} activeIndex={-1} valueUnit={visual.unit}>
        <p className="ai-line-empty">暂无足够数据</p>
      </AiChartFrame>
    )
  }

  const rows = items.map((item) => ({
    label: item.label,
    values: [formatChartNumber(item.value)],
  }))

  return (
    <AiChartFrame visual={visual} rows={rows} columns={['数值']} caption={visual.unit ? `数据表（单位：${visual.unit}）` : '数据表'} activeIndex={activeIndex} valueUnit={visual.unit}>
      <div className="ai-line-frame">
        <div className="ai-line-axis" aria-hidden="true">
          <span>{formatChartNumber(data.max)}</span>
          <span>{formatChartNumber(data.mid)}</span>
          <span>{formatChartNumber(data.min)}</span>
        </div>
        <div className="ai-line-plot" ref={plotRef} style={{ position: 'relative' }}>
          <canvas
            ref={canvasRef}
            aria-hidden="true"
            style={{
              position: 'absolute',
              inset: 0,
              display: 'block',
              width: '100%',
              height: '100%',
            }}
          />
          {items.map((item, index) => {
            const point = data.points[index] ?? { x: 50, y: 50 }
            return (
              <button
                key={`${item.label}-${index}`}
                type="button"
                className={`ai-line-point${activeIndex === index ? ' is-selected' : ''}`}
                style={{
                  position: 'absolute',
                  left: `calc(${point.x}% + ${EDGE * (1 - (2 * point.x) / 100)}px)`,
                  top: `calc(${point.y}% + ${EDGE * (1 - (2 * point.y) / 100)}px)`,
                }}
                aria-label={`${item.label}：${formatChartNumber(item.value)}${
                  visual.unit ? ` ${visual.unit}` : ''
                }`}
                aria-current={activeIndex === index ? 'true' : undefined}
                onFocus={() => setSelected(index)}
                onPointerEnter={() => setSelected(index)}
                onPointerDown={() => setSelected(index)}
                onClick={() => setSelected(index)}
              />
            )
          })}
        </div>
        <div className="ai-line-times" aria-hidden="true">
          <span>{items[0]?.label}</span>
          <span>{items[items.length - 1]?.label}</span>
        </div>
      </div>
    </AiChartFrame>
  )
}
