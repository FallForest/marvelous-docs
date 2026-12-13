import test from 'node:test';
import assert from 'node:assert/strict';
import { Schema } from '@tiptap/pm/model';
import { EditorState, TextSelection } from '@tiptap/pm/state';
import {
  captureWritingSelection,
  mapWritingSelection,
  replaceWritingSelection,
  resolveWritingSelection,
} from '../src/lib/ai/writing-selection';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'text*' },
    codeBlock: { group: 'block', content: 'text*', code: true },
    text: {},
  },
  marks: { strong: {} },
});

// One paragraph reading "before marked after"; "marked" spans positions 8–14.
const source = schema.nodeFromJSON({
  type: 'doc',
  content: [{
    type: 'paragraph',
    content: [
      { type: 'text', text: 'before ' },
      { type: 'text', marks: [{ type: 'strong' }], text: 'marked' },
      { type: 'text', text: ' after' },
    ],
  }],
});
const state = EditorState.create({ schema, doc: source, selection: TextSelection.create(source, 8, 14) });

test('captures the marked words at their exact positions', () => {
  const target = captureWritingSelection(state);
  assert.ok(target);
  assert.equal(target.from, 8);
  assert.equal(target.to, 14);
  assert.equal(target.text, 'marked');
});

test('replacement stays literal text under the same strong mark', () => {
  const target = captureWritingSelection(state);
  assert.ok(target);
  const tr = replaceWritingSelection(state, target, '<b>literal</b>');
  assert.ok(tr);
  const block = state.apply(tr).doc.firstChild;
  assert.ok(block);
  assert.equal(block.textContent, 'before <b>literal</b> after');
  assert.equal(block.child(1).text, '<b>literal</b>');
  assert.deepEqual(block.child(1).marks.map((mark) => mark.type.name), ['strong']);
  assert.equal(block.child(0).text, 'before ');
  assert.equal(block.child(2).text, ' after');
});

test('a stale document refuses the replacement', () => {
  const target = captureWritingSelection(state);
  assert.ok(target);
  assert.equal(replaceWritingSelection(state.apply(state.tr.insertText('X', 1)), target, 'again'), null);
});

test('collapsed selections are refused', () => {
  const collapsed = EditorState.create({ schema, doc: source, selection: TextSelection.create(source, 8, 8) });
  assert.equal(captureWritingSelection(collapsed), null);
  assert.equal(replaceWritingSelection(state, { doc: source, from: 8, to: 8, text: '' }, 'x'), null);
});

test('selections spanning two blocks are refused', () => {
  const doc = schema.nodeFromJSON({
    type: 'doc',
    content: [
      { type: 'paragraph', content: [{ type: 'text', text: 'first block' }] },
      { type: 'paragraph', content: [{ type: 'text', text: 'second block' }] },
    ],
  });
  const across = EditorState.create({ schema, doc, selection: TextSelection.create(doc, 3, 16) });
  assert.equal(captureWritingSelection(across), null);
  assert.equal(replaceWritingSelection(across, { doc, from: 3, to: 16, text: 'irst blocksecond' }, 'x'), null);
});

test('outside prepends shift the mapped target and only the marked words change', () => {
  const target = captureWritingSelection(state);
  assert.ok(target);

  // "Intro " is inserted before the original target, so everything after
  // position 1 shifts by six and the marked range becomes 14–20.
  const prepend = state.tr.insertText('Intro ', 1);
  const mapped = mapWritingSelection(target, prepend);
  assert.ok(mapped);
  assert.notEqual(mapped.doc, target.doc);
  assert.equal(mapped.from, 14);
  assert.equal(mapped.to, 20);
  assert.equal(mapped.text, 'marked');

  // The original target resolves to the identical range on the prepended doc.
  const next = state.apply(prepend);
  assert.deepEqual(resolveWritingSelection(target, next.doc, mapped.from, mapped.to), mapped);

  const replacement = replaceWritingSelection(next, mapped, 'revised');
  assert.ok(replacement);
  const block = next.apply(replacement).doc.firstChild;
  assert.ok(block);
  assert.equal(block.textContent, 'Intro before revised after');
  assert.equal(block.child(0).text, 'Intro before ');
  assert.equal(block.child(1).text, 'revised');
  assert.deepEqual(block.child(1).marks.map((mark) => mark.type.name), ['strong']);
  assert.equal(block.child(2).text, ' after');
});

test('stale edits and mark-only candidates are refused', () => {
  const target = captureWritingSelection(state);
  assert.ok(target);

  // An insertion strictly inside the captured words disturbs the range.
  assert.equal(mapWritingSelection(target, state.tr.insertText('!', 10)), null);

  // Dropping the captured strong mark changes the range's content identity.
  assert.equal(mapWritingSelection(target, state.tr.removeMark(8, 14, schema.marks.strong)), null);

  // Same coordinates against the edited source no longer cover "marked".
  const edited = state.apply(state.tr.insertText('!', 10));
  assert.equal(resolveWritingSelection(target, edited.doc, 8, 14), null);

  // A remote candidate with matching plain text but no strong mark is refused:
  // equality includes marks, so text alone never satisfies the guard.
  const unmarked = schema.nodeFromJSON({
    type: 'doc',
    content: [{
      type: 'paragraph',
      content: [{ type: 'text', text: 'before marked after' }],
    }],
  });
  assert.equal(unmarked.textBetween(8, 14), target.text);
  assert.equal(resolveWritingSelection(target, unmarked, 8, 14), null);
});

test('a moved cursor with stored marks does not bold the replacement', () => {
  // The captured range 6–11 is mixed: unmarked "e " plus strong "mar".
  const mixed = EditorState.create({
    schema,
    doc: source,
    selection: TextSelection.create(source, 6, 11),
  });
  const target = captureWritingSelection(mixed);
  assert.ok(target);
  assert.equal(target.text, 'e mar');

  // Move the cursor away from the target and arm strong stored marks. Those
  // marks must not leak into a replacement of the captured mixed range.
  const moved = mixed.apply(
    mixed.tr
      .setSelection(TextSelection.create(source, 3))
      .setStoredMarks([schema.marks.strong.create()]),
  );
  const replacement = replaceWritingSelection(moved, target, 'replacement');
  assert.ok(replacement);
  const block = moved.apply(replacement).doc.firstChild;
  assert.ok(block);
  assert.equal(block.textContent, 'beforreplacementked after');
  assert.equal(block.childCount, 3);
  assert.equal(block.child(0).text, 'beforreplacement');
  assert.deepEqual(block.child(0).marks.map((mark) => mark.type.name), []);
  assert.equal(block.child(1).text, 'ked');
  assert.deepEqual(block.child(1).marks.map((mark) => mark.type.name), ['strong']);
  assert.equal(block.child(2).text, ' after');
});
