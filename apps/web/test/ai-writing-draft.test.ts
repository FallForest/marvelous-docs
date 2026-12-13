import test from 'node:test';
import assert from 'node:assert/strict';
import {
  appendWritingDraftVersion,
  draftTitle,
  normalizeWritingDraftHistory,
  sameWritingDraft,
  sanitizeWritingContent,
  writingDraftContext,
  type AiWritingDraft,
  type AiWritingDraftVersion,
} from '../src/lib/ai/writing-draft';
import type { DocJson } from '../src/lib/types';
import { appendDocumentSourceLinks, appendWebSourceLinks, documentSourceHref } from '../src/lib/ai/document-sources';

test('draftTitle skips fenced headings, trims ATX closers and caps length', () => {
  const markdown = ['```md', '# 代码里的标题', '```', '## 真正的标题 ##'].join('\n');

  assert.equal(draftTitle(markdown), '真正的标题');
  assert.equal(draftTitle('没有标题的正文'), 'AI 稿件');
  assert.equal(draftTitle(`# ${'题'.repeat(100)}`), '题'.repeat(80));
});

const input: DocJson = {
  schemaVersion: 1,
  doc: {
    type: 'doc',
    content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '概览', marks: [{ type: 'bold' }] }] },
      { type: 'image', attrs: { src: 'https://cdn.example.com/a.png', alt: '架构图' } },
      { type: 'paragraph', content: [{ type: 'text', text: '正文' }] },
      { type: 'image', attrs: { src: 'https://cdn.example.com/b.png' } },
    ],
  },
};

test('sanitizeWritingContent strips images and keeps text formatting', () => {
  const before = JSON.stringify(input);
  const result = sanitizeWritingContent(input);
  const json = JSON.stringify(result);

  assert.equal(result.schemaVersion, 1);
  assert.match(json, /"type":"heading"/);
  assert.match(json, /"type":"bold"/);
  assert.match(json, /"text":"架构图"/);
  assert.doesNotMatch(json, /"type":"image"/);
  assert.doesNotMatch(json, /https?:\/\//);
  assert.equal(JSON.stringify(input), before);
});

test('writingDraftContext keeps inline and display formulas in context order', () => {
  const draft: AiWritingDraft = {
    title: '数学稿件',
    content: {
      schemaVersion: 1,
      doc: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '面积 ' }, { type: 'mathInline', attrs: { latex: 'x^2' } }] },
          { type: 'mathBlock', attrs: { latex: '\\frac{a}{b}' } },
          { type: 'paragraph', content: [{ type: 'text', text: '后文' }] },
        ],
      },
    },
  };

  assert.equal(
    writingDraftContext(draft, 10_000),
    '【用户修订的当前稿件】\n数学稿件\n面积 \\(x^2\\)\n\\[\n\\frac{a}{b}\n\\]\n后文',
  );
});

test('AI document source links stay ordinary editor links', () => {
  assert.equal(
    documentSourceHref('doc-id', 'https://docs.example/team/?share=secret#highlight'),
    'https://docs.example/team/?doc=doc-id',
  );

  const body: DocJson = {
    schemaVersion: 1,
    doc: {
      type: 'doc',
      content: [
        { type: 'codeBlock', content: [{ type: 'text', text: '# incomplete markdown fence' }] },
      ],
    },
  };

  const output = appendDocumentSourceLinks(
    body,
    [{ documentId: 'doc-id', title: 'Plan [link] <x>', truncated: true }],
    'https://docs.example/team/?share=secret#highlight',
  );
  const blocks = output.doc.content as Array<{ type: string }>;
  const json = JSON.stringify(output);

  assert.deepEqual(blocks.map(block => block.type), ['codeBlock', 'heading', 'bulletList']);
  assert.ok(json.includes('Plan [link] <x>'));
  assert.ok(json.includes('https://docs.example/team/?doc=doc-id'));
  assert.ok(!json.includes('share=secret'));
  assert.equal((body.doc.content as unknown[]).length, 1);
});

test('web source links keep the visual block first and add deduplicated native links', () => {
  const visual = '{"type":"flow","steps":["收集","整理"]}';
  const body: DocJson = {
    schemaVersion: 1,
    doc: {
      type: 'doc',
      content: [
        { type: 'codeBlock', attrs: { language: 'ai-visual' }, content: [{ type: 'text', text: visual }] },
      ],
    },
  };

  const output = appendWebSourceLinks(body, [
    { url: 'https://www.example.com/a?from=chat#section', title: '第一手资料', startIndex: 0, endIndex: 4 },
    { url: 'javascript:alert(1)', title: '脚本链接', startIndex: 0, endIndex: 4 },
    { url: 'https://www.example.com/a?from=chat#section', title: '重复资料', startIndex: 0, endIndex: 4 },
    { url: 'https://docs.example.org/b', title: '第二手资料', startIndex: 0, endIndex: 4 },
  ]);

  const blocks = output.doc.content as Array<{
    type: string;
    attrs?: { level?: number };
    content?: Array<{ type: string; content?: Array<{ type: string; text?: string; marks?: unknown[] }> }>;
  }>;
  const json = JSON.stringify(output);

  assert.deepEqual(blocks.map(block => block.type), ['codeBlock', 'heading', 'bulletList']);
  // The structured visual stays the prefix, byte for byte.
  assert.deepEqual(blocks[0], body.doc.content[0]);
  assert.equal(blocks[1].attrs?.level, 3);
  assert.equal(blocks[1].content?.[0]?.text, '网页引用');

  const links = (blocks[2].content ?? []).map(item => item.content?.[0]?.content?.[0]);
  assert.equal(links.length, 2);
  assert.deepEqual(links.map(link => link?.text), ['第一手资料', '第二手资料']);
  for (const link of links) {
    assert.deepEqual(link?.marks, [{
      type: 'link',
      attrs: {
        href: link?.text === '第一手资料'
          ? 'https://www.example.com/a?from=chat#section'
          : 'https://docs.example.org/b',
        target: '_blank',
        rel: 'noopener noreferrer',
      },
    }]);
  }
  // The unsafe scheme never survives, and the repeated URL appears once.
  assert.ok(!json.includes('javascript:'));
  assert.equal(json.split('https://www.example.com/a?from=chat#section').length, 2);
  assert.ok(!json.includes('重复资料'));
  // The caller's document is not mutated in place.
  assert.equal((body.doc.content as unknown[]).length, 1);
});

const ISO = '2026-01-01T08:00:00.000Z';
const MAX_HISTORY_SIZE = 240_000;
const MAX_VERSIONS = 5;

function docOf(text: string): DocJson {
  return {
    schemaVersion: 1,
    doc: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
    },
  };
}

function versionOf(id: string, text: string, createdAt = ISO): AiWritingDraftVersion {
  return { id, createdAt, title: `版本 ${id}`, content: docOf(text) };
}

function draftSize(draft: AiWritingDraft): number {
  return JSON.stringify(draft.content).length
    + (draft.history ?? []).reduce(
      (total, version) => total + version.title.length + JSON.stringify(version.content).length,
      0,
    );
}

test('appendWritingDraftVersion records the displaced working version and never the head', () => {
  const initial: AiWritingDraft = { title: '初稿', content: docOf('第一版正文') };
  const edited: AiWritingDraft = { title: '第二稿', content: docOf('第二版正文') };

  // Same body and title differ, so this is a real checkpoint, not a no-op.
  assert.equal(sameWritingDraft(initial, edited), false);

  const afterEdit = appendWritingDraftVersion(edited, initial, 'version-1', ISO);
  assert.equal(afterEdit.history?.length, 1);
  assert.deepEqual(afterEdit.history?.[0], {
    id: 'version-1',
    createdAt: ISO,
    title: '初稿',
    content: initial.content,
  });
  // The displaced version is stored; the current head is not.
  assert.equal(sameWritingDraft(afterEdit.history![0]!, initial), true);
  assert.equal(afterEdit.history!.some(version => sameWritingDraft(version, afterEdit)), false);
  // Attaching history does not count as a content change.
  assert.equal(sameWritingDraft(afterEdit, edited), true);
  // The input draft is left alone.
  assert.equal(edited.history, undefined);

  // Restoring the earlier version displaces the edited working copy instead.
  const restored: AiWritingDraft = { ...initial, history: afterEdit.history };
  const afterRestore = appendWritingDraftVersion(restored, afterEdit, 'version-2', ISO);
  assert.deepEqual(afterRestore.history?.map(version => version.id), ['version-2']);
  assert.equal(afterRestore.history![0]!.title, '第二稿');
  assert.deepEqual(afterRestore.history![0]!.content, edited.content);
  // The restored head matches the current draft, so it is not snapshotted.
  assert.equal(afterRestore.history!.some(version => sameWritingDraft(version, afterRestore)), false);

  // Re-editing after the restore accumulates newest-last and drops the stale copy.
  const reedited: AiWritingDraft = { title: '第三稿', content: docOf('第三版正文'), history: afterRestore.history };
  const afterReedit = appendWritingDraftVersion(reedited, afterRestore, 'version-3', ISO);
  assert.deepEqual(afterReedit.history?.map(version => version.id), ['version-2', 'version-3']);
  assert.equal(afterReedit.history![1]!.title, '初稿');
});

test('normalizeWritingDraftHistory keeps the latest five valid unique versions oldest-first', () => {
  const current: AiWritingDraft = { title: '当前稿件', content: docOf('当前正文') };
  const valid = [1, 2, 3, 4, 5, 6, 7].map(index => versionOf(`version-${index}`, `第 ${index} 版正文`));
  const source: AiWritingDraftVersion[] = [
    valid[0]!,
    {} as AiWritingDraftVersion,
    valid[1]!,
    { ...valid[2]!, createdAt: '昨天下午' },
    valid[2]!,
    versionOf('version-2', '重复 id 的另一份正文'),
    { ...valid[3]!, content: { schemaVersion: 1 } as DocJson },
    valid[3]!,
    valid[4]!,
    null as unknown as AiWritingDraftVersion,
    valid[5]!,
    valid[6]!,
  ];

  const history = normalizeWritingDraftHistory({ ...current, history: source });
  assert.deepEqual(history.map(version => version.id), [
    'version-3', 'version-4', 'version-5', 'version-6', 'version-7',
  ]);
  assert.equal(history.length, MAX_VERSIONS);
  assert.ok(history.every(version => version.createdAt === ISO));
  assert.ok(history.every(version => version.content.schemaVersion === 1));
  // Oldest entries are the ones evicted, so order stays oldest to newest.
  assert.match(JSON.stringify(history[0]!.content), /第 3 版正文/);
  assert.match(JSON.stringify(history[4]!.content), /第 7 版正文/);
  // Malformed input cannot smuggle a history in, and the draft itself is untouched.
  assert.deepEqual(normalizeWritingDraftHistory({ ...current, history: 'nope' as unknown as AiWritingDraftVersion[] }), []);
  assert.deepEqual(normalizeWritingDraftHistory(current), []);
  assert.equal(current.history, undefined);
  assert.deepEqual(
    normalizeWritingDraftHistory({ title: '坏正文', content: { schemaVersion: 2 } as unknown as DocJson, history: [valid[0]!] }),
    [],
  );
});

test('normalizeWritingDraftHistory and appendWritingDraftVersion evict oversized history oldest-first', () => {
  const body = docOf('正'.repeat(120_000));
  const current: AiWritingDraft = { title: '长稿件', content: body };
  const big = [1, 2, 3, 4, 5, 6].map(index =>
    versionOf(`big-${index}`, `${index}`.repeat(50_000)),
  );
  const draft: AiWritingDraft = { ...current, history: big };
  assert.ok(draftSize(draft) > MAX_HISTORY_SIZE);

  const history = normalizeWritingDraftHistory(draft);
  const normalized: AiWritingDraft = { ...current, history };
  assert.ok(history.length > 0 && history.length < big.length);
  assert.ok(history.length <= MAX_VERSIONS);
  assert.ok(draftSize(normalized) <= MAX_HISTORY_SIZE);
  // The newest snapshots survive; only the oldest are shifted out.
  assert.deepEqual(history.map(version => version.id), ['big-5', 'big-6']);
  // The current draft is still the same valid body.
  assert.equal(sameWritingDraft(normalized, current), true);
  assert.deepEqual(normalized.content, body);

  // Appending another huge version evicts from the oldest end but keeps the head.
  const edited: AiWritingDraft = { title: '长稿件', content: docOf('改'.repeat(110_000)) };
  const appended = appendWritingDraftVersion(edited, current, 'big-7', ISO);
  assert.ok(draftSize(appended) <= MAX_HISTORY_SIZE);
  assert.ok(appended.history!.length <= MAX_VERSIONS);
  assert.equal(appended.history![appended.history!.length - 1]!.id, 'big-7');
  assert.deepEqual(appended.content, edited.content);
  assert.equal(sameWritingDraft(appended, edited), true);
  // A snapshot no longer fits at all: it is dropped rather than the live draft.
  const full: AiWritingDraft = { ...edited, content: docOf('改'.repeat(120_000)), history: big };
  const squeezed = appendWritingDraftVersion(full, current, 'big-8', ISO);
  assert.ok(draftSize(squeezed) <= MAX_HISTORY_SIZE);
  assert.deepEqual(squeezed.history, []);
  assert.equal(sameWritingDraft(squeezed, full), true);
  assert.equal(draftSize(full) > MAX_HISTORY_SIZE, true);
});
