import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DURATION } from '../src/lib/motion.ts'

const WEB_ROOT = resolve(import.meta.dirname, '..')
const REPO_ROOT = resolve(WEB_ROOT, '../..')
const SRC = join(WEB_ROOT, 'src')
const STYLES = join(SRC, 'styles')

const readStyle = (name: string) => readFileSync(join(STYLES, name), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')

test('tokens.css declares all unified spacing, type, control, icon, radius, and shell tokens', () => {
  const tokens = readStyle('tokens.css')
  const required = [
    '--space-1', '--space-2', '--space-3', '--space-4', '--space-5', '--space-6', '--space-8',
    '--text-xs', '--text-sm', '--text-md', '--text-base', '--text-lg', '--text-xl', '--text-display',
    '--control-sm', '--control-md', '--control-lg', '--control-touch',
    '--icon-xs', '--icon-sm', '--icon-md', '--icon-lg',
    '--radius-hand-sm', '--radius-hand-md',
    '--shell-sidebar-w', '--shell-topbar-h', '--shell-panel-w',
  ]
  const missing = required.filter((token) => !new RegExp(`${token}\\s*:`).test(tokens))
  assert.deepEqual(missing, [], 'missing design-system tokens in tokens.css: ' + missing.join(', '))
})

test('motion durations stay within the responsive budget and match lib/motion.ts', () => {
  const tokens = readStyle('tokens.css')
  const readMs = (name: string) => {
    const match = new RegExp(`--duration-${name}\\s*:\\s*(\\d+)ms`).exec(tokens)
    assert.ok(match, `missing --duration-${name}ms token`)
    return Number(match[1])
  }

  const instant = readMs('instant')
  const fast = readMs('fast')
  const base = readMs('base')
  const slow = readMs('slow')
  const lazy = readMs('lazy')

  assert.ok(instant <= 80, `instant duration ${instant}ms exceeds 80ms budget`)
  assert.ok(fast <= 140, `fast duration ${fast}ms exceeds 140ms budget`)
  assert.ok(base <= 160, `base duration ${base}ms exceeds 160ms budget`)

  assert.deepEqual(DURATION, { instant, fast, base, slow, lazy }, 'DURATION in lib/motion.ts must mirror tokens.css')
})

test('no stylesheet uses expensive >=12px backdrop-filter blur over paper textures', () => {
  const offenders: string[] = []
  for (const name of readdirSync(STYLES).filter((file) => file.endsWith('.css'))) {
    const css = readStyle(name)
    for (const match of css.matchAll(/backdrop-filter\s*:\s*[^;{}]*blur\((\d+(?:\.\d+)?)px\)/g)) {
      if (Number(match[1]) >= 12) offenders.push(`${name}: blur(${match[1]}px)`)
    }
  }
  assert.deepEqual(offenders, [], 'heavy backdrop-filter blurs stall GPU compositing on tiled surfaces')
})

test('core UI primitives, surface classes, and ArtIcon size helpers exist', () => {
  const uiDir = join(SRC, 'components/ui')
  const expected = ['ArtIcon.tsx', 'Badge.tsx', 'Button.tsx', 'Dialog.tsx', 'EmptyState.tsx', 'IconButton.tsx', 'Popover.tsx', 'Select.tsx']
  const missingFiles = expected.filter((file) => !existsSync(join(uiDir, file)))
  assert.deepEqual(missingFiles, [], 'missing UI primitive(s): ' + missingFiles.join(', '))

  const surfaces = readStyle('surfaces.css')
  for (const cls of ['.ui-btn', '.ui-icon-btn', '.ui-badge', '.ui-empty']) {
    assert.ok(surfaces.includes(cls), `surfaces.css must define ${cls}`)
  }

  const layout = readStyle('layout.css')
  for (const size of ['xs', 'sm', 'md', 'lg']) {
    assert.ok(layout.includes(`.art-icon.is-size-${size}`), `layout.css must define .art-icon.is-size-${size}`)
  }
})

test('DESIGN-SYSTEM.md exists and is linked from AGENTS.md', () => {
  const specPath = join(REPO_ROOT, 'docs/DESIGN-SYSTEM.md')
  assert.ok(existsSync(specPath), 'docs/DESIGN-SYSTEM.md must exist')
  const agents = readFileSync(join(REPO_ROOT, 'AGENTS.md'), 'utf8')
  assert.ok(agents.includes('docs/DESIGN-SYSTEM.md'), 'AGENTS.md must instruct agents to read docs/DESIGN-SYSTEM.md')
})
