/**
 * React editor-top toolbar.
 *
 * Exports `<EditorToolbar>` — title + badge + primary/secondary action
 * groups — and the `ToolbarAction` shape. Pair with `<EditorLayout>` from
 * `@molecule/app-editor-layout-react` as its `topBar` slot.
 *
 * **`title` already renders inside an `<h1>`:** `<EditorToolbar>` wraps `title`
 * in `<Text as="h1">` (and `<EditorToolbarTitle>` also renders `<Text as="h1">`).
 * Pass plain text or inline content only; NEVER wrap `title` in another `<h1>`,
 * and avoid duplicating page `<h1>` elements elsewhere in the editor view. There
 * is no `titleClassName` prop on `EditorToolbarProps` (`className` styles the
 * outer toolbar container); to style the `<h1>` element directly, compose via
 * `children` with `<EditorToolbarGroup>`, `<EditorToolbarTitle className={...}>`,
 * and `<EditorToolbarActions>` (omitting legacy `title`/`leading`/`badge`/action
 * props).
 *
 * @example
 * ```tsx
 * import { EditorToolbar } from '@molecule/app-editor-toolbar-react'
 *
 * <EditorToolbar
 *   title="My Blog Post"
 *   badge={<span>Draft</span>}
 *   primaryActions={[
 *     { id: 'save', label: 'Save', onClick: () => save(), variant: 'outline' },
 *     { id: 'publish', label: 'Publish', onClick: () => publish(), variant: 'solid', color: 'primary' },
 *   ]}
 * />
 * ```
 *
 * @remarks
 * - **Heading semantics and title styling:** `<EditorToolbar>` already renders
 *   `title` inside an `<h1>` (`<Text as="h1">`) whenever legacy props are used
 *   (or when no `children` are provided), and `<EditorToolbarTitle>` also renders
 *   `<Text as="h1">`. Pass plain text or inline content, NEVER wrap `title` in
 *   another `<h1>`, and avoid duplicating page `<h1>` elements elsewhere in the
 *   view. `EditorToolbarProps` has no `titleClassName` prop (`className` applies
 *   to the outer toolbar container); compose with `children` and
 *   `<EditorToolbarTitle className={...}>` when you need custom classes on the
 *   `<h1>` (or omit `<EditorToolbarTitle>` when another element owns the page
 *   `<h1>`).
 * - `sticky` defaults to TRUE and applies `position: sticky; top: 0` with
 *   a TRANSPARENT background — pass a surface class via `className` or
 *   page content will scroll visibly through the toolbar.
 * - Action `label`s render verbatim (into the button and nothing else) —
 *   pass already-translated strings; the component has no `t()` calls or
 *   locale bond of its own.
 * - Prefer `onClick` over `href`: an `href` action wraps the button in a
 *   plain anchor (full page navigation, and invalid button-in-anchor
 *   nesting for assistive tech).
 * - A 1px divider renders between the primary and secondary groups only
 *   when both are non-empty.
 * - Buttons come from `@molecule/app-ui-react`; requires a wired ClassMap
 *   bond (standard molecule app setup).
 *
 * @module
 */

export * from './EditorToolbar.js'
