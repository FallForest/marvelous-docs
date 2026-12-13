import { Check } from 'lucide-react'
import { THEMES } from '../../lib/theme'
import type { KeyboardEvent } from 'react'
import type { Theme } from '../../lib/theme'

export type ThemeChoicesProps = {
  currentId: string
  onPick: (id: string) => void
}

/**
 * Theme picker rendered inline inside Settings -> 通用 -> 外观主题.
 *
 * A real radiogroup: one tab stop, arrow keys move focus *and* choose (native
 * radio behaviour), Space/Enter choose the focused row, and each row carries a
 * small swatch strip built from the theme's own tokens.
 *
 * Adding a theme needs nothing here: THEMES is the list.
 */
export function ThemeChoices({ currentId, onPick }: ThemeChoicesProps) {
  const selectedIndex = Math.max(0, THEMES.findIndex((theme) => theme.id === currentId))
  const moveFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End']
    if (!keys.includes(event.key)) return
    const rows = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]'))
    if (!rows.length) return
    const index = rows.indexOf(document.activeElement as HTMLButtonElement)
    const from = index >= 0 ? index : selectedIndex
    const step = event.key === 'ArrowUp' || event.key === 'ArrowLeft' ? -1 : 1
    const next = event.key === 'Home' ? 0
      : event.key === 'End' ? rows.length - 1
        : (from + step + rows.length) % rows.length
    event.preventDefault()
    rows[next]?.focus()
    // A radio group selects as focus moves.
    const theme = THEMES[next]
    if (theme && theme.id !== currentId) onPick(theme.id)
  }
  return <div role="radiogroup" aria-label="外观主题" className="theme-list" onKeyDown={moveFocus}>
    {THEMES.map((theme, index) => <ThemeRow
      key={theme.id}
      theme={theme}
      checked={theme.id === currentId}
      tabIndex={index === selectedIndex ? 0 : -1}
      onSelect={() => onPick(theme.id)}
    />)}
  </div>
}

/**
 * One row of the theme radiogroup.
 */
function ThemeRow({ theme, checked, tabIndex, onSelect }: {
  theme: Theme
  checked: boolean
  tabIndex?: number
  onSelect: () => void
}) {
  return <button
    type="button"
    role="radio"
    aria-checked={checked}
    tabIndex={tabIndex}
    className={'menu-item theme-item' + (checked ? ' is-active' : '')}
    onClick={onSelect}
  >
    <ThemeSwatch theme={theme} />
    <span className="menu-item-copy">
      <b>{theme.name}</b>
      <small>{theme.hint}</small>
    </span>
    {checked && <Check size={15} className="theme-check" />}
  </button>
}

/**
 * A three-stop preview of the palette: page, chrome, accent.
 *
 * The colours come from the theme entry rather than from the live custom
 * properties, because this has to preview a theme that is not applied — a
 * var(--surface) here would resolve to the theme the page is already wearing and
 * every row would look identical.
 */
function ThemeSwatch({ theme }: { theme: Theme }) {
  const [page, chrome, accent] = theme.swatch
  return <span className="theme-swatch" aria-hidden="true">
    <i className="theme-dot" style={{ background: page, borderColor: chrome }} />
    <i className="theme-dot" style={{ background: chrome, borderColor: chrome }} />
    <i className="theme-dot" style={{ background: accent, borderColor: accent }} />
  </span>
}