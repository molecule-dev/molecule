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

/** Selector for open overlays that should receive `Escape` before global shortcuts. */
const OVERLAY_SELECTOR = '[role="dialog"], [role="menu"], [role="listbox"]'

/** Selector for interactive controls whose native Enter/Space activation must not be hijacked. */
const ACTIVATION_CONTROL_SELECTOR = 'a, button, summary, [role="button"]'

/** Unshifted US physical `KeyboardEvent.code` mappings for single punctuation keys. */
const PUNCTUATION_CODE_MAP: Record<string, { code: string; shift: boolean }> = {
  '`': { code: 'Backquote', shift: false },
  '~': { code: 'Backquote', shift: true },
  '!': { code: 'Digit1', shift: true },
  '@': { code: 'Digit2', shift: true },
  '#': { code: 'Digit3', shift: true },
  $: { code: 'Digit4', shift: true },
  '%': { code: 'Digit5', shift: true },
  '^': { code: 'Digit6', shift: true },
  '&': { code: 'Digit7', shift: true },
  '*': { code: 'Digit8', shift: true },
  '(': { code: 'Digit9', shift: true },
  ')': { code: 'Digit0', shift: true },
  '-': { code: 'Minus', shift: false },
  _: { code: 'Minus', shift: true },
  '=': { code: 'Equal', shift: false },
  '+': { code: 'Equal', shift: true },
  '[': { code: 'BracketLeft', shift: false },
  '{': { code: 'BracketLeft', shift: true },
  ']': { code: 'BracketRight', shift: false },
  '}': { code: 'BracketRight', shift: true },
  '\\': { code: 'Backslash', shift: false },
  '|': { code: 'Backslash', shift: true },
  ';': { code: 'Semicolon', shift: false },
  ':': { code: 'Semicolon', shift: true },
  "'": { code: 'Quote', shift: false },
  '"': { code: 'Quote', shift: true },
  ',': { code: 'Comma', shift: false },
  '<': { code: 'Comma', shift: true },
  '.': { code: 'Period', shift: false },
  '>': { code: 'Period', shift: true },
  '/': { code: 'Slash', shift: false },
  '?': { code: 'Slash', shift: true },
}

/** Named key aliases mapped to their physical `KeyboardEvent.code`. */
const NAMED_CODE_MAP: Record<string, string> = {
  space: 'Space',
  enter: 'Enter',
  return: 'Enter',
  esc: 'Escape',
  escape: 'Escape',
  tab: 'Tab',
  backspace: 'Backspace',
  del: 'Delete',
  delete: 'Delete',
  ins: 'Insert',
  insert: 'Insert',
  home: 'Home',
  end: 'End',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  up: 'ArrowUp',
  arrowup: 'ArrowUp',
  down: 'ArrowDown',
  arrowdown: 'ArrowDown',
  left: 'ArrowLeft',
  arrowleft: 'ArrowLeft',
  right: 'ArrowRight',
  arrowright: 'ArrowRight',
}

/** Named key aliases mapped to normalized lowercase `event.key` values. */
const KEY_ALIAS_MAP: Record<string, string[]> = {
  esc: ['escape'],
  escape: ['escape'],
  return: ['enter'],
  enter: ['enter'],
  space: [' ', 'spacebar'],
  del: ['delete'],
  delete: ['delete'],
  ins: ['insert'],
  insert: ['insert'],
  up: ['arrowup'],
  arrowup: ['arrowup'],
  down: ['arrowdown'],
  arrowdown: ['arrowdown'],
  left: ['arrowleft'],
  arrowleft: ['arrowleft'],
  right: ['arrowright'],
  arrowright: ['arrowright'],
}

/** Pattern matching canonical DOM `KeyboardEvent.code` strings passed directly. */
const RAW_DOM_CODE_PATTERN =
  /^(?:Key[A-Z]|Digit[0-9]|Numpad[A-Za-z0-9]+|F(?:1[0-9]|[1-9])|Arrow(?:Up|Down|Left|Right)|Backquote|Minus|Equal|BracketLeft|BracketRight|Backslash|Semicolon|Quote|Comma|Period|Slash|Space|Enter|Escape|Tab|Backspace|Delete|Insert|Home|End|PageUp|PageDown)$/

/** Parsed physical-code shortcut combo. */
interface ParsedCodeCombo {
  code: string
  ctrl: boolean
  alt: boolean
  meta: boolean
  shift: boolean
}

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
 * Returns `true` for single printable characters (such as `?`, `#`, `/`, `a`, `1`, `' '`)
 * so they default to layout-independent `event.key` matching unless `match: 'code'` is set.
 *
 * @param keys - Shortcut key string.
 * @returns Whether this key is a single printable character.
 */
function isSinglePrintableKey(keys: string): boolean {
  if (keys.length !== 1) return false
  const codePoint = keys.charCodeAt(0)
  return codePoint >= 0x20 && codePoint !== 0x7f
}

/**
 * Returns `true` when `keys` is a plain `'space'` alias without modifiers.
 *
 * @param keys - Shortcut key string.
 * @returns Whether `keys` names the space bar alone.
 */
function isPlainSpaceAlias(keys: string): boolean {
  return keys.trim().toLowerCase() === 'space'
}

/**
 * Resolves a key token into its expected physical `KeyboardEvent.code` and
 * whether US layout implies `shiftKey`.
 *
 * @param token - The non-modifier key token.
 * @returns The resolved physical code and implied shift state, or `null` if unknown.
 */
function resolvePhysicalCode(token: string): { code: string; impliedShift: boolean } | null {
  if (token === ' ') {
    return { code: 'Space', impliedShift: false }
  }
  if (RAW_DOM_CODE_PATTERN.test(token)) {
    return { code: token, impliedShift: false }
  }
  if (/^[a-zA-Z]$/.test(token)) {
    return { code: `Key${token.toUpperCase()}`, impliedShift: false }
  }
  if (/^[0-9]$/.test(token)) {
    return { code: `Digit${token}`, impliedShift: false }
  }
  if (token in PUNCTUATION_CODE_MAP) {
    const mapped = PUNCTUATION_CODE_MAP[token]
    return { code: mapped.code, impliedShift: mapped.shift }
  }
  const lower = token.toLowerCase()
  if (lower in NAMED_CODE_MAP) {
    return { code: NAMED_CODE_MAP[lower], impliedShift: false }
  }
  if (/^f(?:1[0-9]|[1-9])$/.test(lower)) {
    return { code: lower.toUpperCase(), impliedShift: false }
  }
  return null
}

/**
 * Splits a comma-separated shortcut string into individual combo strings while
 * preserving literal `,` and `' '` keys.
 *
 * @param keys - Shortcut string (e.g. `'ctrl+s, cmd+s'`, `','`, `' '`).
 * @returns Individual combo definitions.
 */
function splitKeyCombos(keys: string): string[] {
  if (keys === ',' || keys === ' ') return [keys]
  return keys
    .split(',')
    .map((part) => (part === ' ' ? ' ' : part.trim()))
    .filter((part) => part.length > 0)
}

/**
 * Parses a shortcut string into one or more physical-code combos for `match: 'code'`.
 *
 * @param keys - Shortcut key string.
 * @returns Parsed physical-code combos.
 */
function parseCodeCombos(keys: string): ParsedCodeCombo[] {
  const result: ParsedCodeCombo[] = []
  for (const combo of splitKeyCombos(keys)) {
    if (combo === '+' || combo === ' ') {
      const resolved = resolvePhysicalCode(combo)
      if (resolved) {
        result.push({
          code: resolved.code,
          ctrl: false,
          alt: false,
          meta: false,
          shift: resolved.impliedShift,
        })
      }
      continue
    }

    const rawParts = combo.endsWith('++')
      ? [...combo.slice(0, -2).split('+'), '+']
      : combo.split('+')
    const parts = rawParts.map((p) => (p === ' ' ? ' ' : p.trim())).filter((p) => p.length > 0)
    if (parts.length === 0) continue

    let ctrl = false
    let alt = false
    let meta = false
    let shift = false
    const keyToken = parts[parts.length - 1]
    for (let i = 0; i < parts.length - 1; i += 1) {
      const mod = parts[i].toLowerCase()
      if (mod === 'ctrl' || mod === 'control' || mod === '⌃') ctrl = true
      else if (mod === 'alt' || mod === 'option' || mod === '⌥') alt = true
      else if (mod === 'meta' || mod === 'cmd' || mod === 'command' || mod === '⌘') meta = true
      else if (mod === 'shift' || mod === '⇧') shift = true
    }

    const resolved = resolvePhysicalCode(keyToken)
    if (!resolved) continue
    result.push({
      code: resolved.code,
      ctrl,
      alt,
      meta,
      shift: shift || resolved.impliedShift,
    })
  }
  return result
}

/**
 * Verifies that `event.key` matches at least one combo's final key token when
 * `match: 'key'` is explicitly requested on a multi-key/special combo handled
 * by `hotkeys-js` (preventing `hotkeys-js`'s `event.code` fallback from firing).
 *
 * @param keys - Shortcut key string.
 * @param event - The keyboard event.
 * @returns `true` if `event.key` matches one of the shortcut's key tokens.
 */
function matchesExplicitKeyCombo(keys: string, event: KeyboardEvent): boolean {
  const eventKeyLower = event.key.toLowerCase()
  for (const combo of splitKeyCombos(keys)) {
    const parts = combo.endsWith('++') ? [...combo.slice(0, -2).split('+'), '+'] : combo.split('+')
    const last = parts[parts.length - 1]
    if (!last) continue
    if (last === '*') return true
    const lower = last.trim().toLowerCase()
    const aliases = KEY_ALIAS_MAP[lower]
    if (aliases) {
      if (aliases.includes(eventKeyLower)) return true
    } else if (eventKeyLower === lower || event.key === last.trim()) {
      return true
    }
  }
  return false
}

/**
 * Checks whether a shortcut targets plain `Escape`.
 *
 * @param keys - Registered shortcut key string.
 * @param event - Incoming keyboard event.
 * @returns `true` if this shortcut is an `Escape` binding.
 */
function isEscapeShortcut(keys: string, event: KeyboardEvent): boolean {
  const normalized = keys.trim().toLowerCase()
  if (normalized === 'escape' || normalized === 'esc') {
    return true
  }
  if (normalized.includes(',')) {
    const parts = normalized.split(',').map((part) => part.trim())
    if (
      parts.some((part) => part === 'escape' || part === 'esc') &&
      event.key === 'Escape' &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      return true
    }
  }
  return false
}

/**
 * Checks whether a DOM overlay element is explicitly hidden or closed.
 *
 * @param element - Candidate overlay element.
 * @returns `true` if the overlay is hidden/closed and should be ignored.
 */
function isHiddenOverlay(element: Element): boolean {
  if (element.hasAttribute('hidden') || element.getAttribute('aria-hidden') === 'true') {
    return true
  }
  if (typeof element.closest === 'function' && element.closest('[hidden], [aria-hidden="true"]')) {
    return true
  }
  if (element.tagName.toUpperCase() === 'DIALOG' && !(element as HTMLDialogElement).open) {
    return true
  }
  const style = (element as Partial<HTMLElement>).style
  if (style && (style.display === 'none' || style.visibility === 'hidden')) {
    return true
  }
  return false
}

/**
 * Checks whether an open dialog, menu, or listbox overlay exists in the document.
 *
 * @returns `true` when at least one visible overlay element is present.
 */
function hasOpenOverlay(): boolean {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') {
    return false
  }
  const overlays = document.querySelectorAll(OVERLAY_SELECTOR)
  for (const overlay of Array.from(overlays)) {
    if (!isHiddenOverlay(overlay)) {
      return true
    }
  }
  return false
}

/**
 * Checks whether a shortcut targets plain `Enter` or `Space` (`' '` / `'space'`).
 *
 * @param keys - Registered shortcut key string.
 * @param event - Incoming keyboard event.
 * @returns `true` if this shortcut is an activation key binding.
 */
function isActivationShortcut(keys: string, event: KeyboardEvent): boolean {
  if (keys === ' ') return true
  const normalized = keys.trim().toLowerCase()
  if (normalized === 'enter' || normalized === 'return' || normalized === 'space') {
    return true
  }
  if (keys.includes(',')) {
    const parts = keys.split(',')
    const hasEnter = parts.some((part) => {
      const trimmed = part.trim().toLowerCase()
      return trimmed === 'enter' || trimmed === 'return'
    })
    const hasSpace = parts.some((part) => part === ' ' || part.trim().toLowerCase() === 'space')
    if (hasEnter && event.key === 'Enter' && !event.ctrlKey && !event.altKey && !event.metaKey) {
      return true
    }
    if (
      hasSpace &&
      (event.key === ' ' || event.key === 'Spacebar') &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.metaKey
    ) {
      return true
    }
  }
  return false
}

/**
 * Checks whether `target` is (or is nested inside) a native activation control
 * (`a, button, summary, [role="button"]`).
 *
 * @param target - The DOM event target.
 * @returns `true` when `target` lies inside an activation control.
 */
function isInsideActivationControl(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false
  const node = target as {
    closest?: (selector: string) => Element | null
    parentElement?: Element | null
  }
  if (typeof node.closest === 'function') {
    return node.closest(ACTIVATION_CONTROL_SELECTOR) !== null
  }
  if (node.parentElement && typeof node.parentElement.closest === 'function') {
    return node.parentElement.closest(ACTIVATION_CONTROL_SELECTOR) !== null
  }
  return false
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
 * Single printable characters (such as `?`, `#`, `/`, `a`, `' '`) default to
 * `match: 'key'` so they fire consistently across keyboard layouts; passing
 * `match: 'code'` forces physical `event.code` matching. Events whose default
 * action was already prevented (`event.defaultPrevented === true`) are always
 * skipped.
 *
 * @param config - Optional provider configuration.
 * @returns A configured KeyboardShortcutsProvider whose handlers fire on keypress.
 */
export function createProvider(config?: HotkeysConfig): KeyboardShortcutsProvider {
  const registrations = new Map<string, Registration[]>()
  const defaultScope = config?.defaultScope ?? ALL_SCOPE
  const customFilter = config?.filter
  const yieldEscapeToOverlays = config?.yieldEscapeToOverlays ?? false
  const ignoreActivationOnControls = config?.ignoreActivationOnControls ?? false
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
      if (event.defaultPrevented) {
        return
      }
      if (yieldEscapeToOverlays && isEscapeShortcut(shortcut.keys, event) && hasOpenOverlay()) {
        return
      }
      if (
        ignoreActivationOnControls &&
        isActivationShortcut(shortcut.keys, event) &&
        isInsideActivationControl(event.target)
      ) {
        return
      }
      if (customFilter && !customFilter(event, shortcut)) {
        return
      }
      if (shortcut.preventDefault !== false) {
        event.preventDefault()
      }
      shortcut.handler(event)
    }

    if (shortcut.match === 'code') {
      const codeCombos = parseCodeCombos(shortcut.keys)
      const listener = (event: KeyboardEvent): void => {
        if (isEditableTarget(event.target)) return
        if (scope !== ALL_SCOPE && hotkeys.getScope() !== scope) return
        const matched = codeCombos.some(
          (combo) =>
            event.code === combo.code &&
            event.ctrlKey === combo.ctrl &&
            event.altKey === combo.alt &&
            event.metaKey === combo.meta &&
            event.shiftKey === combo.shift,
        )
        if (!matched) return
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
    } else if (isSinglePrintableKey(shortcut.keys)) {
      const listener = (event: KeyboardEvent): void => {
        if (event.ctrlKey || event.altKey || event.metaKey) return
        if (shortcut.keys === ' ' && event.shiftKey) return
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
    } else if (isPlainSpaceAlias(shortcut.keys)) {
      const listener = (event: KeyboardEvent): void => {
        if (event.ctrlKey || event.altKey || event.metaKey || event.shiftKey) return
        if (event.key !== ' ' && event.key !== 'Spacebar') return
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
        if (shortcut.match === 'key' && !matchesExplicitKeyCombo(shortcut.keys, event)) {
          return
        }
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
