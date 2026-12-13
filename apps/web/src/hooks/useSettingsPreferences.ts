import { useCallback, useEffect, useRef, useState } from 'react'
import {
  DEFAULT_SETTINGS_PREFERENCES,
  normalizeSettingsPreferences,
  readSettingsPreferences,
  storeSettingsPreferences,
} from '../lib/settings-preferences'
import type { SettingsPreferences } from '../lib/settings-preferences'

/**
 * State that belongs to the account currently on screen.
 *
 * Keeping the owner beside the values (rather than only in a ref or only in
 * React state) is what stops an account switch from briefly showing — or
 * saving — the previous account's choices.
 */
type ScopedPreferences = {
  userId: string | null
  preferences: SettingsPreferences
}

const load = (userId: string | null): SettingsPreferences =>
  userId ? readSettingsPreferences(userId) : { ...DEFAULT_SETTINGS_PREFERENCES }

/**
 * The signed-in account's settings preferences, and the one action that
 * changes them.
 *
 * `userId === null` is a guest: they see the defaults and their edits are
 * ignored, because there is no account key to store them under and a
 * browser-wide guest preference would leak into the next person's session.
 *
 * Theme is intentionally not part of this hook. `useTheme` owns the
 * browser-wide appearance key; account preferences must not repaint it.
 *
 * Rapid edits in one tab are merged through `scopedRef` synchronously, before
 * React renders. A functional `setState` updater would be the other way to
 * read the latest value, but writing storage from inside an updater is unsafe
 * (React may call it twice), so the current value is kept in a ref instead:
 * edit two starts from edit one's result, and the last full object is both
 * rendered and stored.
 */
export function useSettingsPreferences(userId: string | null): {
  preferences: SettingsPreferences
  updatePreferences: (patch: Partial<SettingsPreferences>) => void
} {
  const [scoped, setScoped] = useState<ScopedPreferences>(() => ({
    userId,
    preferences: load(userId),
  }))
  const scopedRef = useRef(scoped)

  // Follow an account change. The effect owns the React update; the ref is
  // updated in the same step so an edit that lands before the next render
  // already targets the new account.
  useEffect(() => {
    if (scopedRef.current.userId === userId) return
    const next: ScopedPreferences = { userId, preferences: load(userId) }
    scopedRef.current = next
    setScoped(next)
  }, [userId])

  // During the one render between an account prop change and its effect, read
  // the new account directly instead of returning the old account's values.
  const preferences = scoped.userId === userId ? scoped.preferences : load(userId)

  const updatePreferences = useCallback((patch: Partial<SettingsPreferences>) => {
    if (!userId) return

    const base = scopedRef.current.userId === userId
      ? scopedRef.current.preferences
      : load(userId)
    const next = normalizeSettingsPreferences({ ...base, ...patch })
    const scopedNext: ScopedPreferences = { userId, preferences: next }

    // Publish synchronously for the next rapid edit, then to React, then to
    // storage. The write is outside every updater and always uses this
    // account's key.
    scopedRef.current = scopedNext
    setScoped(scopedNext)
    storeSettingsPreferences(userId, next)
  }, [userId])

  return { preferences, updatePreferences }
}