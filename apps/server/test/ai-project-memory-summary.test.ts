import test from 'node:test'
import assert from 'node:assert/strict'
import { validateAiProjectMemorySummary } from '../src/domain/ai-project-memory-summary.js'

/**
 * The summary model only ever sees numbered excerpts; the parser is what turns
 * its answer back into notes that are anchored to an authoritative excerpt.
 *
 * Fixed candidate rows keep every case about one rule: an item survives only
 * when its source number resolves to an excerpt that actually contains its
 * evidence, and the same evidence is never reused.
 */
type CandidateRow = { chatId: string; turnIndex: number; title: string; text: string }

const candidates: CandidateRow[] = [
  {
    chatId: 'chat-launch',
    turnIndex: 0,
    title: '上线排期',
    text: '会议记录：上线日期定为周三，请各位提前准备。',
  },
  {
    chatId: 'chat-api',
    turnIndex: 1,
    title: '接口评审',
    text: '接口评审结束，字段命名保持宽松。',
  },
  {
    chatId: 'chat-design',
    turnIndex: 2,
    title: '设计走查',
    text: '设计走查问题已全部关闭。',
  },
]

function fenced(items: unknown): string {
  return '```json\n' + JSON.stringify({ items }) + '\n```'
}

test('accepts one fenced JSON object and drops wrong-source and duplicate items', () => {
  const response = fenced([
    // Valid: the evidence is an exact substring of excerpt 1.
    { source: 1, evidence: '上线日期定为周三', note: '项目将在周三上线' },
    // Valid-looking evidence, but excerpt 3 does not contain it.
    { source: 3, evidence: '上线日期定为周三', note: '项目将在周三上线' },
    // Exact duplicate of the first item: the evidence may only be used once.
    { source: 1, evidence: '上线日期定为周三', note: '项目将在周三上线' },
  ])

  assert.deepEqual(validateAiProjectMemorySummary(response, candidates), [
    {
      name: candidates[0].title,
      text: '项目将在周三上线\n依据：上线日期定为周三',
    },
  ])
})

test('malformed and empty responses yield no notes', () => {
  assert.deepEqual(validateAiProjectMemorySummary('', candidates), [])
  assert.deepEqual(validateAiProjectMemorySummary('   ', candidates), [])
  assert.deepEqual(validateAiProjectMemorySummary('not json at all', candidates), [])
  assert.deepEqual(validateAiProjectMemorySummary('```json\n{ items: [ }\n```', candidates), [])
  // The envelope is strict: an extra key is not a valid summary.
  assert.deepEqual(
    validateAiProjectMemorySummary(fenced([]).replace('"items":[]', '"items":[],"extra":true'), candidates),
    [],
  )
})
