import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifierMessages,
  imageFollowupClassifierMessages,
  parseAutoWebSearchQuery,
} from '../src/lib/ai/prompt.js';

/** Plain history: one latest request, no new image attachment. */
const plainHistory = [
  { role: 'user' as const, content: '现在最新的 Node.js LTS 是哪个版本' },
];

/** History whose previous completed assistant answer was an image. */
const imageHistory = [
  { role: 'user' as const, content: '画一只红狐狸' },
  { role: 'assistant' as const, content: '已生成图片。' },
  { role: 'user' as const, content: '这张图里的动物有哪些习性' },
];

test('the SEARCH prompt is opt-in for the plain and previous-image classifiers only', () => {
  const plainOptIn = classifierMessages(plainHistory, false, true)[0]?.content ?? '';
  const plainDefault = classifierMessages(plainHistory)[0]?.content ?? '';
  const imageOptIn = imageFollowupClassifierMessages(imageHistory, true)[0]?.content ?? '';
  const imageDefault = imageFollowupClassifierMessages(imageHistory)[0]?.content ?? '';

  // Both opted-in classifiers advertise the exact SEARCH envelope and its public-intent rule.
  for (const system of [plainOptIn, imageOptIn]) {
    assert.ok(system.includes('"intent":"SEARCH"'), 'opt-in names the SEARCH JSON intent');
    assert.ok(system.includes('公开事实'), 'opt-in limits SEARCH to public, time-varying facts');
    assert.ok(system.includes('{"intent":"SEARCH","query":'), 'opt-in gives the two-key query shape');
  }
  // An opt-in is additive: the original token-only outcome survives.
  assert.match(plainOptIn, /只输出 IMAGE 或 CHAT/);
  assert.match(imageOptIn, /只输出 EDIT、INSPECT、IMAGE、CHAT/);

  // The default stays the old contract, byte for byte: no SEARCH intent at all.
  for (const system of [plainDefault, imageDefault]) {
    assert.ok(!system.includes('"intent":"SEARCH"'), 'default keeps the token-only outcome');
  }
});

test('only strict standalone SEARCH JSON with a standalone public question parses', () => {
  const query = '2026 年最新的 Node.js LTS 版本是什么';
  const valid = JSON.stringify({ intent: 'SEARCH', query });
  assert.equal(parseAutoWebSearchQuery(valid), query);

  const rejected = [
    // Prefix prose before the object.
    '下面是搜索结果：' + valid,
    // Markdown-fenced JSON.
    '```json\n' + valid + '\n```',
    // Wrong intent token.
    JSON.stringify({ intent: 'CHAT', query }),
    // Extra key beyond intent and query.
    JSON.stringify({ intent: 'SEARCH', query, extra: 'x' }),
    // A synthetic credential leading the query.
    JSON.stringify({ intent: 'SEARCH', query: 'sk-testtesttesttest 是哪个模型的 key' }),
    // A synthetic credential nested inside surrounding wording.
    JSON.stringify({ intent: 'SEARCH', query: '把这个 sk-testtesttesttest 换成正式密钥后怎么配置' }),
    // URLs never belong in the query.
    JSON.stringify({ intent: 'SEARCH', query: 'https://example.com/releases 的最新版本' }),
    JSON.stringify({ intent: 'SEARCH', query: 'www.example.com 上写的现行规则' }),
    // A newline, even when validly JSON-escaped, is rejected.
    JSON.stringify({ intent: 'SEARCH', query: '第一行\n第二行' }),
  ];
  for (const value of rejected) {
    assert.equal(parseAutoWebSearchQuery(value), null, value);
  }
});

test('valid escaped Chinese at 300 characters is accepted while more than 320 is rejected', () => {
  const accepted = '变'.repeat(300);
  const escaped = '{"intent":"SEARCH","query":"' + '\\u53d8'.repeat(300) + '"}';
  assert.equal(parseAutoWebSearchQuery(escaped), accepted);
  assert.equal(parseAutoWebSearchQuery(JSON.stringify({ intent: 'SEARCH', query: accepted })), accepted);

  const overLimit = '变'.repeat(321);
  assert.equal(parseAutoWebSearchQuery(JSON.stringify({ intent: 'SEARCH', query: overLimit })), null);
});
