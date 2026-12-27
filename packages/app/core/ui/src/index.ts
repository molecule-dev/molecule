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
 * **The style primitives are members of the same map, and each returns one class.** They take
 * values, never class text:
 *
 * - Spacing: `cm.sp('px', 4)`, `cm.sp('mt', -2)`, `cm.gap(2)`, `cm.rowGap(1)`. A bare number is
 *   a step of the spacing scale.
 * - Layout: `cm.flexDirection('col')`, `cm.alignItems('center')`, `cm.gridColumns(3)`,
 *   `cm.displayBlock`, `cm.hiddenBelow('md')`.
 * - Size and position: `cm.w('full')`, `cm.w({ px: 320 })`, `cm.offset('top', 0)`,
 *   `cm.position('absolute')`. A length off the scale is an object with its unit.
 * - Type: `cm.textSize('lg')`, `cm.fontWeight('semibold')`, `cm.lineHeight('tight')`,
 *   `cm.textAlign('center')`.
 * - Colour, by the theme's roles: `cm.textColor('on-surface')`, `cm.bgColor('primary')`,
 *   `cm.borderColor('outline')`. A theme changes what a role resolves to, never its name.
 * - Surfaces, effects and motion: `cm.cornerRadius('lg')`, `cm.shadow()`, `cm.transition('colors')`.
 *
 * The full list is {@link UIClassMapPrimitives}, with what each member takes. Compose with
 * `cm.cn(...)`.
 *
 * **A style that applies in one situation goes through `cm.when(...)`**, which returns the same
 * members under a condition: `cm.when({ on: 'hover' }).textColor('primary')`,
 * `cm.when({ from: 'md' }).gridColumns(2)`, `cm.when({ dark: true }).bgColor('surface')`,
 * `cm.when({ on: 'disabled' }).opacity(50)`. A member that relies on something the web has and a
 * native platform may lack says so in its documentation, and what that platform does instead.
 *
 * - **Read a field's text with `onChange={(e) => setVal(e.target.value)}`.** Input, Textarea
 *   and Select expose a string value. Use `onValueChange={setVal}` to receive the value directly.
 *   To annotate a shared handler, import `KitFieldChangeEvent` from `@molecule/app-ui`.
 * - **Pass `label` directly to `Input`, `Select`, and `Textarea`.** All three controls normalize
 *   font size, line height, and left alignment (`align="left"` by default), and render `label` at
 *   the top-left inside the field by default so the entire field is clickable/focusable. Pass
 *   `labelPosition="outside"` when a block label above the field is desired.
 * - **`Button` defaults to `type="button"`.** A form's primary action needs
 *   `type="submit"`, or Enter does nothing and tests that select `button[type="submit"]`
 *   miss it (X1 RealWorld runs failed 15 browser tests on one Settings button).
 * - **Inline styles must not fight ClassMap.** An inline `style` has higher specificity and
 *   SILENTLY overrides the class controlling the same property (e.g. `style={{ background }}`
 *   kills `cm.surface`). Use inline only for what no member expresses: an SVG attribute, or a
 *   value measured at run time.
 * - **A value a member does not take is a type error.** Do not guess a member name or an
 *   option: the editor's error lists what the member takes. In a development build the call
 *   also throws and names the value and what it takes, instead of rendering an element with
 *   no style.
 * - **Every interactive element needs a stable `data-mol-id`** — spread {@link molIdProps} (or
 *   set {@link MOL_ID_ATTR} via {@link molId}) so AI agents and tests can target it.
 * - **`tabsList`/`tabsTrigger`/`tabsContent` are resolver functions**, not static strings —
 *   call `cm.tabsList(opts)`/`cm.tabsTrigger(opts)`/`cm.tabsContent(opts)` with an optional
 *   {@link TabsClassOptions} (`variant`/`size`). Active-tab styling stays a `data-state`
 *   attribute selector the caller sets, not one of these options. `cm.switchBase(opts)` and
 *   `cm.switchTrack(opts)` also accept a `color` ({@link SwitchClassOptions}) alongside `size`.
 *
 * @example
 * ```tsx
 * import { getClassMap, molIdProps } from '@molecule/app-ui'
 * const cm = getClassMap()
 *
 * <button
 *   className={cm.cn(cm.button({ color: 'primary' }), cm.hiddenBelow('md'))}
 *   {...molIdProps('save-button')} // data-mol-id for agents and tests
 * >…</button>
 *
 * <aside className={cm.cn(cm.surface, cm.sp('p', 4), cm.cornerRadius('lg'), cm.gap(2))}>
 *   <h2 className={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'))}>…</h2>
 *   <a className={cm.when({ on: 'hover' }).textColor('primary')}>…</a>
 * </aside>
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
export type * from './primitives.js'
export * from './provider.js'
export * from './spinner.js'
export * from './toast-countdown.js'
export * from './types.js'
export * from './utilities.js'
