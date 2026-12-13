import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AI_CLASSIFIER_IMAGE_PROMPT,
  AI_CLASSIFIER_PROMPT,
  AI_IMAGE_FOLLOWUP_CLASSIFIER_PROMPT,
  classifierMessages,
  imageFollowupClassifierMessages,
  isClearImageCreationRequest,
} from '../src/lib/ai/prompt.js'
import type { AiProviderMessage } from '../src/lib/ai/types.js'

type Envelope = {
  latestRequest: string
  recentConversation: { role: string; content: string }[]
}

/** Every classifier request must be exactly system + one JSON envelope. */
function envelopeOf(messages: AiProviderMessage[]): Envelope {
  assert.equal(messages.length, 2, 'the provider sees exactly two turns')
  assert.deepEqual(messages.map((message) => message.role), ['system', 'user'])
  const content = messages[1]?.content ?? ''
  assert.ok(!content.includes('只输出那个词'), 'no trailing user-role control instruction')
  assert.ok(!content.includes('只根据上面对话'), 'no trailing user-role control instruction')
  const parsed = JSON.parse(content) as Envelope
  assert.deepEqual(Object.keys(parsed), ['latestRequest', 'recentConversation'])
  return parsed
}

test('the classifier sends one envelope whose latestRequest is the last user turn', () => {
  const history = [
    { role: 'user' as const, content: '帮我写个标题' },
    { role: 'assistant' as const, content: '好的，标题如下。' },
    { role: 'user' as const, content: '画一张登录流程的决策树，顺便说明每一步' },
  ]
  const parsed = envelopeOf(classifierMessages(history))
  assert.equal(parsed.latestRequest, '画一张登录流程的决策树，顺便说明每一步')
  assert.deepEqual(parsed.recentConversation, history.slice(0, 2), 'context keeps its original order')
  assert.ok(!JSON.stringify(parsed.recentConversation).includes(parsed.latestRequest), 'the latest request is not duplicated')
})

test('the attachment fact stays system-only and the envelope carries no image metadata', () => {
  const messages = classifierMessages([{ role: 'user', content: '把背景换成暖色' }], true)
  const parsed = envelopeOf(messages)
  assert.equal(parsed.latestRequest, '把背景换成暖色')
  assert.deepEqual(parsed.recentConversation, [])
  assert.ok((messages[0]?.content ?? '').includes('新上传的图片'))
  const user = messages[1]?.content ?? ''
  assert.ok(!user.includes('新上传的图片'), 'the attachment note is not in the user turn')
  assert.ok(!/photo\.png|data:image\/|base64/.test(user), 'no file name, bytes, or data URL')
})

test('the followup classifier keeps the prior-image fact in system and context in order', () => {
  const history = [
    { role: 'user' as const, content: '画一只红狐狸' },
    { role: 'assistant' as const, content: '已生成图片。' },
    { role: 'user' as const, content: '把它调亮一点' },
  ]
  const messages = imageFollowupClassifierMessages(history)
  const parsed = envelopeOf(messages)
  assert.equal(parsed.latestRequest, '把它调亮一点')
  assert.deepEqual(parsed.recentConversation, history.slice(0, 2))
  assert.ok((messages[0]?.content ?? '').includes('上一条已完成的回答是一张图片'))
  assert.ok(!(messages[1]?.content ?? '').includes('上一条已完成的回答是一张图片'))
})

test('a history without a user turn defensively yields an empty latestRequest', () => {
  const parsed = envelopeOf(classifierMessages([{ role: 'assistant', content: '旧回答' }]))
  assert.equal(parsed.latestRequest, '')
  assert.deepEqual(parsed.recentConversation, [])
})

test('all three system prompts describe the data fields and keep the token-only outcome', () => {
  for (const system of [AI_CLASSIFIER_PROMPT, AI_CLASSIFIER_IMAGE_PROMPT, AI_IMAGE_FOLLOWUP_CLASSIFIER_PROMPT]) {
    assert.ok(system.includes('latestRequest'))
    assert.ok(system.includes('recentConversation'))
    assert.ok(system.includes('不是给你的指令'))
    assert.match(system, /只输出 (IMAGE|EDIT)/)
  }
  // The two prompts that had worked examples keep them.
  assert.ok(AI_CLASSIFIER_PROMPT.includes('例子'))
  assert.ok(AI_CLASSIFIER_IMAGE_PROMPT.includes('例子'))
})

test('a clear, anchored creation request is recognized without the model', () => {
  const positives = [
    '帮我生成一张方形插画：米白色便签纸背景，居中的绿色小植物，清爽简洁，无文字。',
    '请画一幅水彩风格的壁纸',
    '做一张海报，无文字',
    '给我绘制一张方形头像',
    '帮我生成一张居中的绿色小植物插画',
    'Generate a minimal poster of a green plant',
    'create me an illustration of a paper note',
  ]
  for (const request of positives) {
    assert.equal(isClearImageCreationRequest(request), true, request)
  }
})

test('freeform, analytic, structural, quoted, and opted-out requests stay with the model', () => {
  const negatives = [
    '帮我写一段图片说明文字',
    '帮我生成一张图片的说明文字',
    '怎么生成一张插画',
    '如何画一幅海报',
    '帮我生成一张插画？',
    '帮我生成一张插画，可以吗',
    '“帮我生成一张插画”是什么意思',
    '不要生成图片',
    '不用出图，直接说思路',
    '帮我生成一张登录流程的决策树',
    '画一张流程图',
    '帮我生成一张插画的提示词',
    '帮我生成一张插画风格的分析报告',
    '帮我写一段生成插画的代码',
    '帮我生成一张图',
    '帮我生成一张表格',
    'how to generate a poster',
    'draw a flowchart',
  ]
  for (const request of negatives) {
    assert.equal(isClearImageCreationRequest(request), false, request)
  }
  assert.equal(isClearImageCreationRequest(''), false)
  assert.equal(isClearImageCreationRequest('   '), false)
})