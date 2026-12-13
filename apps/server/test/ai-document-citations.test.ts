import test from 'node:test'
import assert from 'node:assert/strict'
import { createDocumentCitationStream } from '../src/lib/ai/document-citations.js'

/**
 * `createDocumentCitationStream` is the seam between raw provider output and the
 * client: it removes the reserved inline markers the model is asked to emit and
 * reports where each removed marker used to sit in the cleaned text.
 *
 * The contract under test:
 *   - `push(chunk)` forwards cleaned text to `onText` as soon as it is safe to do
 *     so, holding back only what might still become a marker;
 *   - `finish()` flushes whatever is left and returns one array of offsets per
 *     source, measured in UTF-16 code units of the text `onText` received;
 *   - markers for a source that does not exist are dropped, never reported;
 *   - a marker repeated at one output offset is reported once;
 *   - a source never accumulates more than six offsets.
 *
 * Provider output is represented as local strings; nothing here opens a socket,
 * reads credentials, or resolves configuration.
 */

const PREFIX = '⟦MDOC:'
const SUFFIX = '⟧'

/** The exact marker the system prompt asks the model to emit. */
function marker(documentNumber: number): string {
  return `${PREFIX}D${documentNumber}${SUFFIX}`
}

/** Drives a stream with a fixed chunk sequence and records what the caller saw. */
function run(chunks: readonly string[], sourceCount: number) {
  const emitted: string[] = []
  const stream = createDocumentCitationStream(sourceCount, (text) => emitted.push(text))
  for (const chunk of chunks) stream.push(chunk)
  const offsets = stream.finish()
  return { text: emitted.join(''), offsets }
}

test('ordinary text streams through unchanged and reports no offsets', () => {
  const paragraph =
    'The launch date is Wednesday. Bring the migration notes, the rollback plan, and the on-call rota.\n' +
    'No citation belongs in this answer because it comes from the conversation alone.'
  const { text, offsets } = run([paragraph], 2)

  assert.equal(text, paragraph)
  assert.deepEqual(offsets, [[], []])

  // Chunk boundaries are not visible to the caller either: the same text may
  // arrive in any number of pieces.
  const chunked = run([paragraph.slice(0, 7), paragraph.slice(7, 40), paragraph.slice(40)], 2)
  assert.equal(chunked.text, paragraph)
  assert.deepEqual(chunked.offsets, [[], []])
})

test('an empty stream finishes without emitting text', () => {
  const emitted: string[] = []
  const offsets = createDocumentCitationStream(2, (text) => emitted.push(text)).finish()

  assert.deepEqual(emitted, [])
  assert.deepEqual(offsets, [[], []])
})

test('offsets count UTF-16 code units of the cleaned text, emoji included', () => {
  // "😀" is one code point but two UTF-16 code units, so a code-unit offset after
  // it is larger than a code-point index would be. The client reads the answer as
  // a JS string, which is exactly this numbering.
  const input = `😀 ${marker(1)}Café ${marker(2)}done`
  const { text, offsets } = run([input], 2)

  assert.equal(text, '😀 Café done')
  assert.deepEqual(offsets, [[3], [8]])
})

test('a marker split between any two chunks is still one marker', () => {
  const before = '排期 '
  const after = ' 结束'
  const reference = run([`${before}${marker(1)}${after}`], 1)
  assert.equal(reference.text, `${before}${after}`)
  assert.deepEqual(reference.offsets, [[before.length]])

  // Every possible two-chunk split of the marker, including splits that separate
  // the prefix from its body and the body from the closing bracket.
  for (let split = 1; split < marker(1).length; split += 1) {
    const chunks = [`${before}${marker(1).slice(0, split)}`, `${marker(1).slice(split)}${after}`]
    const { text, offsets } = run(chunks, 1)
    assert.equal(text, reference.text, `split at ${split} changed the emitted text`)
    assert.deepEqual(offsets, reference.offsets, `split at ${split} changed the offsets`)
  }

  // One code unit per chunk is the worst case for a buffering implementation.
  const perCharacter = run([...`${before}${marker(1)}${after}`], 1)
  assert.equal(perCharacter.text, reference.text)
  assert.deepEqual(perCharacter.offsets, reference.offsets)
})

test('markers for documents that do not exist are removed but not reported', () => {
  const input = `one ${marker(1)} two ${marker(2)} three ${marker(3)} four`
  const { text, offsets } = run([input], 2)

  // D3 has no source: it is still reserved syntax and must not reach the client,
  // but there is nothing to attach the offset to.
  assert.equal(text, 'one  two  three  four')
  assert.deepEqual(offsets, [[4], [9]])
})

test('a marker repeated at one offset is reported once per source', () => {
  const adjacent = run(['start', marker(1), marker(1), marker(1), ' end'], 1)
  assert.equal(adjacent.text, 'start end')
  assert.deepEqual(adjacent.offsets, [[5]])

  // Two different sources at the same offset each keep exactly one entry.
  const crossed = run(['start', marker(1), marker(2), marker(1), marker(2), ' end'], 2)
  assert.equal(crossed.text, 'start end')
  assert.deepEqual(crossed.offsets, [[5], [5]])
})

test('offset zero is a real offset, not a missing one', () => {
  const { text, offsets } = run([`${marker(1)}The answer as cited.`], 1)

  assert.equal(text, 'The answer as cited.')
  assert.deepEqual(offsets, [[0]])
})

test('each source is capped at six distinct offsets', () => {
  const chunks = Array.from({ length: 7 }, () => 'A' + marker(1) + 'B' + marker(2))
  const { text, offsets } = run(chunks, 2)

  assert.equal(text, 'AB'.repeat(7))
  assert.deepEqual(offsets, [[1, 3, 5, 7, 9, 11], [2, 4, 6, 8, 10, 12]])
})

test('literal Unicode brackets with no reserved prefix survive untouched', () => {
  // Only `⟦MDOC:` starts a marker. Prose may still use the brackets, and a note
  // that merely starts with the letters MDOC is not reserved syntax.
  const input = '清单 ⟦待办⟧ → ⟦MDOC⟧ 保留；⟦MDOC:notes⟧ 也不是标记。'
  const { text, offsets } = run([input], 1)

  assert.equal(text, input)
  assert.deepEqual(offsets, [[]])
})

test('an unterminated marker is flushed as text rather than dropped', () => {
  // The model may stop mid-marker; the client must not lose the characters that
  // were already streamed to it.
  const input = `Answer text ${PREFIX}D1`
  const { text, offsets } = run([input], 1)

  assert.equal(text, input)
  assert.deepEqual(offsets, [[]])
})

test('an unknown marker body is not treated as a citation', () => {
  // Reserved syntax is exact: a body that is not `D<number>` is ordinary text,
  // so a stray bracket pair in prose cannot silently delete content.
  const input = 'see ⟦MDOC:appendix⟧ and ⟦MDOC:D0⟧ for context'
  const { text, offsets } = run([input], 2)

  assert.equal(text, input)
  assert.deepEqual(offsets, [[], []])
})
