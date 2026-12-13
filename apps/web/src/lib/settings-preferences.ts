import type { AiImageSize, AiMode } from './ai/types'
import type { ExportTarget } from './types'

/**
 * The preferences that belong to one signed-in account.
 *
 * These are product choices, not credentials: a layout, a waiting-game switch,
 * the AI defaults, and an export format. Nothing here is an authorization
 * value or a document body, so the object can be written to local storage and
 * read back without leaking anything a browser profile should not already
 * hold.
 *
 * Theme is deliberately absent. Appearance is a browser-wide choice owned by
 * `useTheme` and its own key; opening a second account on the same machine must
 * not repaint the window, and switching accounts must not silently change it.
 */
export type AssistantPresentation = 'page' | 'modal' | 'dock'

export type SettingsPreferences = {
  assistantLayout: 'contextual' | AssistantPresentation
  waitingGame: boolean
  defaultMode: AiMode
  /** Empty means "let the server choose", which is also the safe default. */
  defaultModel: string
  defaultImageSize: AiImageSize | ''
  exportFormat: Exclude<ExportTarget, 'print'>
}

/**
 * The sections a settings screen can be split into.
 *
 * Declared next to the preferences so a screen and the thing it edits agree on
 * the navigation vocabulary instead of spelling "models" three different ways.
 */
export type SettingsSection = 'general' | 'models' | 'personalization' | 'documents' | 'account'

/**
 * What a fresh account sees, and what a damaged stored value falls back to.
 *
 * `waitingGame` starts on because the waiting screen is a small delight rather
 * than a distraction; the AI defaults start neutral so a new account does not
 * inherit one user's model choice.
 */
export const DEFAULT_SETTINGS_PREFERENCES: SettingsPreferences = Object.freeze<SettingsPreferences>({
  assistantLayout: 'contextual',
  waitingGame: true,
  defaultMode: 'auto',
  defaultModel: '',
  defaultImageSize: '',
  exportFormat: 'markdown',
})

const LAYOUTS: readonly SettingsPreferences['assistantLayout'][] = ['contextual', 'page', 'dock', 'modal']
const MODES: readonly SettingsPreferences['defaultMode'][] = ['auto', 'chat', 'image']
const IMAGE_SIZES: readonly SettingsPreferences['defaultImageSize'][] = ['', '1024x1024', '1024x1536', '1536x1024']
// `print` is deliberately excluded: it is a one-off browser action, not a
// document format this preference can remember.
const EXPORT_FORMATS: readonly SettingsPreferences['exportFormat'][] = ['markdown', 'html', 'json', 'pdf']

/** Longest model id we accept. Real ids are far shorter; this is a sanity cap. */
const MAX_MODEL_LENGTH = 100

const STORAGE_PREFIX = 'mdocs-settings-v1'

/**
 * One key per account. Account ids are server-issued opaque strings, the same
 * ones the draft cache already interpolates into its keys.
 */
export const settingsPreferencesKey = (userId: string): string =>
  `${STORAGE_PREFIX}:${userId}`

const defaults = (): SettingsPreferences => ({ ...DEFAULT_SETTINGS_PREFERENCES })

/**
 * `localStorage` when the page has one.
 *
 * Tests and non-browser hosts may expose it on `globalThis` instead of under
 * `window`; the access still sits inside the caller's try/catch, so a blocked
 * or absent store becomes the defaults rather than an exception.
 */
function defaultStorage(): Storage {
  return typeof window !== 'undefined' && window.localStorage
    ? window.localStorage
    : globalThis.localStorage
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Returns the stored value only when it is one of the enum's own members. */
function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value) ? value as T : null
}

/**
 * Model ids are opaque labels for the server.
 *
 * Leading and trailing whitespace is noise from a text field, so it is dropped;
 * an empty result is meaningful and means "use the server default". A value
 * over the length cap is not a model id we can trust, so it fails closed to the
 * empty default instead of being sent upstream.
 */
function normalizeModel(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  return trimmed.length <= MAX_MODEL_LENGTH ? trimmed : ''
}

/**
 * Rebuilds a complete, valid preference set from anything at all.
 *
 * Every field is validated and defaulted independently: one corrupt field
 * should not discard the five choices beside it. Only the fields below are
 * copied, so an object that was hand-edited to carry extra data (an
 * authorization value in a pasted blob, a future field this build does not
 * understand) is reduced to exactly the known shape.
 */
export function normalizeSettingsPreferences(value: unknown): SettingsPreferences {
  const record = isRecord(value) ? value : {}
  return {
    assistantLayout: oneOf(record.assistantLayout, LAYOUTS) ?? DEFAULT_SETTINGS_PREFERENCES.assistantLayout,
    waitingGame: typeof record.waitingGame === 'boolean'
      ? record.waitingGame
      : DEFAULT_SETTINGS_PREFERENCES.waitingGame,
    defaultMode: oneOf(record.defaultMode, MODES) ?? DEFAULT_SETTINGS_PREFERENCES.defaultMode,
    defaultModel: normalizeModel(record.defaultModel),
    defaultImageSize: oneOf(record.defaultImageSize, IMAGE_SIZES) ?? DEFAULT_SETTINGS_PREFERENCES.defaultImageSize,
    exportFormat: oneOf(record.exportFormat, EXPORT_FORMATS) ?? DEFAULT_SETTINGS_PREFERENCES.exportFormat,
  }
}

/**
 * Reads one account's preferences.
 *
 * Missing, unreadable (private mode) and malformed storage all resolve to the
 * defaults rather than throwing: a screen that cannot remember a choice still
 * has to render, and it renders the shipped state.
 */
export function readSettingsPreferences(
  userId: string,
  storage?: Pick<Storage, 'getItem'>,
): SettingsPreferences {
  if (!userId) return defaults()
  try {
    const raw = (storage ?? defaultStorage()).getItem(settingsPreferencesKey(userId))
    if (!raw) return defaults()
    return normalizeSettingsPreferences(JSON.parse(raw) as unknown)
  } catch {
    return defaults()
  }
}

/**
 * Writes one account's preferences under the one key that belongs to it.
 *
 * The value is normalized first, so a bad caller cannot persist an enum this
 * build would refuse to read back. Storage failures are swallowed for the same
 * reason as reads: quota and private mode must not break the settings screen.
 */
export function storeSettingsPreferences(
  userId: string,
  preferences: SettingsPreferences,
  storage?: Pick<Storage, 'setItem'>,
): void {
  if (!userId) return
  try {
    const value = normalizeSettingsPreferences(preferences)
    ;(storage ?? defaultStorage()).setItem(settingsPreferencesKey(userId), JSON.stringify(value))
  } catch { /* private mode or full quota: the in-memory choice still stands */ }
}
