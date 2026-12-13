/**
 * Keyboard-shortcuts provider for `@molecule/app-keyboard-shortcuts`, backed by
 * the `hotkeys-js` library. This bond attaches real global key listeners:
 * **a registered `Shortcut.handler` fires on the actual keypress.**
 *
 * @example
 * ```typescript
 * import { provider } from '@molecule/app-keyboard-shortcuts-hotkeys'
 * import { setProvider } from '@molecule/app-keyboard-shortcuts'
 *
 * setProvider(provider)   // once, at app startup (bonds.ts)
 *
 * const unregister = provider.register({
 *   keys: 'ctrl+s',
 *   handler: () => save(),   // fires on Ctrl+S; preventDefault is automatic
 *   description: 'Save document',
 * })
 * // ...later, when the owning screen unmounts:
 * unregister()
 * ```
 *
 * @remarks
 * - **Handlers fire for real.** `register()` binds via `hotkeys(combo, handler)`;
 *   pressing the combo invokes `Shortcut.handler` with the real `KeyboardEvent`.
 *   `event.preventDefault()` is called automatically unless
 *   `Shortcut.preventDefault === false` — so a combo that collides with a browser
 *   default (Ctrl+S, Ctrl+P) suppresses the browser action.
 * - **Input guard & dispatch filters.** hotkeys-js's default `filter` does not
 *   fire while an `input`/`textarea`/`select`/`contenteditable` is focused, and
 *   events with `event.defaultPrevented === true` are always skipped. Configure
 *   `createProvider({ filter, yieldEscapeToOverlays, ignoreActivationOnControls })`
 *   to supply a custom predicate, yield `Escape` to open dialogs/menus/listboxes,
 *   or avoid hijacking `Enter`/`Space` on interactive controls (`a`, `button`,
 *   `summary`, `[role="button"]`).
 * - **Layout-independent matching (`match`).** Single printable characters
 *   default to `match: 'key'` so shifted punctuation (`?`, `#`) and non-US
 *   layouts work consistently; pass `match: 'code'` on a `Shortcut` to match by
 *   physical `event.code` instead.
 * - **Scopes.** A `Shortcut.scope` binds under that hotkeys-js scope and fires
 *   only while that scope is active. Shortcuts with no `scope` bind under
 *   `HotkeysConfig.defaultScope` (default `'all'`, which fires regardless of the
 *   active scope). The active scope is set from `defaultScope` at provider
 *   creation; the core interface exposes no runtime scope switch, so drive
 *   scoping through `defaultScope` + per-shortcut `scope`.
 * - `enable()`/`disable()` gate whether bound handlers run (the bindings stay
 *   attached, just suppressed). `getAll()` reflects the resulting `enabled`
 *   state; `isPressed(key)` reflects hotkeys-js's live key-state tracking.
 * - **Wire it** with `setProvider()` from `@molecule/app-keyboard-shortcuts` or
 *   `bond('keyboard-shortcuts', provider)` from `@molecule/app-bond` — both route
 *   through the shared registry.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
