import test from 'node:test'
import assert from 'node:assert/strict'
import { createAiWritingStream } from '../src/lib/ai/writing-presentation.js'

/**
 * `createAiWritingStream` is the seam between the provider's raw first tokens and
 * the assistant: the model is told to open a standalone draft with one exact
 * marker on its own line, and the client must never render that marker.
 *
 * The contract under test:
 *   - the only reserved prefix is `⟦MDOC:WRITING⟧` at offset zero followed
 *     immediately by LF or CRLF; nothing else is ever removed;
 *   - text that cannot be part of that leading marker is forwarded during
 *     `push`, not held until `finish`;
 *   - only fragments that could still become the prefix are buffered, and only
 *     one leading marker is removed;
 *   - a nonleading, malformed, or partial prefix is ordinary text, including
 *     when the stream ends there;
 *   - `finish()` returns whether the marker was detected. Whether the draft has
 *     a body is the route's decision, not the helper's.
 *
 * Provider output arrives as local strings; nothing here opens a socket, reads
 * credentials, or resolves configuration.
 */

const MARKER = '⟦MDOC:WRITING⟧'
const LF = MARKER + '\n'
const CRLF = MARKER + '\r\n'

const BODY = 'Subject: Q3 review\n\nHi team,\nHere is the draft. 中文结尾。'

/** Collects what the caller saw, so streamed and finished text can be compared. */
function recorder() {
  const chunks: string[] = []
  const stream = createAiWritingStream((chunk) => chunks.push(chunk))
  return { stream, chunks, text: () => chunks.join('') }
}

/** Drives a stream with a fixed chunk sequence and records the final result. */
function run(chunks: readonly string[]) {
  const { stream, text } = recorder()
  for (const chunk of chunks) stream.push(chunk)
  const detected = stream.finish()
  return { text: text(), detected }
}

test('ordinary text streams through unchanged and reports no draft', () => {
  const paragraph = '  The launch note is ready.\n\nNo marker belongs at the start of this answer.'
  const { stream, text } = recorder()

  // The first chunk is not held back waiting for a marker that can no longer
  // appear: offset zero already diverged from the prefix.
  stream.push(paragraph.slice(0, 12))
  assert.equal(text(), paragraph.slice(0, 12))
  stream.push(paragraph.slice(12))
  assert.equal(text(), paragraph)
  assert.equal(stream.finish(), false)

  // Chunk boundaries are not visible in the output either.
  assert.deepEqual(run([paragraph]), { text: paragraph, detected: false })
  assert.deepEqual(run([...paragraph]), { text: paragraph, detected: false })
})

test('exactly one leading marker and the line break that follows it are removed', () => {
  assert.deepEqual(run([LF + BODY]), { text: BODY, detected: true })
  assert.deepEqual(run([CRLF + BODY]), { text: BODY, detected: true })

  // Only the break that terminates the marker is part of the prefix; a blank
  // first line of the manuscript survives.
  assert.deepEqual(run([LF + '\n' + BODY]), { text: '\n' + BODY, detected: true })
  assert.deepEqual(run([CRLF + '\r\n' + BODY]), { text: '\r\n' + BODY, detected: true })
})

test('a fragmented marker and line break are removed as one prefix', () => {
  for (const input of [LF + BODY, CRLF + BODY]) {
    const prefixLength = input.startsWith(CRLF) ? CRLF.length : LF.length
    const reference = run([input])
    assert.equal(reference.text, BODY)
    assert.equal(reference.detected, true)

    // Every possible two-chunk split, including splits between the marker, its
    // line break, and the first body character.
    for (let split = 1; split < input.length; split += 1) {
      const { stream, text } = recorder()
      stream.push(input.slice(0, split))
      if (split < prefixLength) {
        // The whole chunk is still a possible leading marker fragment, so there
        // is no text the caller could safely render yet.
        assert.equal(text(), '', `split at ${split} emitted part of the marker`)
      }
      stream.push(input.slice(split))
      assert.equal(stream.finish(), true, `split at ${split} lost the marker`)
      assert.equal(text(), BODY, `split at ${split} changed the manuscript`)
    }

    // One code unit per chunk is the worst case for a buffering implementation.
    assert.deepEqual(run([...input]), reference)
  }
})

test('only the marker at offset zero is removed', () => {
  // A second marker inside the manuscript stays literal: the reserved prefix is
  // consumed once, at the start of the response.
  const body = 'Report\n' + LF + 'The quote above is deliberate.'
  assert.deepEqual(run([LF + body]), { text: body, detected: true })
  assert.ok(run([LF + body]).text.includes(MARKER))
})

test('a marker that is not at offset zero is ordinary text', () => {
  const cases = [
    ' ' + LF + BODY,
    '  ' + LF + BODY,
    '\n' + LF + BODY,
    'Preamble.\n' + LF + BODY,
  ]
  for (const input of cases) {
    assert.deepEqual(run([input]), { text: input, detected: false })
  }

  // Whitespace arriving first is forwarded immediately, and the later marker
  // never gets a second chance at offset zero.
  const { stream, text } = recorder()
  stream.push('  ')
  stream.push(LF + BODY)
  assert.equal(text(), '  ' + LF + BODY)
  assert.equal(stream.finish(), false)

  // A fragment is buffered only while it could still begin the response.
  const late = recorder()
  late.stream.push('x⟦MDOC:WRI')
  assert.equal(late.text(), 'x⟦MDOC:WRI')
  assert.equal(late.stream.finish(), false)
})

test('a malformed prefix is preserved, even at end of stream', () => {
  const cases = [
    // No line break at all.
    MARKER,
    // The marker is not alone on its line.
    MARKER + ' Body',
    MARKER + ' \nBody',
    MARKER + '\tBody',
    // Half of CRLF: buffered while streaming, released intact when flushed.
    MARKER + '\r',
    // Fragments and near-misses of the exact marker.
    '⟦MDOC:WRIT',
    '⟦MDOC:WRITING' + '\nBody',
    '⟦MDOC:WRITINGX' + '\nBody',
    '⟦MDOC:WRITING ⟧\nBody',
    '⟦mdoc:writing⟧\nBody',
    // Reserved syntax for citations is not the draft marker.
    '⟦MDOC:D1⟧\nBody',
  ]
  for (const input of cases) {
    assert.deepEqual(run([input]), { text: input, detected: false }, `input was altered: ${JSON.stringify(input)}`)
  }
})

test('a buffered fragment that diverges from the marker is released intact', () => {
  const { stream, text } = recorder()
  stream.push('⟦MDOC:WRI')
  assert.equal(text(), '')
  stream.push('TINGX rest')
  assert.equal(text(), '⟦MDOC:WRITINGX rest')
  assert.equal(stream.finish(), false)
})

test('a marker-only response reports a detected draft', () => {
  // The helper answers "was the marker there?", not "is there a body". The route
  // owns the second question, which is why an empty manuscript still returns
  // true here.
  assert.deepEqual(run([LF]), { text: '', detected: true })
  assert.deepEqual(run([CRLF]), { text: '', detected: true })
  assert.deepEqual(run([MARKER.slice(0, 6), MARKER.slice(6), '\r', '\n']), { text: '', detected: true })
})

test('finish on an empty stream reports no draft', () => {
  assert.deepEqual(run([]), { text: '', detected: false })
  assert.deepEqual(run(['', '']), { text: '', detected: false })
})

test('the manuscript after the marker streams before finish', () => {
  const { stream, text } = recorder()
  stream.push(MARKER)
  assert.equal(text(), '')
  stream.push('\nSubject: ')
  assert.equal(text(), 'Subject: ')
  stream.push('Q3 review')
  assert.equal(text(), 'Subject: Q3 review')
  assert.equal(stream.finish(), true)
})
