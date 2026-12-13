import AiLineFigure from './AiLineFigure'
import AiCategoricalFigure from './AiCategoricalFigure'
import AiScatterFigure from './AiScatterFigure'
import AiExploreFigure from './AiExploreFigure'
import AiTreeFigure from './AiTreeFigure'
import type { AiVisual } from '../../lib/ai'
import type { AiExploreVisual } from '../../lib/ai/explore'
import '../../styles/ai-line-chart.css'
import '../../styles/ai-extra-charts.css'
import '../../styles/ai-scatter-chart.css'

/**
 * The safe visual forms the assistant is allowed to emit.
 *
 * This is React/CSS (line and explore draw on a canvas; the scatter form is
 * HTML), not SVG or generated HTML. Every string is rendered as a text node,
 * every number is formatted by the chart component that draws it, and the data
 * was already bounded by `parseVisualSpec`. The reading order — title, then
 * items in source order — is also the accessible order. Categorical forms
 * (bar/pie) and trees are delegated to `AiCategoricalFigure` and
 * `AiTreeFigure`; flow and explore stay here.
 */
export default function AiVisualFigure({
  visual,
  onExploreChange,
}: {
  visual: AiVisual
  onExploreChange?: (snapshot: AiExploreVisual) => void
}) {
  if (visual.type === 'line') return <AiLineFigure visual={visual} />
  if (visual.type === 'scatter') return <AiScatterFigure visual={visual} />
  if (visual.type === 'explore') {
    return <AiExploreFigure key={visual.topic + JSON.stringify(visual.initial)} visual={visual} onExploreChange={onExploreChange} />
  }

  if (visual.type === 'tree') return <AiTreeFigure visual={visual} />

  const title = visual.title.trim() || '示意图'
  if (visual.type === 'flow') {
    return <figure className="ai-visual ai-visual-flow">
      <figcaption>{title}</figcaption>
      <ol>
        {visual.steps.map((step, index) => <li key={index}>
          <span className="ai-flow-index" aria-hidden="true">{index + 1}</span>
          <span className="ai-flow-label">{step}</span>
        </li>)}
      </ol>
    </figure>
  }

  return <AiCategoricalFigure visual={visual} />
}
