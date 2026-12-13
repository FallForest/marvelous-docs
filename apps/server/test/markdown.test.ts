import test from 'node:test';
import assert from 'node:assert/strict';
import {
  documentNodeFrom,
  documentPlainText,
  escapeHtml,
  exportResponse,
  firstHeadingTitle,
  markdownToTiptap,
  nodeText,
  searchSnippet,
  slugifyFilename,
  snippetFromText,
  tiptapToHtml,
  tiptapToMarkdown,
  type TiptapNode,
} from '../src/lib/markdown/index.js';
import { schema } from '../src/lib/schema.js';

function validate(document: { type: 'doc'; content: TiptapNode[] }) {
  // Deserializing alone accepts invalid children; the HTML render route does not.
  schema.nodeFromJSON(document).check();
}

function types(document: { content: TiptapNode[] }): string[] {
  return document.content.map(node => node.type);
}

test('parses ATX and Setext headings', () => {
  const document = markdownToTiptap('# One\n\n## Two\n\n###### Six\n\nSetext one\n===\n\nSetext two\n---\n');
  assert.deepEqual(types(document), ['heading', 'heading', 'heading', 'heading', 'heading']);
  assert.deepEqual(document.content.map(node => node.attrs?.level), [1, 2, 6, 1, 2]);
  assert.equal(nodeText(document.content[3]), 'Setext one');
  assert.equal(nodeText(document.content[4]), 'Setext two');
  validate(document);
});

test('parses paragraphs and hard breaks', () => {
  const document = markdownToTiptap('First line\nsecond line.\n\nForced  \nbreak.\n');
  assert.deepEqual(types(document), ['paragraph', 'paragraph']);
  const first = document.content[0].content ?? [];
  assert.equal(first.map(node => node.text ?? node.type).join(''), 'First line second line.');
  const last = document.content[1].content ?? [];
  assert.ok(last.some(node => node.type === 'hardBreak'));
  validate(document);
});

test('parses nested bullet, ordered and task lists', () => {
  const document = markdownToTiptap('- alpha\n- beta\n  - nested\n\n1. first\n2. second\n\n- [ ] todo\n- [x] done\n');
  assert.deepEqual(types(document), ['bulletList', 'orderedList', 'taskList']);
  const bullet = document.content[0];
  assert.equal(bullet.content?.length, 2);
  const beta = bullet.content?.[1];
  assert.deepEqual(beta?.content?.map(node => node.type), ['paragraph', 'bulletList']);
  const ordered = document.content[1];
  assert.equal(ordered.content?.length, 2);
  const taskList = document.content[2];
  assert.deepEqual(taskList.content?.map(item => item.attrs?.checked), [false, true]);
  validate(document);
});

test('retains zero-based ordered lists through the editor schema and both export formats', () => {
  const source = '0. Zero\n1. One\n\n2. Two\n\n1. Default\n';
  const document = markdownToTiptap(source);
  const saved = schema.nodeFromJSON(document);
  saved.check();
  assert.deepEqual(document.content.map(node => node.attrs?.start), [0, 2, undefined]);
  assert.equal(saved.firstChild?.attrs.start, 0);
  const content = { schemaVersion: 1, doc: saved.toJSON() };
  const md = tiptapToMarkdown(content);
  assert.equal(md, source);
  assert.match(tiptapToHtml(content), /<ol start="0"><li><p>Zero<\/p><\/li>/);
  assert.match(tiptapToHtml(content), /<ol start="2"><li><p>Two<\/p><\/li>/);
  assert.match(tiptapToHtml(content), /<ol><li><p>Default<\/p><\/li>/);
  assert.deepEqual(markdownToTiptap(md), document);
});

test('keeps mixed plain and checked items in separate schema-valid lists, including nested ones', () => {
  const source = [
    '- **Planning**',
    '- [x] shipped',
    '- [ ] follow up',
    '  - notes',
    '  - [x] reviewed',
    '- closing',
    '',
    '3. numbered',
    '4. [X] checked',
    '5. remaining',
  ].join('\n');
  const doc = markdownToTiptap(source);
  validate(doc);
  assert.deepEqual(types(doc), ['bulletList', 'taskList', 'bulletList', 'orderedList', 'taskList', 'orderedList']);
  const tasks = doc.content[1].content ?? [];
  assert.deepEqual(tasks.map(item => item.attrs?.checked), [true, false]);
  assert.deepEqual(tasks[1].content?.map(node => node.type), ['paragraph', 'bulletList', 'taskList']);
  assert.equal(doc.content[3].attrs?.start, 3);
  assert.equal(doc.content[5].attrs?.start, 5);
  assert.deepEqual(markdownToTiptap(tiptapToMarkdown(doc)), doc);
});

test('retains wrapped and nested task text with standard indentation and older Docs exports', () => {
  const markdownWithIndent = (width: number) => [
    '- [x] Deliver',
    ' '.repeat(width) + 'on Tuesday',
    '',
    ' '.repeat(width) + 'With the invoice.',
    '',
    ' '.repeat(width) + '- [ ] Notify',
    ' '.repeat(width * 2) + 'by email',
    ' '.repeat(width) + '- Save receipt',
    '- [ ] Follow up',
  ].join('\n');
  const standard = markdownToTiptap(markdownWithIndent(2));
  const legacy = markdownToTiptap(markdownWithIndent(6));
  validate(standard);
  assert.deepEqual(types(standard), ['taskList']);
  assert.deepEqual(standard.content[0].content?.map(node => node.attrs?.checked), [true, false]);
  const item = standard.content[0].content?.[0];
  assert.deepEqual(item?.content?.map(node => node.type), ['paragraph', 'paragraph', 'taskList', 'bulletList']);
  assert.deepEqual(item?.content?.map(nodeText), ['Deliver on Tuesday', 'With the invoice.', 'Notify by email', 'Save receipt']);
  assert.deepEqual(standard, legacy);
  assert.deepEqual(markdownToTiptap(tiptapToMarkdown(standard)), standard);
});

test('preserves heading blocks and empty checkboxes in list items', () => {
  const doc = markdownToTiptap('- # Heading\n- [x] ## Done\n- [ ]\n- [X]\n');
  validate(doc);
  assert.deepEqual(types(doc), ['bulletList', 'taskList']);
  for (const list of doc.content) {
    assert.deepEqual(list.content?.[0].content?.map(node => node.type), ['paragraph', 'heading']);
  }
  assert.deepEqual(doc.content[1].content?.map(node => node.attrs?.checked), [true, false, true]);
  assert.deepEqual(markdownToTiptap(tiptapToMarkdown(doc)), doc);
});

test('exports leading bold and decimal prose while keeping literal list markers as text', () => {
  const markdown = '**Plan** details\n\n12.5 cm\n\n1\\. first  \n2\\) second\n\n\\- literal\n\n\\+ literal\n';
  const doc = markdownToTiptap(markdown);
  validate(doc);
  assert.deepEqual(types(doc), Array(5).fill('paragraph'));
  assert.equal(doc.content[0].content?.[0].marks?.[0].type, 'bold');
  assert.equal(tiptapToMarkdown(doc), markdown);
  assert.deepEqual(markdownToTiptap(tiptapToMarkdown(doc)), doc);
});

test('parses blockquotes with rich content', () => {
  const document = markdownToTiptap('> Quoted **strong**\n> continued\n');
  assert.deepEqual(types(document), ['blockquote']);
  const inner = document.content[0].content ?? [];
  assert.equal(inner[0].type, 'paragraph');
  assert.ok(nodeText(inner[0]).includes('Quoted'));
  validate(document);
});

test('parses fenced and indented code blocks', () => {
  const fenced = markdownToTiptap('```ts\nconst value = 1 < 2;\n```\n');
  assert.deepEqual(types(fenced), ['codeBlock']);
  assert.equal(fenced.content[0].attrs?.language, 'ts');
  assert.equal(nodeText(fenced.content[0]), 'const value = 1 < 2;');
  validate(fenced);

  const indented = markdownToTiptap('    plain code\n    second line\n');
  assert.deepEqual(types(indented), ['codeBlock']);
  assert.equal(nodeText(indented.content[0]), 'plain code\nsecond line');
  validate(indented);
});

test('parses GFM pipe tables with header and body rows', () => {
  const document = markdownToTiptap('| Name | Value |\n| --- | --- |\n| One | 1 |\n| Two | 2 |\n');
  assert.deepEqual(types(document), ['table']);
  const rows = document.content[0].content ?? [];
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0].content?.map(cell => cell.type), ['tableHeader', 'tableHeader']);
  assert.deepEqual(rows[1].content?.map(cell => cell.type), ['tableCell', 'tableCell']);
  assert.equal(nodeText(rows[2].content?.[1]), '2');
  validate(document);
});

test('HTML exports native header and data-cell spans, omitting defaults and invalid counts', () => {
  const cell = (type: 'tableHeader' | 'tableCell', text: string, attrs: TiptapNode['attrs']): TiptapNode => ({
    type, attrs, content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
  });
  const row = (...content: TiptapNode[]): TiptapNode => ({ type: 'tableRow', content });
  const title = cell('tableHeader', 'Quarterly summary', { colspan: 2, rowspan: 1, colwidth: [220, 120] });
  const category = cell('tableCell', 'Category', { rowspan: 2 });
  const first = cell('tableCell', 'First', { colspan: 1, rowspan: 1 });
  const second = cell('tableCell', 'Second', {});
  const document = { type: 'doc' as const, content: [{ type: 'table', content: [row(title), row(category, first), row(second)] }] };
  validate(document);
  const html = tiptapToHtml(document);
  assert.match(html, /<th colspan="2"><p>Quarterly summary<\/p><\/th>/);
  assert.match(html, /<td rowspan="2"><p>Category<\/p><\/td>/);
  assert.match(html, /<td><p>First<\/p><\/td>/);
  for (const attrs of [{ colspan: 1001, rowspan: 65535 }, { colspan: 1.5, rowspan: 0 }, { colspan: '2', rowspan: -1 }]) {
    first.attrs = attrs;
    assert.match(tiptapToHtml(document), /<td><p>First<\/p><\/td>/);
  }
});

test('parses horizontal rules', () => {
  const document = markdownToTiptap('Above\n\n---\n\nBelow\n');
  assert.deepEqual(types(document), ['paragraph', 'horizontalRule', 'paragraph']);
  validate(document);
});

test('parses inline marks and code spans', () => {
  const document = markdownToTiptap('**bold** _italic_ ~~strike~~ <u>under</u> `code`\n');
  const nodes = document.content[0].content ?? [];
  const markTypes = (value: string) => nodes
    .filter(node => node.text === value)
    .flatMap(node => (node.marks ?? []).map(mark => mark.type));
  assert.deepEqual(markTypes('bold'), ['bold']);
  assert.deepEqual(markTypes('italic'), ['italic']);
  assert.deepEqual(markTypes('strike'), ['strike']);
  assert.deepEqual(markTypes('under'), ['underline']);
  assert.deepEqual(markTypes('code'), ['code']);
  validate(document);
});

test('parses links and renders images as linked text', () => {
  const document = markdownToTiptap('[docs](https://example.com "title") and ![chart](https://example.com/c.png)\n');
  const nodes = document.content[0].content ?? [];
  const link = nodes.find(node => node.text === 'docs');
  assert.equal(link?.marks?.[0].type, 'link');
  assert.equal(link?.marks?.[0].attrs?.href, 'https://example.com');
  const image = nodes.find(node => node.text === 'chart');
  assert.equal(image?.marks?.[0].attrs?.href, 'https://example.com/c.png');
  validate(document);
});

test('the standalone HTML body includes only an explicit title not already present as a top-level H1', () => {
  const document = markdownToTiptap('## Contents\n\nA paragraph.');
  const escaped = tiptapToHtml(document, { title: ' Quarterly <plan> & review ' });
  assert.match(escaped, /<article>\s*<h1 class="document-title">Quarterly &lt;plan&gt; &amp; review<\/h1><h2>/);
  for (const options of [{}, { title: '   ' }]) {
    const fallback = tiptapToHtml(document, options);
    assert.match(fallback, /<title>Document<\/title>/);
    assert.doesNotMatch(fallback, /<h1/);
  }
  const existingHeading = markdownToTiptap('# **Quarterly** Plan\n\nDetails.');
  const deduplicated = tiptapToHtml(existingHeading, { title: 'quarterly  plan' });
  assert.equal((deduplicated.match(/<h1/g) ?? []).length, 1);
  assert.match(deduplicated, /<h1><strong>Quarterly<\/strong> Plan<\/h1>/);
  const differentTitle = tiptapToHtml(existingHeading, { title: 'Executive brief' });
  assert.match(differentTitle, /<h1 class="document-title">Executive brief<\/h1><h1>/);
});

test('renders standalone tasks with one checkbox beside each block body and preserves nesting', () => {
  const document = markdownToTiptap('- [x] Completed & reviewed\n  - [ ] Nested\n    with a continuation\n\n- [ ] Another task.');
  validate(document);
  const html = tiptapToHtml(document);
  assert.match(html, /<li class="task-item"><input type="checkbox" disabled checked><div class="task-body"><p>Completed &amp; reviewed<\/p><ul class="task-list">/);
  assert.match(html, /<li class="task-item"><input type="checkbox" disabled><div class="task-body"><p>Nested with a continuation<\/p><\/div><\/li>/);
  assert.equal((html.match(/<input type="checkbox" disabled/g) ?? []).length, 3);
  assert.equal((html.match(/<input type="checkbox" disabled checked/g) ?? []).length, 1);
});

test('escapes HTML for text, code, links and the document title', () => {
  const document = {
    schemaVersion: 1,
    doc: {
      type: 'doc' as const,
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '<script>alert("x")</script>' },
            {
              type: 'text',
              text: ' click',
              marks: [{ type: 'link', attrs: { href: 'javascript:alert(1)' } }],
            },
            { type: 'hardBreak' },
            {
              type: 'text',
              text: ' safe',
              marks: [{ type: 'link', attrs: { href: 'https://example.com/?a=1&b=2' } }],
            },
          ],
        },
        { type: 'codeBlock', attrs: { language: 'html' }, content: [{ type: 'text', text: '<b>&</b>' }] },
      ],
    },
  };
  const html = tiptapToHtml(document, { title: 'A <b> & "quoted"' });
  assert.ok(html.startsWith('<!doctype html>'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('<title>A &lt;b&gt; &amp; &quot;quoted&quot;</title>'));
  assert.ok(html.includes('href="#"'));
  assert.ok(html.includes('href="https://example.com/?a=1&amp;b=2"'));
  assert.ok(html.includes('&lt;b&gt;&amp;&lt;/b&gt;'));
  assert.ok(!html.includes('<script>'));
  assert.equal(escapeHtml('a<b>&"c"'), 'a&lt;b&gt;&amp;&quot;c&quot;');
});

test('round-trips markdown through Tiptap JSON', () => {
  const source = [
    '# Title',
    '',
    'Intro with **bold**, _italic_, ~~strike~~, <u>underline</u> and `code`.',
    '',
    '## Lists',
    '',
    '- alpha',
    '- beta',
    '  - nested',
    '',
    '1. one',
    '2. two',
    '',
    '- [ ] todo',
    '- [x] done',
    '',
    '> quoted',
    '',
    '```js',
    'const value = 1 < 2;',
    '```',
    '',
    '| A | B |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '---',
    '',
    'Closing paragraph.',
    '',
  ].join('\n');
  const first = markdownToTiptap(source);
  const markdown = tiptapToMarkdown(first);
  const second = markdownToTiptap(markdown);
  assert.deepEqual(second, first);
  validate(first);
  validate(second);
  assert.ok(markdown.endsWith('\n'));
  assert.equal(tiptapToMarkdown({ schemaVersion: 1, doc: first }), markdown);
});

test('exports markdown, html and json envelopes with slugged filenames', () => {
  const document = markdownToTiptap('# Quarterly plan\n\nBody.\n');
  const row = { id: '11111111-1111-1111-1111-111111111111', title: 'Quarterly plan', content: { schemaVersion: 1, doc: document } };

  const markdown = exportResponse(row, 'markdown');
  assert.equal(markdown.documentId, row.id);
  assert.equal(markdown.format, 'markdown');
  assert.equal(markdown.filename, 'quarterly-plan.md');
  assert.equal(markdown.content, '# Quarterly plan\n\nBody.\n');

  const html = exportResponse(row, 'html');
  assert.equal(html.filename, 'quarterly-plan.html');
  assert.ok(html.content.includes('<h1>Quarterly plan</h1>'));

  const json = exportResponse(row, 'json');
  assert.equal(json.filename, 'quarterly-plan.json');
  assert.deepEqual(JSON.parse(json.content), row.content);

  assert.equal(slugifyFilename('  Hello, World!  '), 'hello-world');
  assert.equal(slugifyFilename('***'), 'document');
  assert.equal(slugifyFilename('Résumé 2025'), 'resume-2025');
});

test('derives titles from the first level-one heading', () => {
  const document = markdownToTiptap('# Imported title\n\nBody\n');
  assert.equal(firstHeadingTitle(document), 'Imported title');
  assert.equal(firstHeadingTitle(markdownToTiptap('## Second level\n')), null);
  assert.equal(firstHeadingTitle(markdownToTiptap('No heading here.\n')), null);
  assert.deepEqual(documentNodeFrom({ schemaVersion: 1, doc: { type: 'doc', content: [] } }).content, []);
  assert.deepEqual(documentNodeFrom(undefined).content, []);
});
test('extracts plain text and builds focused search snippets', () => {
  const document = markdownToTiptap('# Title\n\nFirst paragraph with the target phrase.\n\n- one\n- two\n');
  const plain = documentPlainText(document);
  assert.match(plain, /First paragraph with the target phrase/);
  assert.match(plain, /one two/);
  const snippet = searchSnippet(document, 'target');
  assert.ok(snippet.includes('target phrase'));
  assert.ok(snippet.length <= 181);
  const fallback = searchSnippet(document, 'missing-term', 20);
  assert.ok(fallback.endsWith('…'));
  const wrapped = searchSnippet({ schemaVersion: 1, doc: document }, 'target');
  assert.ok(wrapped.includes('target phrase'));
});

test('snippets can be windowed from prose that is already flat', () => {
  // Full-text search hands over the indexed text instead of the Tiptap JSON, so
  // both paths must produce the same window for the same document.
  const document = markdownToTiptap('# Title\n\nFirst paragraph with the target phrase.\n\n- one\n- two\n');
  assert.equal(snippetFromText(documentPlainText(document), 'target'), searchSnippet(document, 'target'));
  // Whitespace is collapsed before looking for the term.
  assert.ok(snippetFromText('one\n\n  two   target here', 'target').includes('target here'));
  // Nothing to show.
  assert.equal(snippetFromText('', 'x'), '');
  assert.equal(snippetFromText(null, 'x'), '');
  // A title-only match falls back to the head of the body.
  const head = snippetFromText('alpha beta gamma', 'zzz', 8);
  assert.ok(head.startsWith('alpha'));
  assert.ok(head.endsWith('…'));
});

test('round-trips code fences whose content contains backtick runs', () => {
  const data = '{"type":"chart","label":"a ```` run"}';
  const markdown = [
    'Before paragraph.',
    '',
    '`````ai-visual',
    data,
    '`````',
    '',
    'After paragraph.',
    '',
  ].join('\n');
  const document = markdownToTiptap(markdown);
  const code = document.content[1];
  assert.equal(code.type, 'codeBlock');
  assert.equal(code.attrs?.language, 'ai-visual');
  assert.equal(nodeText(code), data);

  const serialized = tiptapToMarkdown({ schemaVersion: 1, doc: document });
  assert.equal(serialized, markdown);
  assert.deepEqual(markdownToTiptap(serialized), document);
  validate(document);
});

test('keeps the normal three-backtick fence and sanitises language info', () => {
  const doc = (language: unknown) => ({
    type: 'doc',
    content: [{ type: 'codeBlock', attrs: { language }, content: [{ type: 'text', text: 'const value = 1' }] }],
  });
  assert.equal(tiptapToMarkdown({ doc: doc('js') }), '```js\nconst value = 1\n```\n');
  // A language with a newline or backticks must not break out of the info string.
  assert.equal(tiptapToMarkdown({ doc: doc('ai-visual\n```') }), '```ai-visual\nconst value = 1\n```\n');
  assert.equal(tiptapToMarkdown({ doc: doc(undefined) }), '```\nconst value = 1\n```\n');
});

test('round-trips standalone images and aligned paragraphs', () => {
  const md = '![示例](https://example.com/a.png)\n\n正文\n';
  const doc = markdownToTiptap(md);
  const types = doc.content.map(node => node.type);
  assert.ok(types.includes('image'));
  const out = tiptapToMarkdown({ schemaVersion: 1, doc });
  assert.ok(out.includes('![示例](https://example.com/a.png)'));
  const aligned = { schemaVersion: 1, doc: { type: 'doc', content: [{ type: 'paragraph', attrs: { textAlign: 'center' }, content: [{ type: 'text', text: '居中' }] }] } };
  const html = tiptapToHtml(aligned);
  assert.ok(html.includes('text-align:center'));
});

test('preserves inline and display math through the schema, markdown and html exports', () => {
  // Regression: the math nodes must declare `latex` in addAttributes(). Declaring
  // it as an `attrs` object makes schema.nodeFromJSON drop the payload silently.
  const source = [
    'Energy is \\(E=mc^2\\) and a budget of $5 to $10.',
    '',
    'Code `$x^2$` and `\\(y\\)` stays literal.',
    '',
    '$$',
    '\\frac{a}{b}',
    '$$',
    '',
    '> Quoted \\(a < b\\) formula.',
    '>',
    '> $$',
    '> \\frac{c}{d}',
    '> $$',
    '',
    '| Formula | Note |',
    '| --- | --- |',
    '| \\(\\int_0^1 x^2\\,dx\\) | area |',
    '',
  ].join('\n');

  const mathNodes = (node: TiptapNode): TiptapNode[] => [
    ...(node.type === 'mathInline' || node.type === 'mathBlock' ? [node] : []),
    ...(node.content ?? []).flatMap(child => mathNodes(child)),
  ];
  const latexNodes = (document: { type: 'doc'; content: TiptapNode[] }) =>
    mathNodes(document).map(node => ({ type: node.type, latex: node.attrs?.latex }));
  const expected = [
    { type: 'mathInline', latex: 'E=mc^2' },
    { type: 'mathBlock', latex: '\\frac{a}{b}' },
    { type: 'mathInline', latex: 'a < b' },
    { type: 'mathBlock', latex: '\\frac{c}{d}' },
    { type: 'mathInline', latex: '\\int_0^1 x^2\\,dx' },
  ];

  const document = markdownToTiptap(source);
  assert.deepEqual(latexNodes(document), expected);
  // Prices stay text, and delimiters inside a code span stay literal.
  assert.equal(nodeText(document.content[0]), 'Energy is E=mc^2 and a budget of $5 to $10.');
  const codeSpans = (document.content[1].content ?? []).filter(node => (node.marks ?? []).some(mark => mark.type === 'code'));
  assert.deepEqual(codeSpans.map(node => node.text), ['$x^2$', '\\(y\\)']);

  const saved = schema.nodeFromJSON(document).toJSON() as { type: 'doc'; content: TiptapNode[] };
  assert.deepEqual(latexNodes(saved), expected);

  const markdown = tiptapToMarkdown({ schemaVersion: 1, doc: document });
  assert.ok(markdown.includes('\\(E=mc^2\\)'));
  assert.ok(markdown.includes('\\[\n\\frac{a}{b}\n\\]'));
  assert.ok(markdown.includes('\\$5 to \\$10'));
  const reparsed = markdownToTiptap(markdown);
  assert.deepEqual(latexNodes(reparsed), expected);
  assert.deepEqual(reparsed, document);

  const html = tiptapToHtml({ schemaVersion: 1, doc: document }, { title: 'Math' });
  assert.ok(html.includes('<math xmlns="http://www.w3.org/1998/Math/MathML">'));
  assert.ok(html.includes('<math xmlns="http://www.w3.org/1998/Math/MathML" display="block">'));
  assert.ok(html.includes('data-document-math="inline" data-latex="E=mc^2"'));
  assert.ok(html.includes('data-document-math="block" data-latex="\\frac{a}{b}"'));
  // Hostile LaTeX never reaches a tag or attribute unescaped.
  assert.ok(html.includes('data-latex="a &lt; b"'));
  assert.ok(!html.includes('data-latex="a < b"'));
});
