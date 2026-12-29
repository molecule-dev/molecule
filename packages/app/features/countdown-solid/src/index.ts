/**
 * Solid time-remaining countdown — the counterpart of
 * `@molecule/app-countdown-react`: the same exports, the same props (React
 * names) and the same DOM for the same input.
 *
 * Exports:
 * - `useCountdown(target, tickMs?)` — live state primitive.
 * - `<Countdown>` — display component with compact/long/colon formats and custom render.
 *
 * @example
 * ```tsx
 * import { Countdown } from '@molecule/app-countdown-solid'
 *
 * export function Sale() {
 *   return (
 *     <>
 *       <Countdown target="2026-12-31T23:59:59Z" expired={<span>Sale ended!</span>} />
 *       <Countdown target={new Date('2026-12-31')} format="colon" />
 *       <Countdown target={Date.now() + 3_600_000} format="long" />
 *     </>
 *   )
 * }
 * ```
 *
 * @remarks
 * The built-in `'compact'` and `'long'` formats hardcode English unit labels
 * and pluralization ("3d 4h", "3 days 4 hours") — there is no locale bond.
 * For localized apps use the `render` prop with the `useCountdown` state and
 * compose translated units via `t()` (or `Intl.RelativeTimeFormat`). `expired`
 * only swaps the rendering once the target passes — schedule side effects
 * (redirects, refetches) from `useCountdown().expired` in an effect, not from
 * the component.
 *
 * @module
 */

export * from './Countdown.jsx'
export * from './types.js'
export * from './useCountdown.js'
