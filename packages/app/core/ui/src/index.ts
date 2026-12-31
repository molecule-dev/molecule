/**
 * UI component interfaces for molecule.dev.
 *
 * Provides standardized prop interfaces for common UI components
 * that can be implemented by different UI libraries (styled-components,
 * Tailwind, Ionic, etc.).
 *
 * ### ClassMap Primitives Cheat Sheet (`const cm = getClassMap()`)
 *
 * Compose with `cm.cn(...)`. Every member below is verified against `UIClassMap` / `UIClassMapPrimitives`:
 *
 * - **Spacing:** `cm.sp(prop, scale)` where `prop` is `'p' | 'px' | 'py' | 'pt' | 'pb' | 'pl' | 'pr' | 'm' | 'mx' | 'my' | 'mt' | 'mb' | 'ml' | 'mr' | 'ms' | 'me'` (`p`/`m`/`mx`/`my`/`mt`/`mb` are `SpacingProperty` keys passed to `cm.sp(...)`, not standalone methods; margins also take negative steps and `'auto'`; `cm.sp({ p: 3, pr: 2 })` returns an inline style object). Helpers: `cm.mxAuto`, `cm.stack(scale)`, `cm.gap(scale)`, `cm.rowGap(scale)`, `cm.columnGap(scale)`, `cm.spaceBetween(scale, axis?)`.
 * - **Layout & Conditions:** `cm.flex({ direction?, align?, justify?, wrap?, gap? })` (`wrap`: `'wrap' | 'nowrap' | 'wrap-reverse'`, never boolean), `cm.grid({ cols?, gap?, responsive? })` (`responsive` defaults `true`; pass `false` for fixed columns), `cm.display(box)`, `cm.displayBlock`, `cm.displayInlineBlock`, `cm.displayContents`, `cm.flexDirection('row' | 'col' | 'row-reverse' | 'col-reverse')`, `cm.flexWrap(...)`, `cm.alignItems(...)`, `cm.justifyContent(...)`, `cm.alignSelf(...)`, `cm.flex1` (static string token for `flex: 1 1 0%`), `cm.flexFactor(value: number | 'auto' | 'initial' | 'none')` (single arg only, never two args like `cm.flexFactor('1', '1')`), `cm.flexGrow(value?: number)`, `cm.flexShrink(value: number)`, `cm.shrink0`, `cm.gridColumns(1..12)`, `cm.gridTemplate(tracks, axis?)`, `cm.columnSpan(...)`, `cm.hiddenBelow('sm' | 'md' | 'lg' | 'xl')`, `cm.hiddenFrom(...)`. Conditional wrapper: `cm.when({ from?: 'sm' | 'md' | 'lg' | 'xl' | { px }, below?, on?: 'hover' | 'focus' | 'focus-visible' | 'focus-within' | 'active' | 'disabled' | 'enabled' | 'open', group?, peer?, dark?, first?, last?, part? })` (for example `cm.when({ from: 'md' }).gridColumns(2)`).
 * - **Sizing & Position:** `cm.maxW(val)`, `cm.w(val)`, `cm.h(val)`, `cm.minW(val)`, `cm.minH(val)`, `cm.maxH(val)` (spacing step, `'full'`, `'auto'`, `'screen'`, `'fit'`, fraction `'1/2'`, `MaxWidthScale` `'sm'..'7xl' | 'prose' | 'none'`, or `{ px } | { rem } | { em } | { percent } | { vh } | { vw }`), `cm.aspectRatio(...)`, `cm.position('static' | 'relative' | 'absolute' | 'fixed' | 'sticky')`, `cm.offset(side, signedLength | 'auto')`, `cm.inset(signedLength | 'auto', axis?)`, `cm.inset0`, `cm.zIndex(n)`.
 * - **Typography:** `cm.textSize(size)` takes `TextScale` (`'xs' | 'sm' | 'base' | 'lg' | 'xl' | '2xl'..'9xl'`) or `Measure` (`{ px } | { rem } | { em }`) (the method is `textSize`, not `textScale`), `cm.fontWeight('thin'..'black' | 1..1000)`, `cm.fontFamily('sans' | 'serif' | 'mono' | ...)`, `cm.lineHeight(...)`, `cm.letterSpacing(...)`, `cm.textAlign(...)`, `cm.textTransform(...)`, `cm.textDecoration(...)`, `cm.whiteSpace(...)`, `cm.wordBreak('normal' | 'words' | 'all' | 'keep' | 'anywhere')`, `cm.textTruncate`, `cm.lineClamp(1..12)`, `cm.tabularNumbers`, `cm.textWrap(...)`. Text color tokens: `cm.textColor(color, alpha?)`, `cm.textMuted`, `cm.textSubtle`, `cm.textPrimary`, `cm.textOnPrimaryContainer`, `cm.textSuccess`, `cm.textWarning`, `cm.textError`, `cm.textTone(tone)`, `cm.textOnTone`.
 * - **Surfaces, Backgrounds & Borders:** `cm.page`, `cm.surface`, `cm.surfaceSecondary`, `cm.bgColor(color, alpha?)` (the method is `bgColor`, not `bg`), `cm.bgPrimary`, `cm.bgPrimaryContainer` (pair with `cm.textOnPrimaryContainer`), `cm.bgPrimarySubtle`, `cm.bgErrorSubtle`, `cm.bgTone(tone, { subtle? })`, `cm.bgScrim`, `cm.borderAll`, `cm.borderT`, `cm.borderB`, `cm.borderL`, `cm.borderR`, `cm.borderWidth(width?, side?)`, `cm.borderColor(color, side?, alpha?)`, `cm.borderStyle(...)`, `cm.borderTone(tone)`, `cm.cornerRadius(radius, corners?)`, `cm.roundedFull`, `cm.shadow(size?)`, `cm.opacity(0..100)` (whole percent, never `0.5`), `cm.overflow(val, axis?)`, `cm.transition(kind?)`, `cm.cursorPointer`.
 *
 * @remarks
 * **Style through {@link getClassMap}: NEVER write raw CSS/Tailwind class names in a
 * component.** `const cm = getClassMap()` returns the resolver; use its helpers (`cm.flex`,
 * `cm.surface`, `cm.textSize(size)`, the component helpers like `cm.button`/`cm.card`, and
 * `cm.cn(...)` to compose) and pass the result to `className`. Class-name STRINGS live only in
 * the ClassMap bond (`@molecule/app-ui-tailwind`), so swapping the styling library touches
 * only the bond. A literal `"flex p-4"` in a component defeats that and is the #1 styling
 * mistake.
 *
 * A stylesheet the request supplies (a theme CSS, a CSS framework, a design export with its
 * own class names) is used by those class names written directly in `className`: ClassMap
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
 * - **Compact component prop contracts (framework-agnostic core; React narrows `Children` slots to `ReactNode` in `@molecule/app-ui-react`):**
 *   - `InputProps`: extends `InputElementProps` + `onValueChange?: (value: string) => void`; `onChange?: EventHandler<KitFieldChangeEvent>` (`event.target.value: string`); `type?: InputType`, `size?: Size`, `align?: FieldAlign` (default `'left'`), `label?: string`, `labelPosition?: 'inside' | 'outside'` (default `'inside'`), `error?`, `hint?`, `leftElement?`, `rightElement?`, `clearable?`, `onClear?`, `clearLabel?`.
 *   - `FormProps`: extends `FormElementProps` (`action`, `method`, `noValidate`, `onSubmit`, `onReset`); `children?`, `submitting?: boolean`, `onFormSubmit?: (data: Record<string, unknown>, meta?: FormSubmitMeta) => void | Promise<void>` where `data` includes the clicked named submitter and `meta?.submitter` exposes `{ name?, value? }`.
 *   - `BadgeProps`: extends `HTMLElementProps`; `children?`, `color?: ColorVariant`, `variant?: 'solid' | 'outline' | 'subtle'`, `size?: Size`, `rounded?: boolean`.
 *   - `PageHeaderProps`: extends `BaseProps`; `title?: string`, `description?: string`, `actions?`, `breadcrumbs?: Array<{ label: string; href?: string }>`, `children?`.
 * - **Read a field's text with `onChange={(e) => setVal(e.target.value)}`.** Input, Textarea
 *   and Select expose a string value. Use `onValueChange={setVal}` to receive the value directly.
 *   To annotate a shared handler, import `KitFieldChangeEvent` from `@molecule/app-ui`.
 * - **Pass `label` directly to `Input`, `Select`, and `Textarea`.** All three controls normalize
 *   font size, line height, and left alignment (`align="left"` by default), and render `label` at
 *   the top-left inside the field by default so the entire field is clickable/focusable. Pass
 *   `labelPosition="outside"` when a block label above the field is desired.
 * - **`Button` defaults to `type="button"`.** A form's primary action needs
 *   `type="submit"`, or pressing Enter will not submit the form and selectors
 *   targeting `button[type="submit"]` will miss it.
 * - **Multi-button `Form` submission includes the clicked submitter.** `Form` and `FormArea`
 *   build `FormData(form, submitter)` so a clicked `<Button type="submit" name="intent" value="draft">`
 *   appears in `data` (`data.intent === 'draft'`). Both `onFormSubmit(data, meta)` and
 *   `FormArea.onSubmit(event, entries, meta)` also receive `meta?.submitter` (`{ name, value }`)
 *   when a submit button initiated the submission.
 * - **`FormField` wires accessibility attributes onto its child control.** Wrapping a single
 *   control (including custom controls like `TagInput`) in `<FormField label={...} error={...}>`
 *   automatically forwards `id`, `aria-describedby` (pointing at the error or hint message),
 *   and `aria-invalid` onto the child.
 * - **`Pagination` recovers from out-of-range empty pages.** When `page` is greater than
 *   `Math.max(1, totalPages)` (for example, `page = 2` with `totalPages = 0`, or `page = 3`
 *   with `totalPages = 1`), Previous and First remain enabled so the user can step back to a
 *   valid page (`Math.min(page - 1, Math.max(1, totalPages))` or `1`), while Next and Last
 *   are disabled.
 * - **`Container` `maxWidth` values:** named sizes `'sm'`, `'md'`, `'lg'`, `'xl'`, `'2xl'`,
 *   and `'full'` map to `cm.container({ size })` (`Container` defaults to `'lg'`;
 *   `AppShellLayout` defaults to `'xl'`). Any other CSS length string (such as `'960px'` or
 *   `'64rem'`) applies as inline `maxWidth`.
 * - **Inline styles must not fight ClassMap.** An inline `style` has higher specificity and
 *   SILENTLY overrides the class controlling the same property (e.g. `style={{ background }}`
 *   kills `cm.surface`). Use inline only for what no member expresses: an SVG attribute, or a
 *   value measured at run time.
 * - **A value a member does not take is a type error.** Do not guess a member name or an
 *   option: the editor's error lists what the member takes. In a development build the call
 *   also throws and names the value and what it takes, instead of rendering an element with
 *   no style.
 * - **Every interactive element needs a stable `data-mol-id`**: spread {@link molIdProps} (or
 *   set {@link MOL_ID_ATTR} via {@link molId}) so AI agents and tests can target it.
 * - **`tabsList`/`tabsTrigger`/`tabsContent` are resolver functions**, not static strings:
 *   call `cm.tabsList(opts)`/`cm.tabsTrigger(opts)`/`cm.tabsContent(opts)` with an optional
 *   {@link TabsClassOptions} (`variant`/`size`). Active-tab styling stays a `data-state`
 *   attribute selector the caller sets, not one of these options. `cm.switchBase(opts)` and
 *   `cm.switchTrack(opts)` also accept a `color` ({@link SwitchClassOptions}) alongside `size`.
 *
 * @example
 * ```tsx
 * import { getClassMap, molIdProps } from '@molecule/app-ui'
 *
 * export function SavePanel() {
 *   const cm = getClassMap()
 *   return (
 *     <aside
 *       className={cm.cn(
 *         cm.surface,
 *         cm.flex({ direction: 'row', align: 'center', wrap: 'wrap', gap: 'sm' }),
 *         cm.sp('p', 4),
 *         cm.cornerRadius('lg'),
 *       )}
 *     >
 *       <h2 className={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'))}>Settings</h2>
 *       <button
 *         type="button"
 *         className={cm.cn(cm.button({ color: 'primary' }), cm.hiddenBelow('md'))}
 *         {...molIdProps('save-button')}
 *       >
 *         Save
 *       </button>
 *     </aside>
 *   )
 * }
 * ```
 *
 * @module
 */

export * from './automation.js'
export * from './components.js'
export * from './elements.js'
export * from './field-change.js'
export * from './field-layout.js'
export * from './form-submission.js'
export type * from './overlay.js'
export * from './overlay-position.js'
export type * from './primitives.js'
export * from './provider.js'
export * from './spinner.js'
export * from './toast-countdown.js'
export * from './types.js'
export * from './utilities.js'
