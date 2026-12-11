/**
 * Keyboard shortcuts provider backed by the `hotkeys-js` library.
 *
 * Unlike a bare registry, this provider attaches real global key listeners via
 * `hotkeys-js`, so a registered `Shortcut.handler` fires on the actual keypress.
 *
 * @module
 */

import hotkeys from 'hotkeys-js'

import type {
  KeyboardShortcutsProvider,
  RegisteredShortcut,
  Shortcut,
} from '@molecule/app-keyboard-shortcuts'

import type { HotkeysConfig } from './types.js'

/** hotkeys-js scope whose shortcuts fire regardless of the active scope. */
const ALL_SCOPE = 'all'

/** Internal per-shortcut bookkeeping for a single registration entry. */
interface Registration {
  /** The original shortcut definition. */
  shortcut: Shortcut

  /** The hotkeys-js scope this binding was actually registered under. */
  scope: string

  /** Detaches whichever listener (`hotkeys-js` or `document` keydown) is active. */
  detach: () => void

  /** Re-attaches the listener (used when a stacked registration above it is removed). */
  attach: () => void

  /** Whether this individual shortcut is enabled. */
  enabled: boolean
}

/**
 * Returns `true` for single printable punctuation keys (such as `?`, `#`, `/`)
 * where `hotkeys-js` matches US physical keycodes rather than `event.key` and
 * therefore misses shifted symbols or non-US keyboard layouts.
 *
 * @param keys - Normalized key combo string.
 * @returns Whether this key should be matched directly by `event.key`.
 */
function isLiteralPunctuationKey(keys: string): boolean {
  return keys.length === 1 && !/^[a-zA-Z0-9\s]$/.test(keys)
}

/**
 * Mirrors `hotkeys-js`'s default input guard: suppress shortcuts while focus
 * is inside an editable form field (`INPUT`, `TEXTAREA`, `SELECT`, or
 * `contentEditable`).
 *
 * @param target - The DOM event target.
 * @returns `true` if the target is an editable field.
 */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const el = target as { tagName?: string; isContentEditable?: boolean }
  if (el.isContentEditable) return true
  const tag = el.tagName?.toUpperCase()
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT'
}

/**
 * Creates a `hotkeys-js`-backed keyboard shortcuts provider.
 *
 * Multiple registrations for the same key combo are kept in a LIFO stack so a
 * modal or nested panel can shadow `Escape` (or any other shortcut) without
 * double-firing and restore the previous handler when its own disposer runs.
 * Single punctuation keys (such as `?` or `#`) are matched by `event.key` so
 * they fire consistently across keyboard layouts.
 *
 * @param config - Optional provider configuration.
 * @returns A configured KeyboardShortcutsProvider whose handlers fire on keypress.
 */
export function createProvider(config?: HotkeysConfig): KeyboardShortcutsProvider {
  const registrations = new Map<string, Registration[]>()
  const defaultScope = config?.defaultScope ?? ALL_SCOPE
  let globalEnabled = config?.enabled ?? true

  // Make the configured default scope the active hotkeys-js scope so shortcuts
  // registered under it actually fire. hotkeys-js keeps a single global active
  // scope; shortcuts under the 'all' scope fire regardless of it.
  hotkeys.setScope(defaultScope)

  /**
   * Creates and activates a new registration at the top of the key's stack,
   * pausing any previous top registration without discarding it.
   *
   * @param shortcut - The shortcut to bind.
   * @returns The created registration record for owner-isolated disposal.
   */
  function bind(shortcut: Shortcut): Registration {
    const scope = shortcut.scope ?? defaultScope
    let active = false

    const reg: Registration = {
      shortcut,
      scope,
      enabled: true,
      attach: () => {},
      detach: () => {},
    }

    const invoke = (event: KeyboardEvent): void => {
      if (!globalEnabled || !reg.enabled) {
        return
      }
      if (shortcut.preventDefault !== false) {
        event.preventDefault()
      }
      shortcut.handler(event)
    }

    if (isLiteralPunctuationKey(shortcut.keys)) {
      const listener = (event: KeyboardEvent): void => {
        if (event.ctrlKey || event.altKey || event.metaKey) return
        if (event.key !== shortcut.keys) return
        if (isEditableTarget(event.target)) return
        if (scope !== ALL_SCOPE && hotkeys.getScope() !== scope) return
        invoke(event)
      }
      reg.attach = () => {
        if (active || typeof document === 'undefined') return
        document.addEventListener('keydown', listener)
        active = true
      }
      reg.detach = () => {
        if (!active || typeof document === 'undefined') return
        document.removeEventListener('keydown', listener)
        active = false
      }
    } else {
      const boundHandler = (event: KeyboardEvent): void => {
        invoke(event)
      }
      reg.attach = () => {
        if (active) return
        hotkeys(shortcut.keys, { scope }, boundHandler)
        active = true
      }
      reg.detach = () => {
        if (!active) return
        hotkeys.unbind(shortcut.keys, scope, boundHandler)
        active = false
      }
    }

    const stack = registrations.get(shortcut.keys) ?? []
    const previousTop = stack[stack.length - 1]
    if (previousTop) {
      previousTop.detach()
    }
    stack.push(reg)
    registrations.set(shortcut.keys, stack)
    reg.attach()
    return reg
  }

  /**
   * Removes one specific registration from its key's stack. If it was the
   * active top-of-stack binding, detaches it and re-attaches the next entry
   * below it so sibling/parent handlers are restored cleanly.
   *
   * @param reg - The exact registration to dispose.
   */
  function unbindRegistration(reg: Registration): void {
    const stack = registrations.get(reg.shortcut.keys)
    if (!stack) return
    const idx = stack.indexOf(reg)
    if (idx === -1) return

    const wasTop = idx === stack.length - 1
    if (wasTop) {
      reg.detach()
    }
    stack.splice(idx, 1)

    if (stack.length === 0) {
      registrations.delete(reg.shortcut.keys)
    } else if (wasTop) {
      stack[stack.length - 1].attach()
    }
  }

  /**
   * Unbinds all registrations for a given key combo.
   *
   * @param keys - The key combination string to unbind.
   */
  function unbindAllForKey(keys: string): void {
    const stack = registrations.get(keys)
    if (!stack) return
    const top = stack[stack.length - 1]
    if (top) {
      top.detach()
    }
    registrations.delete(keys)
  }

  return {
    name: 'hotkeys',

    register(shortcut: Shortcut): () => void {
      const reg = bind(shortcut)

      return () => {
        unbindRegistration(reg)
      }
    },

    registerMany(shortcutList: Shortcut[]): () => void {
      const bound = shortcutList.map((shortcut) => bind(shortcut))

      return () => {
        for (let i = bound.length - 1; i >= 0; i -= 1) {
          unbindRegistration(bound[i])
        }
      }
    },

    unregister(keys: string): void {
      unbindAllForKey(keys)
    },

    unregisterAll(): void {
      for (const keys of Array.from(registrations.keys())) {
        unbindAllForKey(keys)
      }
    },

    getAll(): RegisteredShortcut[] {
      const out: RegisteredShortcut[] = []
      for (const stack of registrations.values()) {
        const top = stack[stack.length - 1]
        if (!top) continue
        out.push({
          keys: top.shortcut.keys,
          description: top.shortcut.description,
          scope: top.shortcut.scope,
          enabled: top.enabled && globalEnabled,
        })
      }
      return out
    },

    isPressed(key: string): boolean {
      return hotkeys.isPressed(key)
    },

    enable(): void {
      globalEnabled = true
    },

    disable(): void {
      globalEnabled = false
    },
  }
}

/** Default hotkeys-js keyboard shortcuts provider instance. */
export const provider: KeyboardShortcutsProvider = createProvider()
