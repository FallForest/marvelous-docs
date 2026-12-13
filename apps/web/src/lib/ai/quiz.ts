/**
 * Validation for the inline `ai-quiz` practice card.
 *
 * This is the trust boundary between model-authored JSON and React. A quiz is
 * accepted whole or rejected whole: it must carry exactly the four protocol
 * fields, two to five non-empty choices with no duplicates after trimming, a
 * zero-based integer answer inside that range, and bounded question/choice/
 * explanation strings. Nothing is ever treated as HTML or as a React element;
 * the card renders these strings as text nodes only.
 *
 * A rejected payload is not guessed at: the Markdown layer keeps an invalid
 * closed fence as an escaped code block instead, exactly like `ai-visual`.
 */
export const MAX_QUIZ_JSON_CHARS = 6_000
export const MAX_QUIZ_QUESTION_CHARS = 600
export const MAX_QUIZ_CHOICE_CHARS = 300
export const MAX_QUIZ_EXPLANATION_CHARS = 2_000
export const MIN_QUIZ_CHOICES = 2
export const MAX_QUIZ_CHOICES = 5

export type AiQuiz = {
  question: string
  choices: string[]
  /** Zero-based index into `choices`; always inside the array after parsing. */
  answer: number
  explanation: string
}

/** The protocol is strict: an extra key rejects the object rather than being ignored. */
const QUIZ_KEYS = new Set(['question', 'choices', 'answer', 'explanation'])

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

/**
 * Trim and bound one protocol string.
 *
 * `required` also rejects a missing value and a value that is blank after
 * trimming; `null` is reserved for "present but malformed", so callers never
 * have to distinguish undefined from an empty string.
 */
function cleanText(value: unknown, max: number, required = false): string | null {
  if (typeof value !== 'string') return required ? null : ''
  const text = value.trim()
  if (required && !text) return null
  if (text.length > max) return null
  return text
}

/**
 * Parse one `ai-quiz` fence body.
 *
 * JSON size is checked before `JSON.parse`, individual strings are checked
 * after it, and the answer is validated against the already-trimmed choice
 * array so `answer` can never point outside what the card draws.
 */
export function parseQuizSpec(source: string): AiQuiz | null {
  if (!source || source.length > MAX_QUIZ_JSON_CHARS) return null

  let parsed: unknown
  try {
    parsed = JSON.parse(source) as unknown
  } catch {
    return null
  }

  const object = record(parsed)
  if (!object) return null

  // Exact envelope: all four keys present, no fifth key, nothing inherited.
  const keys = Object.keys(object)
  if (keys.length !== QUIZ_KEYS.size || !keys.every((key) => QUIZ_KEYS.has(key))) return null

  const question = cleanText(object.question, MAX_QUIZ_QUESTION_CHARS, true)
  const explanation = cleanText(object.explanation, MAX_QUIZ_EXPLANATION_CHARS, true)
  if (!question || !explanation) return null

  const sourceChoices = object.choices
  if (!Array.isArray(sourceChoices)
    || sourceChoices.length < MIN_QUIZ_CHOICES
    || sourceChoices.length > MAX_QUIZ_CHOICES) {
    return null
  }

  const choices: string[] = []
  const seen = new Set<string>()
  for (const entry of sourceChoices) {
    const choice = cleanText(entry, MAX_QUIZ_CHOICE_CHARS, true)
    if (!choice || seen.has(choice)) return null
    seen.add(choice)
    choices.push(choice)
  }

  const answer = object.answer
  if (typeof answer !== 'number' || !Number.isInteger(answer)) return null
  if (answer < 0 || answer >= choices.length) return null
  // `-0` is a valid zero index; normalise it so consumers always see 0.
  const index = answer === 0 ? 0 : answer

  return { question, choices, answer: index, explanation }
}