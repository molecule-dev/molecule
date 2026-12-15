/**
 * Solid KPI / metric card primitives.
 *
 * Compose custom cards with children and the KPI card regions. Use
 * `KpiCardHeader`, `KpiCardHeading`, `KpiCardIcon`, `KpiCardTitle`, and
 * `KpiCardActions` for the label row. Use `KpiCardValue` for the metric and
 * `KpiCardFooter` with `KpiCardTrend` and `KpiCardSubtitle` for context.
 *
 * Exports:
 * - `<KpiCard>` — single metric card. Props: `children?`, `title?`, `value?`, `subtitle?`, `icon?`,
 *   `trend?`, `action?`, `accentSide?` (`'left' | 'top' | 'none'`, default `'none'`),
 *   `accentColor?` (ClassMap accent color, default the ClassMap's own),
 *   `upperLabel?`, `emphasizeValue?`, `hoverLift?`, `className?`, `dataMolId?`.
 * - `<KpiCardTrend>` — arrow + delta for the `trend` slot. Props: `delta`,
 *   `direction?` (derived from the sign of `delta` when omitted), `suffix?`
 *   (default `'%'`), `children?`, `className?`, `dataMolId?`.
 * - `<KpiCardGrid>` — grid container. Props: `columns?` (2–6, default 4),
 *   `gap?`, `className?`.
 * - `KpiTrendDirection`, `KpiCardAccentSide` types.
 *
 * This is the Solid counterpart of `@molecule/app-kpi-card-react`: same
 * exports, same props and the same DOM for the same input, so an app switches
 * framework by changing only the package name in its imports.
 *
 * @remarks
 * - The accent bar, hover lift, and uppercase-label variants emit ClassMap
 *   tokens (`cm.kpiCardAccentLeft`, `cm.kpiCardAccentTop`,
 *   `cm.kpiCardAccentColor`, `cm.kpiCardHoverLift`,
 *   `cm.kpiCardTitleUppercase`). They only take effect when the app's ClassMap
 *   bond is Tailwind-based AND the theme defines the `primary` /
 *   `on-surface-variant` color tokens; under a non-Tailwind ClassMap these props
 *   are inert.
 * - `<KpiCardTrend>` renders the arrow and delta followed by its children.
 *   Pass a semantic text color through `className` to color the indicator.
 * - `<KpiCardGrid columns={n}>` renders a responsive n-column grid (via
 *   `cm.grid`): it starts at 1 column on phones and steps up to `n` at larger
 *   breakpoints, so cards don't overflow on mobile. Override `className` if you
 *   need a fixed (non-collapsing) grid.
 * - `value`/`title` are JSX elements — format numbers and translate labels
 *   yourself (`t('...')`).
 *
 * @example
 * ```tsx
 * import { KpiCard, KpiCardGrid, KpiCardTrend } from '@molecule/app-kpi-card-solid'
 *
 * export function Dashboard() {
 *   return (
 *     <KpiCardGrid columns={3}>
 *       <KpiCard
 *         title="Monthly Revenue"
 *         value="$48,200"
 *         trend={<KpiCardTrend delta={12.4} />}
 *         accentSide="top"
 *         upperLabel
 *         emphasizeValue
 *         hoverLift
 *         dataMolId="kpi-revenue"
 *       />
 *     </KpiCardGrid>
 *   )
 * }
 * ```
 *
 * @module
 */

export * from './KpiCard.jsx'
export * from './KpiCardGrid.jsx'
export * from './KpiCardParts.jsx'
export * from './KpiCardTrend.jsx'
export * from './types.js'
