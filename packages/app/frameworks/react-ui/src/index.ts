/**
 * React UI components for molecule.dev.
 *
 * Provides React implementations of the `@molecule/app-ui` component
 * interfaces using the UIClassMap abstraction from `@molecule/app-ui`.
 *
 * ### Compact React Prop Contracts
 *
 * React overrides framework-neutral `Children` slots from `@molecule/app-ui` to `ReactNode`
 * while preserving the shared field-event and submission contracts:
 * - **`Form` / `ReactFormProps`:** `children?: ReactNode`, `submitting?: boolean`, `submitError?: unknown`, `onFormSubmit?: (data: Record<string, unknown>, meta?: FormSubmitMeta) => void | Promise<void>` (`data` includes the clicked named submitter via `FormData(form, submitter)`, and `meta?.submitter` carries `{ name?, value? }`), plus native `onSubmit`/`onReset`/`action`/`method`/`noValidate`. Awaits async handlers (including `useForm().handleSubmit`), disables its fieldset while pending, and renders rejected submissions (`body`, `response.data`, `data.errors`, or `Error`) as an accessible `role="alert"` list while keeping entered values in place for retry (pass `submitError={formState.submitError}` if catching manually; key by record when switching records). Use `<Form noValidate ...>` for JS-validated or multi-submit forms (Save Draft / Publish); omit `noValidate` and custom submit handlers on native `action`/`method` forms.
 * - **`LoadErrorBanner` / `LoadErrorBannerProps`:** `message: ReactNode`, `detail?: ReactNode`, `onRetry?: () => void | Promise<unknown>` (pass `query.refetch` directly, or pair with `<QueryContent query={query} error={(err, retry) => <LoadErrorBanner message={...} detail={err.message} onRetry={retry} />} />`; manages pending/disabled state automatically and prevents double-fire), `retryLabel?: ReactNode`, `retryMolId?: string` (default `'load-error-retry'`), `children?: ReactNode`, plus root `HTMLElementProps` (including `data-mol-id`).
 * - **`Pagination` / `PaginationProps`:** `page: number`, `totalPages: number`, `onChange: (page: number) => void`, `siblings?`, `boundaries?`, `showFirstLast?`, `showPrevNext?` (default `true`), `labels?` (`{ nav?, first?, previous?, next?, last?, goToPage?(page) }`), `disabled?`. Default accessible labels: nav `"Pagination"`, previous `"Go to previous page"`, next `"Go to next page"`, first `"Go to first page"`, last `"Go to last page"`, page `"Go to page {{page}}"` (`aria-current="page"` on active page). Compose with `useListRoute`: `<Pagination page={list.page} totalPages={Math.ceil(total / list.pageSize)} onChange={list.setPage} />` outside `items.length > 0` (gate on `totalPages > 1 || list.page > 1`) so empty page 2+ stays escapable; never wrap `<Pagination>` in another `<nav>`.
 * - **`Input` / `InputProps` (prop -> emitted DOM element):** `type?`, `size?`, `align?`, `label?`, `labelPosition?` (`'inside' | 'outside'`), `error?`, `hint?`, `leftElement?`, `rightElement?`, `clearable?`, `onClear?`, `clearLabel?`, `onChange?` (`e.target.value: string`), `onValueChange?`. `id` labels the native `<input>`, `automationId` emits `data-mol-id`, and `testId` emits `data-testid` directly on the native `<input>` (not its wrapper; `Card` and `Button` forward the same three props to their root element):
 *   `<Input id="doc-title" label="Title" automationId="doc-title-field" testId="title-input" />`
 *   emits `<label for="doc-title">Title</label>` + `<input id="doc-title" data-mol-id="doc-title-field" data-testid="title-input" />`.
 *   For tag chips, `@molecule/app-tag-input-react`'s `<TagInput>` forwards `id` and `aria-*` to its native `<input type="text">` (use `useTagInput` for custom native `<input>` props).
 * - **`BadgeProps`:** `children?: ReactNode`, `color?: ColorVariant`, `variant?: 'solid' | 'outline' | 'subtle'`, `size?: Size`, `rounded?: boolean`.
 * - **`PageHeaderProps`:** `title?: string`, `description?: string` (`<p>`), `actions?: ReactNode`, `breadcrumbs?: Array<{ label: string; href?: string }>`, `children?: ReactNode`.
 *
 * Server-backed boolean actions use `OptimisticToggleButton`: pass loaded `value`,
 * `commit(desired)` returning the confirmed boolean, and translated `activeLabel`/`inactiveLabel`
 * naming the action (e.g. `"Favorite document"` / `"Unfavorite document"`). Label and pressed
 * state update on first tap; saves serialize and the newest failure rolls back. Mount after load,
 * key by record, keep mounted across refetches, and keep auth/self-record checks in the app.
 * Count-only/icon controls can supply custom React nodes and accessible labels. For POST/DELETE
 * toggles, `createQueryResource().toggle(viewer, id, action, desired)` supplies request direction.
 * Local menus/panels use `Button`/`Switch` with local state and no server commit.
 *
 * @example
 * ```tsx
 * import { setClassMap } from '@molecule/app-ui'
 * import { classMap } from '@molecule/app-ui-tailwind'
 * import { Button, Modal, Icon, EmptyState } from '@molecule/app-ui-react'
 * import { useState } from 'react'
 *
 * // Once at startup, before first render (components throw without it):
 * setClassMap(classMap)
 *
 * function ConfirmDelete({ onConfirm }: { onConfirm: () => void }) {
 *   const [open, setOpen] = useState(false)
 *   return (
 *     <>
 *       <Button color="error" onClick={() => setOpen(true)}>
 *         <Icon name="trash" size={16} /> Delete
 *       </Button>
 *       <Modal open={open} onClose={() => setOpen(false)} title="Delete item?" data-mol-id="confirm-delete">
 *         <EmptyState title="This cannot be undone" />
 *         <Button color="error" onClick={onConfirm}>Confirm</Button>
 *       </Modal>
 *     </>
 *   )
 * }
 * ```
 *
 * @example
 * ```tsx
 * // JS-validated multi-submit form + LoadErrorBanner retry + Pagination:
 * import {
 *   Button,
 *   Form,
 *   FormField,
 *   Input,
 *   LoadErrorBanner,
 *   Pagination,
 *   type FormSubmitMeta,
 * } from '@molecule/app-ui-react'
 * import { useState } from 'react'
 *
 * export function DocumentControls({
 *   loadError,
 *   onRetry,
 *   page,
 *   totalPages,
 *   onPageChange,
 *   onSave,
 * }: {
 *   loadError: Error | null
 *   onRetry: () => Promise<unknown>
 *   page: number
 *   totalPages: number
 *   onPageChange: (nextPage: number) => void
 *   onSave: (title: string, intent: string) => Promise<void>
 * }) {
 *   const [titleError, setTitleError] = useState<string | undefined>()
 *
 *   const handleSubmit = async (data: Record<string, unknown>, meta?: FormSubmitMeta) => {
 *     const title = String(data.title ?? '').trim()
 *     const intent = meta?.submitter?.value ?? 'publish'
 *     if (!title) {
 *       setTitleError('Title is required.')
 *       return
 *     }
 *     setTitleError(undefined)
 *     await onSave(title, intent)
 *   }
 *
 *   return (
 *     <>
 *       {loadError ? (
 *         <LoadErrorBanner
 *           message="Unable to load documents."
 *           detail={loadError.message}
 *           onRetry={onRetry}
 *         />
 *       ) : null}
 *       <Form noValidate onFormSubmit={handleSubmit}>
 *         <FormField label="Title" required error={titleError}>
 *           <Input
 *             id="doc-title"
 *             name="title"
 *             automationId="doc-title-field"
 *             testId="title-input"
 *             required
 *           />
 *         </FormField>
 *         <Button type="submit" name="intent" value="draft" variant="outline">Save draft</Button>
 *         <Button type="submit" name="intent" value="publish">Publish</Button>
 *       </Form>
 *       {(totalPages > 1 || page > 1) && (
 *         <Pagination page={page} totalPages={totalPages} onChange={onPageChange} />
 *       )}
 *     </>
 *   )
 * }
 * ```
 *
 * @remarks
 * Wiring prerequisites:
 *
 * - **A ClassMap bond must be set before first render.** Every component resolves styling via
 *   `getClassMap()` from `@molecule/app-ui`, which THROWS ("No UIClassMap has been set") until
 *   `setClassMap(...)` runs with a bond like `@molecule/app-ui-tailwind`. Scaffolded apps do
 *   this in `bonds/index.ts`; keep that import first in `main.tsx`.
 * - **Some components require molecule providers from `@molecule/app-react`** and throw without
 *   them: `UserMenu`, `UserMenuPopover`, `LanguagePicker`, `SidebarUserCard`, `AuthGuard`, and
 *   `ThemeToggle` need `I18nProvider` (via `MoleculeProvider i18n={...}`); `ThemeToggle` also
 *   needs `ThemeProvider`; `AuthGuard` also needs `AuthProvider`. The primitive components
 *   (Button, Modal, Input, …) need only the ClassMap.
 * - **Router-linked components** (`UserMenu`, `UserMenuPopover`, `SidebarUserCard`, `Dropdown`,
 *   `ResponsiveAppShell`, `AuthGuard`) read the router through `@molecule/app-react`
 *   (`useLocation`, `useRouterInstance`, `RoutedView`), so they work under any routing bond and
 *   import no router library. They need the router component of the app's routing bond
 *   (`BrowserRouter` from `@molecule/app-routing-react-router`) above them, and throw an error
 *   naming it without one.
 * - **`UserMenu` panel content is `children`** (rendered inside the popover, with
 *   `PanelClose`/`usePanelClose` available); there is no `renderPanel` prop.
 * - **`Icon` names are kebab-case `IconName`s from `@molecule/app-icons`**: an unknown name is
 *   a runtime error, not a blank. Extend via `CustomIconNames` augmentation, never raw SVG.
 * - **Name collisions with feature packages**: several feature packages export a
 *   same-named component; import from the package whose props/behavior you want:
 *   - `EmptyState`: also `@molecule/app-empty-state-react` (adds an icon badge,
 *     per-brand `className`/`dataMolId`, and a companion `<CtaCard>`). THIS one is the
 *     primitive icon/title/description/action variant.
 *   - `PageHeader`: also `@molecule/app-page-chrome-react` (adds `subtitle`, `icon`,
 *     `meta`, `emphasis` + a `<HeroSection>`). THIS one takes
 *     `title`/`description`/`actions`/`breadcrumbs` and renders `title` in an `<h1>` element.
 *   - `Pagination`: the low-level page-window control with default accessible labels
 *     `"Go to previous page"` / `"Go to next page"` (no "showing X of Y" text, no
 *     page-size selector); for those use `<PaginationBar>` from
 *     `@molecule/app-pagination-bar-react`.
 *
 * A11y contracts:
 *
 * - **`Modal`** implements the WAI-ARIA APG dialog pattern: opening focuses the
 *   first focusable descendant (or dialog), Tab/Shift+Tab stay trapped, and closing
 *   restores focus. Stacked dialogs register on a module stack so Escape/Tab act only
 *   on the topmost dialog and body scroll lock is reference-counted. `centered={false}`
 *   top-anchors the dialog.
 * - **`Dropdown`** implements the WAI-ARIA APG menu-button pattern: single-element
 *   `trigger` gets `aria-haspopup`/`aria-expanded`/`aria-controls` (non-elements wrap
 *   in `role="button" tabIndex={0}`). Arrow/Home/End rove `menuitem`s; Escape returns
 *   focus to the trigger; Tab closes with focus movement. `width="trigger"` stays
 *   unset until measured.
 * - **`Tooltip`** requires a single element as `children` for its content to
 *   be programmatically associated (`aria-describedby`, injected via
 *   `cloneElement`) with the actually-focused/hovered control; a non-element
 *   `children` still shows visually but without that association.
 *   `hasArrow` renders a small themed pointer at the resolved `placement`.
 * - **`Toast`** pauses its auto-dismiss countdown on hover AND focus (WCAG
 *   2.2.1) and resumes with whatever time was left. The announced role
 *   follows `status`: `warning`/`error` get the assertive `role="alert"`;
 *   every other status gets the polite `role="status"` so a routine
 *   confirmation doesn't interrupt a screen reader mid-sentence.
 * - **`Alert`** takes a `live` prop (default `true`, matching the previous
 *   unconditional behavior): `live={false}` switches it from the assertive
 *   `role="alert"` to the polite `role="status"` for a banner that's part of
 *   the page's normal (not dynamically-appearing) content.
 * - **`UserMenuPopover*`**: `UserMenuPopoverPanel` is a disclosure region
 *   (`aria-expanded` + `aria-controls` on the trigger, no role on the panel
 *   itself), NOT `role="menu"`: it renders a header plus a `<nav>` of
 *   arbitrary links, which is invalid content for `role="menu"` (that role
 *   may contain ONLY `menuitem` descendants).
 * - **`Switch`** dispatches a REAL native `change` Event through its hidden
 *   checkbox: `event.preventDefault()`, `event.currentTarget`, and
 *   `event.stopPropagation()` all behave like they do for any native input
 *   (previously the handler received a synthesized `{ target: { checked } }`
 *   object that crashed on any of those).
 * - **`Tabs`** implements the WAI-ARIA APG tabs pattern: roving tabindex
 *   (only the active tab is in the Tab order) with ArrowLeft/ArrowRight/
 *   Home/End moving focus and selection.
 * - **`FormField`** wires `aria-describedby` from its error paragraph onto
 *   the child input automatically (falling back to a `useId()`-derived id
 *   when no `name` prop is given); do not duplicate the association by hand.
 * - **`Progress`** clamps `aria-valuenow` into `[0, max]` to match the
 *   clamped visual bar, so out-of-range values never announce impossible
 *   percentages.
 * - **`Textarea`** `autoResize` also works uncontrolled (`defaultValue` +
 *   user typing): it listens to `input` events rather than only reacting to
 *   the controlled `value` prop.
 * - **React Native** uses the `@molecule/app-ui-react-native` peer for elements and overlays.
 *   Native scaffolds include that kit. **`FileField`** uses the browser chooser on web and the
 *   bonded file picker on iOS and Android. Expo scaffolds wire the Expo picker.
 *
 * ### Behavioral Guarantees
 *
 * - **DOM attributes (`Card`, `Button`, `Input`):** `Card`, `Button` and `Input` forward `automationId` as `data-mol-id`, `testId` as `data-testid`, and `id` as the DOM id (`Input` places these on the native input).
 * - **`PageHeader` heading:** `PageHeader` `title` renders an `h1`; custom children without a title suppress the default heading (avoid adding a duplicate `<h1>`).
 * - **`EmptyState` & `ConfirmButton`:** `EmptyState` forwards root `data-*`, `aria-*`, `id`, `role`, and ref (`automationId`/`testId` take precedence over raw `data-mol-id`/`data-testid`). After a 204 delete via `ConfirmButton`, assert the settled list or `<EmptyState>` rather than negative text on an unmounted list.
 *
 * @module
 */

export { FileField } from './elements/FileField.js'
export * from './shared.js'
