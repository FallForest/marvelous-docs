import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MAX_QUIZ_CHOICE_CHARS,
  MAX_QUIZ_CHOICES,
  MAX_QUIZ_EXPLANATION_CHARS,
  MAX_QUIZ_QUESTION_CHARS,
  parseQuizSpec,
} from '../src/lib/ai/quiz.ts'
import { parseAssistantMarkdown } from '../src/lib/ai/markdown.ts'
import type { AiQuiz } from '../src/lib/ai/quiz.ts'

/**
 * These cases pin the two boundaries that make the practice card safe:
 * `parseQuizSpec` accepts exactly the protocol envelope with bounded strings and
 * a valid index, and `parseAssistantMarkdown` only turns a *closed* valid fence
 * into a card. A malformed or still-streaming fence stays escaped code. Nothing
 * here renders; the component receives already-validated plain strings.
 */

const valid = {
  question: ' 2 + 2 等于多少？ ',
  choices: [' 3 ', ' 4 ', '5'],
  answer: 1,
  explanation: ' 2 + 2 = 4。 ',
}

function quizJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...valid, ...overrides })
}

function parsed(source: string): AiQuiz {
  const quiz = parseQuizSpec(source)
  if (!quiz) assert.fail('expected a valid quiz: ' + source)
  return quiz
}

/** Every typed code slot in an answer, in segment and render order. */
function codeBlocksOf(segments: ReturnType<typeof parseAssistantMarkdown>) {
  return segments.flatMap((segment) =>
    segment.kind === 'markdown' ? segment.codeBlocks ?? [] : [])
}

test('quiz trims every string and keeps the zero-based answer', () => {
  assert.deepEqual(parsed(quizJson()), {
    question: '2 + 2 等于多少？',
    choices: ['3', '4', '5'],
    answer: 1,
    explanation: '2 + 2 = 4。',
  })
})

test('quiz accepts two through five unique choices', () => {
  const two = parsed(quizJson({ choices: ['是', '否'], answer: 0 }))
  assert.deepEqual(two.choices, ['是', '否'])
  assert.equal(two.answer, 0)

  const five = parsed(quizJson({ choices: ['A', 'B', 'C', 'D', 'E'], answer: 4 }))
  assert.equal(five.choices.length, MAX_QUIZ_CHOICES)
  assert.equal(five.answer, 4)
})

test('quiz rejects choice counts outside two to five', () => {
  assert.equal(parseQuizSpec(quizJson({ choices: ['唯一'], answer: 0 })), null)
  assert.equal(parseQuizSpec(quizJson({
    choices: ['A', 'B', 'C', 'D', 'E', 'F'],
    answer: 0,
  })), null)
  assert.equal(parseQuizSpec(quizJson({ choices: [], answer: 0 })), null)
})

test('quiz rejects blank, non-string and duplicate trimmed choices', () => {
  for (const choices of [
    ['   ', 'B'],
    [1, 'B'],
    ['A', ' A '],
    ['同一项', '同一项'],
    ['A', ''],
  ]) {
    assert.equal(parseQuizSpec(quizJson({ choices, answer: 0 })), null, JSON.stringify(choices))
  }
})

test('quiz requires a zero-based integer answer inside the choice array', () => {
  for (const answer of [-1, 3, 1.5, '1', null, true]) {
    assert.equal(parseQuizSpec(quizJson({ answer })), null, 'rejects ' + String(answer))
  }
  // The literal JSON encoding is what a model would stream for Infinity.
  assert.equal(
    parseQuizSpec('{"question":"Q","choices":["A","B"],"answer":1e999,"explanation":"E"}'),
    null,
    'Infinity is not an integer index',
  )
  assert.equal(parsed(quizJson({ answer: 0 })).answer, 0)
})

test('quiz requires exactly the four protocol fields', () => {
  assert.equal(parseQuizSpec(quizJson({ extra: true })), null, 'an extra key rejects the card')
  assert.equal(parseQuizSpec(JSON.stringify({
    question: valid.question,
    choices: valid.choices,
    answer: valid.answer,
  })), null, 'a missing explanation rejects the card')

  const missingQuestion = JSON.stringify({ choices: valid.choices, answer: 0, explanation: 'E' })
  assert.equal(parseQuizSpec(missingQuestion), null)

  assert.equal(parseQuizSpec(
    '{"question":"Q","choices":["A","B"],"answer":0,"explanation":"E","__proto__":{"polluted":true}}',
  ), null, 'a prototype marker is just an unknown key')
  assert.equal(parseQuizSpec('[]'), null)
  assert.equal(parseQuizSpec('null'), null)
  assert.equal(parseQuizSpec('"quiz"'), null)
})

test('quiz bounds the question, choices and explanation', () => {
  assert.ok(parseQuizSpec(quizJson({ question: 'q'.repeat(MAX_QUIZ_QUESTION_CHARS) })))
  assert.equal(parseQuizSpec(quizJson({ question: 'q'.repeat(MAX_QUIZ_QUESTION_CHARS + 1) })), null)

  assert.ok(parseQuizSpec(quizJson({
    choices: ['a'.repeat(MAX_QUIZ_CHOICE_CHARS), 'B'],
  })))
  assert.equal(parseQuizSpec(quizJson({
    choices: ['a'.repeat(MAX_QUIZ_CHOICE_CHARS + 1), 'B'],
  })), null)

  assert.ok(parseQuizSpec(quizJson({ explanation: 'e'.repeat(MAX_QUIZ_EXPLANATION_CHARS) })))
  assert.equal(parseQuizSpec(quizJson({ explanation: 'e'.repeat(MAX_QUIZ_EXPLANATION_CHARS + 1) })), null)

  assert.equal(parseQuizSpec(quizJson({ question: '   ' })), null)
  assert.equal(parseQuizSpec(quizJson({ explanation: '   ' })), null)
})

test('quiz rejects malformed JSON and an oversized document', () => {
  assert.equal(parseQuizSpec('{"question":"Q"'), null)
  assert.equal(parseQuizSpec(''), null)
  assert.equal(parseQuizSpec('x'.repeat(6_001)), null)
})

test('a closed valid ai-quiz fence becomes a quiz segment with surrounding Markdown intact', () => {
  const segments = parseAssistantMarkdown([
    '先读题干。',
    '',
    '```ai-quiz',
    quizJson(),
    '```',
    '',
    '然后看解析。',
  ].join('\n'))

  assert.deepEqual(segments.map((segment) => segment.kind), ['markdown', 'quiz', 'markdown'])
  const [before, quiz, after] = segments
  if (before.kind !== 'markdown' || quiz.kind !== 'quiz' || after.kind !== 'markdown') {
    assert.fail('expected markdown / quiz / markdown')
  }
  assert.deepEqual(quiz.quiz, {
    question: '2 + 2 等于多少？',
    choices: ['3', '4', '5'],
    answer: 1,
    explanation: '2 + 2 = 4。',
  })
  assert.ok(before.html.includes('先读题干'))
  assert.ok(after.html.includes('然后看解析'))
  assert.ok(!before.html.includes('data-assistant-code-block'))
  assert.ok(!after.html.includes('data-assistant-code-block'))
  assert.equal(before.codeBlocks, undefined)
  assert.equal(after.codeBlocks, undefined)
})

test('quiz strings stay plain text in the parsed segment, never HTML', () => {
  const segments = parseAssistantMarkdown([
    '```ai-quiz',
    quizJson({
      question: '<img src=x onerror=alert(1)>',
      choices: ['<b>甲</b>', '乙'],
      explanation: '</p><script>alert(1)</script>',
    }),
    '```',
  ].join('\n'))

  assert.deepEqual(segments.map((segment) => segment.kind), ['quiz'])
  const segment = segments[0]
  if (segment.kind !== 'quiz') assert.fail('expected a quiz segment')
  assert.equal(segment.quiz.question, '<img src=x onerror=alert(1)>')
  assert.deepEqual(segment.quiz.choices, ['<b>甲</b>', '乙'])
  assert.ok(!segments.some((entry) => entry.kind === 'markdown' && /<(?:img|script|b)>/.test(entry.html)))
})

test('a closed invalid ai-quiz fence falls back to an inert code slot and keeps later Markdown', () => {
  const body = quizJson({ choices: ['唯一'], answer: 0 })
  const segments = parseAssistantMarkdown([
    '```ai-quiz',
    body,
    '```',
    '',
    '后面的内容仍然显示。',
  ].join('\n'))

  assert.ok(segments.every((segment) => segment.kind !== 'quiz'))
  const html = segments
    .map((segment) => (segment.kind === 'markdown' ? segment.html : ''))
    .join('')
  const blocks = codeBlocksOf(segments)
  assert.match(html, /<div data-assistant-code-block="0"><\/div>/, 'the malformed fence keeps a code slot')
  assert.deepEqual(blocks, [{ text: body + '\n', language: 'ai-quiz' }], 'the exact JSON stays in typed data')
  assert.ok(!html.includes('"choices"'), 'the raw JSON is never encoded into the placeholder HTML')
  assert.ok(html.includes('后面的内容仍然显示'), 'later Markdown is not swallowed')
})

test('an unclosed ai-quiz fence never becomes a card and withholds its answer', () => {
  const segments = parseAssistantMarkdown([
    '前文仍然可见。',
    '',
    '```ai-quiz',
    quizJson({ explanation: '这是不应提前出现的解析。' }),
    '',
  ].join('\n'))

  assert.ok(segments.every((segment) => segment.kind !== 'quiz'), 'streaming JSON is not interactive yet')
  const html = segments
    .map((segment) => (segment.kind === 'markdown' ? segment.html : ''))
    .join('')
  const blocks = codeBlocksOf(segments)
  assert.ok(html.includes('前文仍然可见'), 'unrelated Markdown before the fence is preserved')
  assert.match(html, /<div data-assistant-code-block="0"><\/div>/, 'the pending fence keeps its code slot')
  assert.deepEqual(blocks, [{ text: '题目正在生成…', language: 'ai-quiz' }], 'only the static pending text is carried')
  assert.ok(blocks[0]?.text.includes('题目正在生成'), 'the reader sees a neutral pending message')
  assert.ok(!html.includes('2 + 2 等于多少'), 'the partially streamed question is withheld')
  assert.ok(!html.includes('这是不应提前出现的解析'), 'the streamed explanation is not spoiled')
  assert.ok(!html.includes('&quot;answer&quot;'), 'the answer field is not echoed')
})

test('an unclosed ordinary code fence still carries its exact source', () => {
  const segments = parseAssistantMarkdown(['```ts', 'const mystery = 42', ''].join('\n'))
  const html = segments
    .map((segment) => (segment.kind === 'markdown' ? segment.html : ''))
    .join('')
  assert.match(html, /<div data-assistant-code-block="0"><\/div>/)
  assert.deepEqual(codeBlocksOf(segments), [{ text: 'const mystery = 42\n', language: 'ts' }])
  assert.ok(!html.includes('const mystery = 42'), 'only ai-quiz withholds streamed body text')
})

test('ai-quiz and ai-visual fences keep their source order in one answer', () => {
  const segments = parseAssistantMarkdown([
    '```ai-quiz',
    quizJson(),
    '```',
    '',
    '```ai-visual',
    JSON.stringify({ type: 'flow', title: '步骤', steps: ['一', '二'] }),
    '```',
  ].join('\n'))

  assert.deepEqual(segments.map((segment) => segment.kind), ['quiz', 'visual'])
})