/**
 * Solid status-badge and status-pill components.
 *
 * Both components map a small `StatusKind` union (`success`/`warning`/
 * `error`/`info`/`neutral`) to ClassMap-driven styling so apps can
 * restyle by swapping the ClassMap bond rather than rewriting
 * components.
 *
 * `<StatusBadge kind children icon? appearance? className?>` — the
 * contract is `kind` + `children` (there are NO `label`/`color` props).
 * `appearance='ui'` (default) wraps the framework `<Badge>` from
 * `@molecule/app-ui-solid` and works with any ClassMap bond.
 * `<StatusPill kind children dot? className?>` adds a small colored
 * status dot before the label.
 *
 * This is the Solid counterpart of `@molecule/app-status-badge-react`: the
 * same props (React names), the same ClassMap tokens, and the same DOM for the
 * same input.
 *
 * @example
 * ```tsx
 * import { StatusBadge, StatusPill } from '@molecule/app-status-badge-solid'
 *
 * export function Example() {
 *   return (
 *     <>
 *       <StatusBadge kind="success">Open</StatusBadge>
 *       <StatusBadge kind="warning" icon={<span aria-hidden="true">!</span>}>Pending</StatusBadge>
 *       <StatusPill kind="error">Overdue</StatusPill>
 *     </>
 *   )
 * }
 * ```
 *
 * @remarks
 * - Requires a wired ClassMap bond (e.g. `@molecule/app-ui-tailwind`) —
 *   `getClassMap()` throws before bonding.
 * - Both `appearance` variants color through the ClassMap `badge` tokens
 *   (`cm.badge({ variant })` → real `bg-*` / `text-*` theme utilities), so
 *   the `'uppercase-pill'` variant is visibly colored per kind in every
 *   theme — it just adds `cm.uppercase` + `cm.trackingWide` on top of the
 *   same colors the `'ui'` variant uses.
 * - `<StatusPill>` has no background surface of its own — only the dot
 *   is colored; add a surface via `className` if you need a filled pill.
 *   Its `neutral` dot takes the theme's outline colour, so it is visible
 *   where the theme defines that colour.
 * - Labels are `children` — pass already-translated strings
 *   (`t('...')`); the components render no text of their own.
 *
 * @module
 */

export * from './StatusBadge.jsx'
export * from './StatusPill.jsx'
export * from './types.js'
