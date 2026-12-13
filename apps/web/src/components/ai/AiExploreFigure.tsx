'use client'

import { useId, useMemo, useState } from 'react'
import {
  EXPLORE_TOPICS,
  calculateExplore,
  type AiExploreTopicSpec,
  type AiExploreVisual,
} from '../../lib/ai/explore'
import AiExplorePlot from './AiExplorePlot'
import '../../styles/ai-explore.css'

export interface AiExploreFigureProps {
  visual: AiExploreVisual
  onExploreChange?: (snapshot: AiExploreVisual) => void
}

const numberFormatter = new Intl.NumberFormat('zh-CN', {
  maximumFractionDigits: 2,
})

function formatNumber(value: number): string {
  return Number.isFinite(value) ? numberFormatter.format(value) : '—'
}

function chartCaption(
  spec: AiExploreTopicSpec,
  topic: AiExploreVisual['topic'],
  result: number,
): string {
  const unit = spec.resultUnit ? ` ${spec.resultUnit}` : ''

  if (topic === 'ideal-gas') {
    return `曲线在当前物质的量 n 与温度 t 下绘制；沿曲线调节体积 v，观察压强 p 随之反向变化。当前 p = ${formatNumber(result)}${unit}。`
  }

  return `拖动参数，观察${spec.resultLabel}的变化；当前结果为 ${formatNumber(result)}${unit}。`
}

export default function AiExploreFigure({ visual, onExploreChange }: AiExploreFigureProps) {
  const baseId = useId()
  const spec = EXPLORE_TOPICS[visual.topic]
  const [values, setValues] = useState<Record<string, number>>(() => ({ ...visual.initial }))

  const result = useMemo(
    () => calculateExplore(visual.topic, values),
    [visual.topic, values],
  )

  const updateValue = (id: string, value: number) => {
    const next = { ...values, [id]: value }
    setValues(next)
    onExploreChange?.({ ...visual, initial: next })
  }

  const reset = () => {
    const next = { ...visual.initial }
    setValues(next)
    onExploreChange?.({ ...visual, initial: next })
  }

  return (
    <figure className="ai-visual ai-visual-explore">
      <figcaption className="ai-explore-heading">
        <span className="ai-explore-title">{visual.title}</span>
        <code className="ai-explore-formula">{spec.formula}</code>
      </figcaption>

      <div className="ai-explore-grid">
        <div className="ai-explore-chart">
          <div className="ai-explore-canvas">
            <AiExplorePlot topic={visual.topic} values={values} />
          </div>
          <p className="ai-explore-caption">{chartCaption(spec, visual.topic, result)}</p>
        </div>

        <div className="ai-explore-panel">
          <fieldset className="ai-explore-controls">
            <legend>参数</legend>
            {spec.parameters.map((parameter) => {
              const inputId = `${baseId}-${parameter.id}`
              const value = values[parameter.id] ?? parameter.initial
              const valueText = parameter.unit
                ? `${formatNumber(value)} ${parameter.unit}`
                : formatNumber(value)

              return (
                <div className="ai-explore-field" key={parameter.id}>
                  <div className="ai-explore-field-head">
                    <label htmlFor={inputId}>{parameter.label}</label>
                    <span className="ai-explore-value" aria-hidden="true">
                      {valueText}
                    </span>
                  </div>
                  <input
                    id={inputId}
                    className="ai-explore-slider"
                    type="range"
                    min={parameter.min}
                    max={parameter.max}
                    step={1}
                    value={value}
                    aria-valuetext={valueText}
                    onChange={(event) => {
                      updateValue(parameter.id, Number(event.currentTarget.value))
                    }}
                  />
                </div>
              )
            })}
          </fieldset>

          <output className="ai-explore-result" aria-live="polite" aria-atomic="true">
            <span className="ai-explore-result-label">{spec.resultLabel}</span>
            <span className="ai-explore-result-value">
              {formatNumber(result)}
              {spec.resultUnit ? (
                <span className="ai-explore-result-unit"> {spec.resultUnit}</span>
              ) : null}
            </span>
          </output>

          <button className="ai-explore-reset" type="button" onClick={reset}>
            重置参数
          </button>
        </div>
      </div>
    </figure>
  )
}
