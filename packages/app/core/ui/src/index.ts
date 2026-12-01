/**
 * UI component interfaces for molecule.dev.
 *
 * Provides standardized prop interfaces for common UI components
 * that can be implemented by different UI libraries (styled-components,
 * Tailwind, Ionic, etc.).
 *
 * @remarks
 * **Style through {@link getClassMap} — NEVER write raw CSS/Tailwind class names in a
 * component.** `const cm = getClassMap()` returns the resolver; use its helpers (`cm.flex`,
 * `cm.surface`, `cm.textSize(size)`, the component helpers like `cm.button`/`cm.card`, and
 * `cm.cn(...)` to compose) and pass the result to `className`. Class-name STRINGS live only in
 * the ClassMap bond (`@molecule/app-ui-tailwind`), so swapping the styling library touches
 * only the bond — a literal `"flex p-4"` in a component defeats that and is the #1 styling
 * mistake.
 *
 * A stylesheet the request supplies (a theme CSS, a CSS framework, a design export with its
 * own class names) is used by those class names written directly in `className` — ClassMap
 * governs molecule's own utilities, not a supplied stylesheet's contract; never wrap,
 * re-generate or rename its classes.
 *
 * - **Read a field's text with `onChange={(e) => setVal(e.target.value)}`.** Input, Textarea
 *   and Select expose a string value. Use `onValueChange={setVal}` to receive the value directly.
 *   To annotate a shared handler, import `KitFieldChangeEvent` from `@molecule/app-ui`.
 * - **`Button` defaults to `type="button"`.** A form's primary action needs
 *   `type="submit"`, or Enter does nothing and tests that select `button[type="submit"]`
 *   miss it (X1 RealWorld runs failed 15 browser tests on one Settings button).
 * - **Inline styles must not fight ClassMap.** An inline `style` has higher specificity and
 *   SILENTLY overrides the class controlling the same property (e.g. `style={{ background }}`
 *   kills `cm.surface`). Use inline only for what ClassMap can't express (a specific pixel
 *   width, an SVG attribute, a one-off accent color).
 * - **Check what a class resolves to before using it** — read the bond definition, don't guess
 *   a helper name or option value; an invalid `cm.*` value is a type error or a silent no-op.
 * - **Every interactive element needs a stable `data-mol-id`** — spread {@link molIdProps} (or
 *   set {@link MOL_ID_ATTR} via {@link molId}) so AI agents and tests can target it.
 * - **`tabsList`/`tabsTrigger`/`tabsContent` are resolver functions**, not static strings —
 *   call `cm.tabsList(opts)`/`cm.tabsTrigger(opts)`/`cm.tabsContent(opts)` with an optional
 *   {@link TabsClassOptions} (`variant`/`size`). Active-tab styling stays a `data-state`
 *   attribute selector the caller sets, not one of these options. `cm.switchBase(opts)` also
 *   accepts a `color` ({@link SwitchClassOptions}) alongside `size`.
 *
 * @example
 * ```tsx
 * import { getClassMap, molIdProps } from '@molecule/app-ui'
 * const cm = getClassMap()
 *
 * <button
 *   className={cm.cn(cm.surface, cm.textSize('sm'))} // resolved classes — never a raw "px-3 text-sm"
 *   {...molIdProps('save-button')} // data-mol-id for agents/tests
 * >…</button>
 * ```
 *
 * @module
 */

export * from './automation.js'
export * from './components.js'
export * from './elements.js'
export * from './field-change.js'
export * from './field-layout.js'
export type * from './overlay.js'
export * from './overlay-position.js'
export * from './provider.js'
export * from './spinner.js'
export * from './toast-countdown.js'
export * from './types.js'
export * from './utilities.js'
