/**
 * The constrained inline math-exploration grammar.
 *
 * An `explore` fence is a small, self-contained simulation: a fixed topic whose
 * named parameters the reader can drag inside a known range. The topic comes
 * from this table rather than from model text, so the formula, labels and
 * bounds are constants. A provider therefore only ever supplies the envelope —
 * title, topic name and optional starting values — and can never introduce an
 * unknown parameter or an evaluable expression. Invalid envelopes return
 * `null` and reuse `parseVisualSpec`'s existing raw-code-block fallback.
 */

export type AiExploreTopic = 'pythagorean' | 'circle-area' | 'ideal-gas'

/** One slider: `id` keys both `initial` and the calculation input. */
export type AiExploreParameter = {
  id: string
  label: string
  unit: string
  min: number
  max: number
  initial: number
}

/** One fixed topic. `formula` is plain text, never HTML or KaTeX source. */
export type AiExploreTopicSpec = {
  title: string
  formula: string
  resultLabel: string
  resultUnit: string
  parameters: readonly AiExploreParameter[]
}

/**
 * A validated exploration. `initial` is always a fresh, complete object: every
 * declared parameter is present, so a renderer never has to fill gaps.
 */
export type AiExploreVisual = {
  type: 'explore'
  title: string
  topic: AiExploreTopic
  initial: Record<string, number>
}

/** The gas constant in J/(mol·K); also the numeric source of the formula text. */
const IDEAL_GAS_CONSTANT = 8.314462618

/**
 * The complete topic table.
 *
 * Bounds are the sliders' hard limits, so a value outside them cannot reach the
 * calculation. Units follow the slider: circle-area measures a length in cm and
 * therefore reports an area in cm², while the gas law stays in units where one
 * kPa·L is exactly one joule.
 */
export const EXPLORE_TOPICS: Record<AiExploreTopic, AiExploreTopicSpec> = {
  pythagorean: {
    title: '勾股定理',
    formula: 'c = √(a² + b²)',
    resultLabel: '斜边 c',
    resultUnit: '',
    parameters: [
      { id: 'a', label: '直角边 a', unit: '', min: 1, max: 12, initial: 3 },
      { id: 'b', label: '直角边 b', unit: '', min: 1, max: 12, initial: 4 },
    ],
  },
  'circle-area': {
    title: '圆的面积',
    formula: 'A = π r²',
    resultLabel: '面积 A',
    resultUnit: 'cm²',
    parameters: [
      { id: 'r', label: '半径 r', unit: 'cm', min: 1, max: 12, initial: 3 },
    ],
  },
  'ideal-gas': {
    title: '理想气体定律',
    formula: `p = nRt / v；R = ${IDEAL_GAS_CONSTANT} J/(mol·K)`,
    resultLabel: '压强 p',
    resultUnit: 'kPa',
    parameters: [
      { id: 'n', label: '物质的量 n', unit: 'mol', min: 1, max: 10, initial: 1 },
      { id: 't', label: '温度 t', unit: 'K', min: 200, max: 600, initial: 300 },
      { id: 'v', label: '体积 v', unit: 'L', min: 5, max: 100, initial: 25 },
    ],
  },
}

/** The only keys the new top-level object may carry. */
const EXPLORE_KEYS: ReadonlySet<string> = new Set(['type', 'title', 'topic', 'initial'])

function hasOwn(target: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(target, key)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Topic lookup is an own-key check on the table, so `toString`, `constructor`
 * and `__proto__` can never select a topic through the prototype chain.
 */
function isExploreTopic(value: unknown): value is AiExploreTopic {
  return typeof value === 'string' && hasOwn(EXPLORE_TOPICS, value)
}

/**
 * Validate one `explore` body that `parseVisualSpec` already decoded.
 *
 * `title` arrives trimmed and length-checked by the caller; an empty one falls
 * back to the topic's natural name. Everything else is rebuilt from
 * `EXPLORE_TOPICS`, which enforces three invariants at once: unknown
 * top-level or parameter keys are rejected rather than passed through, every
 * value is a finite integer inside its slider range, and the returned
 * `initial` is complete even when the provider sent a partial object.
 */
export function parseExplore(object: Record<string, unknown>, title: string): AiExploreVisual | null {
  for (const key of Object.keys(object)) {
    if (!EXPLORE_KEYS.has(key)) return null
  }

  if (typeof title !== 'string') return null
  if (!hasOwn(object, 'type') || object.type !== 'explore') return null
  if (!hasOwn(object, 'topic') || !isExploreTopic(object.topic)) return null

  const topic = object.topic
  const spec = EXPLORE_TOPICS[topic]
  const initial: Record<string, number> = {}
  for (const parameter of spec.parameters) initial[parameter.id] = parameter.initial

  // `initial` is optional; an absent or undefined member means "all defaults".
  // `null` is not an object and is rejected here, exactly like an array.
  if (hasOwn(object, 'initial') && object.initial !== undefined) {
    const source = object.initial
    if (!isRecord(source)) return null
    // Only keys read from `Object.keys` are touched, so every lookup is own.
    for (const key of Object.keys(source)) {
      const parameter = spec.parameters.find((entry) => entry.id === key)
      if (!parameter) return null
      const value = source[key]
      if (typeof value !== 'number' || !Number.isInteger(value)) return null
      if (value < parameter.min || value > parameter.max) return null
      initial[key] = value
    }
  }

  return { type: 'explore', title: title || spec.title, topic, initial }
}

/**
 * Evaluate one topic from an already-validated value set.
 *
 * The formulas mirror `EXPLORE_TOPICS[].formula`; nothing is parsed or
 * evaluated at runtime. A missing or non-finite value yields `NaN` rather than
 * a plausible-looking number, and the zero-volume guard keeps the gas law
 * finite. For the gas law one kPa·L is one joule, so the quotient of
 * mol·J/(mol·K)·K by litres is already kPa.
 */
export function calculateExplore(topic: AiExploreTopic, values: Record<string, number>): number {
  switch (topic) {
    case 'pythagorean': {
      const a = values.a
      const b = values.b
      if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.NaN
      return Math.sqrt(a * a + b * b)
    }
    case 'circle-area': {
      const r = values.r
      if (!Number.isFinite(r)) return Number.NaN
      return Math.PI * r * r
    }
    case 'ideal-gas': {
      const n = values.n
      const t = values.t
      const v = values.v
      if (!Number.isFinite(n) || !Number.isFinite(t) || !Number.isFinite(v) || v <= 0) return Number.NaN
      return (n * IDEAL_GAS_CONSTANT * t) / v
    }
    default:
      return Number.NaN
  }
}