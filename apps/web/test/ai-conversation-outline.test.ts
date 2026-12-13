import assert from 'node:assert/strict';
import test from 'node:test';

import { buildConversationOutline } from '../src/lib/ai/conversation-outline';

type Turn = Parameters<typeof buildConversationOutline>[0][number];

const IMAGE = 'data:image/png;base64,AAAA';

const user = (content = '', extra: Partial<Turn> = {}): Turn => ({ role: 'user', content, ...extra });
const reply = (content = '', extra: Partial<Turn> = {}): Turn => ({ role: 'assistant', status: 'complete', content, ...extra });

const outlineOf = buildConversationOutline;

test('requires six usable answers and skips blanks', () => {
  const base = [
    user('Q1'), reply('A1'), user('Q2'), reply('A2'),
    user('Q3'), reply('A3'), user('Q4'), reply('A4'),
    user('Q5'), reply('A5'), user('Q6'), reply('   '),
    reply(''),
  ];

  assert.equal(outlineOf(base).length, 0);
  assert.deepEqual(outlineOf([...base, reply('A6')]).map(({ label }) => label), ['Q1', 'Q2', 'Q3', 'Q4', 'Q5', 'Q6']);
});

test('keeps active transcript indexes and duplicate user labels', () => {
  const entries = outlineOf([
    user('Explain  the   plan'), reply('first'),
    reply('second'), reply('ignored', { status: 'error' }),
    user('Next'), reply('third'),
    user('Third'), reply('fourth'),
    user('Fourth'), reply('fifth'),
    user('Fifth'), reply('sixth'),
  ]);

  assert.deepEqual(entries.map(({ messageIndex }) => messageIndex), [1, 2, 5, 7, 9, 11]);
  assert.deepEqual(entries.map(({ label }) => label), ['Explain the plan', 'Explain the plan', 'Next', 'Third', 'Fourth', 'Fifth']);
});

test('keeps stopped output and excludes legacy blank completes', () => {
  const entries = outlineOf([
    user('Q1'), reply('A1'), user('Q2'), reply('A2', { status: 'stopped' }),
    user('Q3'), reply('A3'), user('Q4'), reply('   '),
    user('Q5'), reply('A5'), user('Q6'), reply('A6'),
    user('Q7'), reply('A7'), user('Q8'), reply('', { status: 'complete' }),
    user('Q9'), reply('A9', { status: 'error' }), user('Q10'), reply('A10', { status: 'streaming' }),
  ]);

  assert.deepEqual(entries.map(({ messageIndex }) => messageIndex), [1, 3, 5, 9, 11, 13]);
  assert.deepEqual(entries.map(({ label }) => label), ['Q1', 'Q2', 'Q3', 'Q5', 'Q6', 'Q7']);
});

test('counts image-only answers and labels them from attachments', () => {
  const entries = outlineOf([
    user('Q1'), reply('A1'),
    user('  ', { files: [{ name: 'diagram.png' }] }), reply(undefined, { image: IMAGE }),
    user(), reply(undefined, { image: IMAGE, imagePrompt: '流程 图' }),
    user(), reply(undefined, { image: IMAGE }),
    user('Q5'), reply(undefined, { image: IMAGE }),
    user('Q6'), reply('   ', { image: IMAGE }),
  ]);

  assert.deepEqual(entries.map(({ label }) => label), ['Q1', 'diagram.png', '流程 图', '生成的插图', 'Q5', 'Q6']);
});

test('falls back to assistant lines and ordinal labels', () => {
  const entries = outlineOf([
    reply('   \n\n  First   meaningful   line\nsecond'), reply('Second'),
    reply('Third'), reply('Fourth'), reply('Fifth'),
    reply(' '.repeat(401) + 'not a label'),
  ]);

  assert.equal(entries.length, 6);
  assert.equal(entries[0].label, 'First meaningful line');
  assert.equal(entries[5].label, '第 6 条回复');
});

test('clips labels to 64 code points without splitting emoji', () => {
  const entries = outlineOf([user('😀'.repeat(70)), ...Array.from({ length: 6 }, (_, index) => reply(`A${index + 1}`))]);
  const label = entries[0].label;

  assert.equal(Array.from(label).length, 64);
  assert.equal(label, `${'😀'.repeat(63)}…`);
});
