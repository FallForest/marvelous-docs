import test from 'node:test'
import assert from 'node:assert/strict'
import { parseVisualSpec } from '../src/lib/ai/visual.ts'
import type { AiVisual } from '../src/lib/ai/types.ts'

/**
 * The `tree` form is the one visual shape with a recursive envelope, so these
 * cases pin what the grammar promises: ordered nested nodes, a title that falls
 * back to the root label, a bounded optional note, and whole-tree rejection when
 * a child list, a key or the depth/node budget is wrong. Nothing here renders.
 */

function parseTree(input: Record<string, unknown>): Extract<AiVisual, { type: 'tree' }> {
  const visual = parseVisualSpec(JSON.stringify(input))
  if (!visual || visual.type !== 'tree') assert.fail('expected a tree: ' + JSON.stringify(input))
  return visual
}

const leaf = (label: string) => ({ label })
const branch = (label: string, children: Array<Record<string, unknown>>) => ({ label, children })

test('tree keeps nested nodes in source order', () => {
  const visual = parseTree({
    type: 'tree',
    title: '条件判断',
    root: branch(' 是否在线 ', [
      { label: '在线', note: ' 前台轮询 ', children: [leaf('同步文档')] },
      branch('离线', [leaf('保存本地稿')]),
    ]),
  })

  assert.equal(visual.title, '条件判断')
  assert.deepEqual(visual.root, {
    label: '是否在线',
    children: [
      { label: '在线', note: '前台轮询', children: [leaf('同步文档')] },
      { label: '离线', children: [leaf('保存本地稿')] },
    ],
  })
  assert.deepEqual(
    visual.root.children?.map((child) => child.label),
    ['在线', '离线'],
    'siblings keep the order the model wrote',
  )
})

test('tree subtitle defaults to the root label when the title is missing or blank', () => {
  const missing = parseTree({
    type: 'tree',
    root: branch('是否在线', [leaf('在线')]),
  })
  assert.equal(missing.title, '是否在线')

  const blank = parseTree({
    type: 'tree',
    title: '   ',
    root: branch('是否在线', [leaf('在线')]),
  })
  assert.equal(blank.title, '是否在线')
})

test('tree trims, omits and bounds the optional note', () => {
  const blankNote = parseTree({
    type: 'tree',
    root: { label: '是否在线', note: '   ', children: [leaf('在线')] },
  })
  assert.equal('note' in blankNote.root, false, 'a blank note is omitted, not kept empty')

  const longest = parseTree({
    type: 'tree',
    root: branch('是否在线', [{ label: '在线', note: 'x'.repeat(180) }]),
  })
  assert.equal(longest.root.children?.[0].note, 'x'.repeat(180))

  assert.equal(parseVisualSpec(JSON.stringify({
    type: 'tree',
    root: branch('是否在线', [{ label: '在线', note: 'x'.repeat(181) }]),
  })), null, 'a note over 180 characters is rejected')

  assert.equal(parseVisualSpec(JSON.stringify({
    type: 'tree',
    root: { label: '是否在线', note: 1, children: [leaf('在线')] },
  })), null, 'a non-string note is rejected, not stringified')
})

test('tree rejects a child list that is absent, empty, too wide or malformed', () => {
  const cases: Array<[string, unknown]> = [
    ['root without children', { label: '是否在线' }],
    ['empty child list', branch('是否在线', [])],
    ['empty descendant list', branch('是否在线', [{ label: '在线', children: [] }])],
    ['six siblings', branch('是否在线', [1, 2, 3, 4, 5, 6].map((n) => leaf('节点' + n)))],
    ['non-array children', { label: '是否在线', children: '在线' }],
    ['child is not an object', { label: '是否在线', children: ['在线'] }],
    ['child has a blank label', branch('是否在线', [{ label: '   ' }])],
    ['grandchild has a blank label', branch('是否在线', [branch('在线', [leaf(' ')])])],
  ]

  for (const [name, root] of cases) {
    assert.equal(parseVisualSpec(JSON.stringify({ type: 'tree', root })), null, name)
  }
})

test('tree accepts depth three and rejects depth four', () => {
  const chain = (levels: number): Record<string, unknown> => {
    let deepest: Record<string, unknown> = leaf('L' + (levels - 1))
    for (let level = levels - 2; level >= 0; level -= 1) {
      deepest = branch('L' + level, [deepest])
    }
    return deepest
  }

  const fourLevels = parseTree({ type: 'tree', root: chain(4) })
  assert.deepEqual(fourLevels.root, chain(4), 'root plus three descendant levels is allowed')

  assert.equal(parseVisualSpec(JSON.stringify({ type: 'tree', root: chain(5) })), null,
    'a fifth level exceeds the depth budget')
})

test('tree stops above twenty nodes even when the JSON fits comfortably', () => {
  const wide = (perChild: number): Record<string, unknown> => branch('root', [0, 1, 2, 3, 4].map((row) =>
    branch('行' + row, Array.from({ length: perChild }, (_, index) => leaf(`格${row}-${index}`)))))

  // 1 root + 5 children + 15 grandchildren = 21 nodes, still far below 6,000 chars.
  const source = JSON.stringify({ type: 'tree', root: wide(3) })
  assert.ok(source.length < 6_000, 'the size gate cannot be what rejects this tree')
  assert.equal(parseVisualSpec(source), null, 'twenty-one nodes exceed the node budget')

  const accepted = wide(3)
  const rows = accepted.children as Array<Record<string, unknown>>
  rows[4].children = (rows[4].children as Array<Record<string, unknown>>).slice(0, 2)
  // 1 + 5 + (3 + 3 + 3 + 3 + 2) = 20 nodes: the boundary is inclusive.
  assert.deepEqual(parseTree({ type: 'tree', root: accepted }).root, accepted)
})

test('tree rejects unknown keys instead of echoing them', () => {
  assert.equal(parseVisualSpec(JSON.stringify({
    type: 'tree',
    title: '条件判断',
    subtitle: '不算数',
    root: branch('是否在线', [leaf('在线')]),
  })), null, 'a top-level extra key rejects the whole diagram')

  assert.equal(parseVisualSpec(JSON.stringify({
    type: 'tree',
    root: { label: '是否在线', colour: 'red', children: [leaf('在线')] },
  })), null, 'a node extra key rejects the whole diagram')

  assert.equal(parseVisualSpec(
    '{"type":"tree","root":{"label":"是否在线","children":[{"label":"在线"}],"__proto__":{"polluted":true}}}',
  ), null, 'a prototype marker used as a key is still just an unknown key')
})

test('tree keeps marker-like model text inside labels literal', () => {
  const markers = ['__proto__', 'constructor', '<<<<<<< HEAD', '</script>', 'root.children']
  const visual = parseTree({
    type: 'tree',
    title: '合并标记',
    root: branch('合并冲突', markers.map((marker) => leaf(marker))),
  })

  assert.deepEqual(visual.root.children?.map((child) => child.label), markers)
  assert.equal(Object.getPrototypeOf(visual.root), Object.prototype)
})