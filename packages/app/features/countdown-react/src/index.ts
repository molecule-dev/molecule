/**
 * Time-remaining countdown.
 *
 * Exports:
 * - `useCountdown(target, tickMs?)` — live state hook.
 * - `<Countdown>` — display component with compact/long/colon formats and custom render.
 *
 * @example
 * ```tsx
 * import { Countdown } from '@molecule/app-countdown-react'
 *
 * export function Example() {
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
 * For localized apps use the `render` prop with `useCountdown` state and
 * compose translated units via `t()` (or `Intl.RelativeTimeFormat`). `expired`
 * only swaps the rendering once the target passes — schedule side effects
 * (redirects, refetches) from `useCountdown().expired` in an effect, not from
 * the component.
 *
 * @module
 */

export * from './Countdown.js'
export * from './useCountdown.js'
