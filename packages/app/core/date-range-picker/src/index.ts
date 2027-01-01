/**
 * Date range picker core interface for molecule.dev.
 *
 * Framework-agnostic contract for date-range selection **state** (start/end,
 * min/max clamps, presets, single-date mode). Bond a provider (e.g.
 * `@molecule/app-date-range-picker-default`) to supply the logic; your UI
 * renders the calendar/presets and feeds selections into the instance.
 *
 * @example
 * ```typescript
 * import { setProvider, requireProvider } from '@molecule/app-date-range-picker'
 * import { provider } from '@molecule/app-date-range-picker-default'
 *
 * setProvider(provider) // once, at app startup (bonds.ts)
 *
 * const picker = requireProvider().createPicker({
 *   startDate: new Date(2025, 0, 1),
 *   endDate: new Date(2025, 0, 31),
 *   presets: [{ label: t('dates.last30', undefined, { defaultValue: 'Last 30 days' }), range: last30 }],
 *   onChange: (range) => loadReport(range),
 * })
 * ```
 *
 * @remarks
 * ### Behavioral Guarantees
 *
 * - **Local calendar dates (never UTC strings):** construct/parse dates in local
 *   time (`new Date(year, month - 1, day)` and local `YYYY-MM-DD`), never
 *   `new Date('YYYY-MM-DD')` or `toISOString().slice(0, 10)` (off by 1 day outside UTC).
 * - **Start-inclusive, next-day-exclusive boundary surviving DST:** build `[from, to)`
 *   with local midnight `from` (`setHours(0, 0, 0, 0)`) and next-day `to` via
 *   `setDate(d.getDate() + 1)` (never `+ 86_400_000` ms across DST); filter `from <= col < to`.
 * - **DST-safe day count & server validation:** count days with `Date.UTC(y, m, d)`
 *   so 23 h / 25 h DST days count as 1, swap inverted picks before `setValue()`, and
 *   re-validate `from < to` server-side (`minDate`/`maxDate` clamp UI only).
 * - **Headless store & `clear()`:** bond via `setProvider()` before `requireProvider()`;
 *   `clear()` does not fire `onChange` (refresh consumers explicitly); format dates
 *   with `formatDate` from `@molecule/app-i18n` (no `locale` option).
 *
 * ### Notes
 *
 * - **The instance is headless: it renders no calendar.** Render your own
 *   calendar/preset UI (styled via `getClassMap()`/`cm.*`, all labels through
 *   `t('key', values, { defaultValue })`) and drive the instance; `onChange` fires
 *   with a `{ startDate, endDate }` range.
 * - **Wire with THIS package's `setProvider()` or `bond('date-range-picker', ...)`:**
 *   `setProvider()` delegates into the shared `@molecule/app-bond` registry, so both
 *   write the same slot; `requireProvider()` throws until one has run.
 * - **There is no `locale` option:** the instance is a pure value store of
 *   `Date` objects and emits no formatted/labelled output, so a locale knob here
 *   would be inert. Format displayed dates in your rendering layer with the i18n
 *   layer (`formatDate` from `@molecule/app-i18n`), never `toLocaleDateString`
 *   with a hardcoded locale.
 * - Send API-bound dates as ISO instants (`[from, to)` start-inclusive,
 *   next-day-exclusive); the server must re-validate the range (order, bounds),
 *   because client clamping via `minDate`/`maxDate` is UX, not a boundary.
 *
 * @e2e
 * Integration checklist: drive the real UI (live preview, no mocks), adapt
 * each item to this app's actual calendar/preset UI and whatever the selected
 * range filters, and check every box off one by one. A box you can't check is
 * an integration bug to fix, not a skip:
 * - [ ] Selecting a start date then an end date produces a valid range with
 *   `startDate <= endDate`, that exact range shows in the input/display, and it
 *   fires once via `onChange` with a `{ startDate, endDate }` payload.
 * - [ ] Picking an end earlier than the start never yields an inverted range:
 *   the UI either swaps them (start stays <= end) or blocks the pick; confirm by
 *   reading both the displayed range and the `onChange` payload.
 * - [ ] Each exposed preset sets the correct range: a "Last 7 days" preset
 *   selects today-minus-6 through today (inclusive), and the calendar + display
 *   reflect that span.
 * - [ ] `minDate`/`maxDate` bounds hold in the UI: a date outside the allowed
 *   window can't be picked (it renders out-of-range/greyed), and any disabled
 *   dates are non-selectable.
 * - [ ] If the app uses single-date mode (`singleDate: true`), picking one day
 *   sets `startDate` and `endDate` to that same day and `onChange` fires with a
 *   same-day range, with no second click required.
 * - [ ] The selected range drives its consumer: the filtered list/report/chart
 *   that reads the range re-queries and shows only rows within it (change the
 *   range and the results change with it).
 * - [ ] Clearing resets the selection: the display empties, `getValue()` returns
 *   `null`, and the dependent view returns to its unfiltered/default state.
 *
 * @module
 */

export * from './provider.js'
export * from './types.js'
