/**
 * Framework-free, dependency-free Playwright assertions for
 * `@molecule/app-margin-notes-html` using structural `MarginNotesPageLike`,
 * `MarginNotesLocatorLike`, and `MarginNotesTestInfoLike` interfaces.
 *
 * @example
 * ```typescript
 * import { expect, test } from '@playwright/test'
 * import { verifyMarginNotesDesktopPage } from '@molecule/app-margin-notes-html/testing'
 *
 * test('verifies annotated desktop page', async ({ page }, testInfo) => {
 *   await page.setViewportSize({ width: 1280, height: 900 })
 *   await page.goto('/posts/annotated/')
 *   await page.locator('[data-mn-root][data-mn-attached]').waitFor()
 *   const desktop = await verifyMarginNotesDesktopPage(page, {
 *     testInfo,
 *     assets: { requiredResources: ['margin-notes.css', 'margin-notes.js'] },
 *   })
 *   expect(desktop.geometry.typography.notesSmallerThanProse).toBe(true)
 *   expect(desktop.assets?.failedCount).toBe(0)
 * })
 * ```
 *
 * @remarks
 * Behavioral Guarantees:
 *
 * - **Composed verifiers first:** `verifyMarginNotesDesktopPage`, `verifyMarginNotesPlainPage`, and `verifyMarginNotesPhonePage` return structured measurements and record `mol-check` annotations onto `testInfo` directly.
 * - **Plain pages:** never wait for `[data-mn-attached]` on note-free pages; `verifyMarginNotesPlainPage` checks prose scale parity, zero gutter/bar/switches, and no `margin-notes.js`.
 * - **Relationships & scroll:** use `observeMarginNotesState`, `assertMarginNotesRelationships`, and `assertMarginNotesScrollBehavior` for multi-ID `data-mn-notes`, canonical relocation (`data-mn-where="panel"` vs `"gutter"`), and real desktop/phone scrolling.
 *
 * ### Composed Verifiers & Atomic Helpers
 *
 * | Verifier | Checks run in one call | Key returned fields |
 * |---|---|---|
 * | `verifyMarginNotesDesktopPage(page, { testInfo, checkIds?, assets?, scroll? })` | Desktop geometry & typography, two-way hover/focus emphasis + tint, synchronized switches, `>= 44px` tap targets, links/assets/JSON | `geometry`, `hoverFocus`, `switches`, `tapTargets`, `assets`, `scroll`, `measurements` |
 * | `verifyMarginNotesPlainPage(page, { testInfo, checkIds?, expectedProseFontSizePx?, assets? })` | Centered `[data-mn-root]` without `[data-mn-attached]`, zero gutter/bar/switches, prose font-size parity, no `margin-notes.js` | `plain`, `proseScaleMatched`, `assets`, `measurements` |
 * | `verifyMarginNotesPhonePage(page, { testInfo, checkIds?, panel?: { requireTapKind: true }, assets?, scroll? })` | Touch bottom bar, `30vh` panel, tap reveal + 3 dismiss paths (`secondTap`, `escape`, `dismissButton`), switches, tap targets, assets | `panel`, `switches`, `tapTargets`, `assets`, `scroll`, `measurements` |
 *
 * Atomic helpers (`assertMarginNotesDesktopGeometry`, `assertMarginNotesHoverFocus`,
 * `assertMarginNotesSwitches`, `assertMarginNotesSwitchToggle`,
 * `assertMarginNotesPhonePanel`, `assertMarginNotesTapTargets`,
 * `assertMarginNotesPlainDocument`, `assertMarginNotesLinksAndAssets`,
 * `assertMarginNotesScrollBehavior`) and formatters
 * (`formatMarginNotesMeasurement`, `recordMarginNotesMeasurement`,
 * `formatMarginNotesCheckLine`, `toMarginNotesAnnotation`) are also exported
 * for custom specs.
 *
 * ### Multi-Viewport Desktop, Plain, and Phone Verification
 *
 * ```typescript
 * import { expect, test } from '@playwright/test'
 * import {
 *   verifyMarginNotesDesktopPage,
 *   verifyMarginNotesPhonePage,
 *   verifyMarginNotesPlainPage,
 * } from '@molecule/app-margin-notes-html/testing'
 *
 * test('verifies desktop, plain, and touch phone margin-notes behavior', async ({ browser }, testInfo) => {
 *   const desktopPage = await browser.newPage({ viewport: { width: 1280, height: 900 } })
 *   try {
 *     await desktopPage.goto('/posts/annotated/')
 *     await desktopPage.locator('[data-mn-root][data-mn-attached]').waitFor()
 *     const desktop = await verifyMarginNotesDesktopPage(desktopPage, {
 *       testInfo,
 *       assets: { requiredResources: ['margin-notes.css', 'margin-notes.js'] },
 *     })
 *     expect(desktop.hoverFocus?.cleanedUp).toBe(true)
 *     expect(desktop.tapTargets?.minHeightPx).toBeGreaterThanOrEqual(44)
 *
 *     await desktopPage.goto('/posts/plain/')
 *     const plain = await verifyMarginNotesPlainPage(desktopPage, {
 *       testInfo,
 *       expectedProseFontSizePx: desktop.geometry.typography.proseFontSizePx,
 *       assets: { requiredResources: ['margin-notes.css'], forbiddenResources: ['margin-notes.js'] },
 *     })
 *     expect(plain.plain.gutterCount).toBe(0)
 *     expect(plain.proseScaleMatched).toBe(true)
 *   } finally {
 *     await desktopPage.close()
 *   }
 *
 *   const phoneCtx = await browser.newContext({
 *     viewport: { width: 390, height: 844 },
 *     hasTouch: true,
 *     isMobile: true,
 *   })
 *   try {
 *     const phonePage = await phoneCtx.newPage()
 *     await phonePage.goto('/posts/annotated/')
 *     await phonePage.locator('[data-mn-root][data-mn-attached]').waitFor()
 *     const phone = await verifyMarginNotesPhonePage(phonePage, {
 *       testInfo,
 *       panel: { requireTapKind: true },
 *       assets: { requiredResources: ['margin-notes.css', 'margin-notes.js'] },
 *     })
 *     expect(phone.panel.dismissVerified).toEqual({ secondTap: true, escape: true, dismissButton: true })
 *     expect(phone.tapTargets?.minHeightPx).toBeGreaterThanOrEqual(44)
 *   } finally {
 *     await phoneCtx.close()
 *   }
 * })
 * ```
 *
 * ### Observation, Scroll & Measurement Examples
 *
 * Inspect canonical DOM relationships, verify desktop/phone scroll ownership,
 * and record structured `mol-check` annotations directly onto Playwright
 * `testInfo`:
 *
 * ```typescript
 * import { expect, test } from '@playwright/test'
 * import {
 *   assertMarginNotesRelationships,
 *   assertMarginNotesScrollBehavior,
 *   formatMarginNotesCheckLine,
 *   formatMarginNotesMeasurement,
 *   observeMarginNotesState,
 *   recordMarginNotesMeasurement,
 *   toMarginNotesAnnotation,
 *   verifyMarginNotesPhonePage,
 * } from '@molecule/app-margin-notes-html/testing'
 *
 * test('observes relationships, scroll ownership, and structured measurements', async ({ browser }, testInfo) => {
 *   const phoneCtx = await browser.newContext({
 *     viewport: { width: 390, height: 844 },
 *     hasTouch: true,
 *     isMobile: true,
 *   })
 *   try {
 *     const page = await phoneCtx.newPage()
 *     await page.goto('/posts/annotated/', { waitUntil: 'load' })
 *     await page.locator('[data-mn-root][data-mn-attached]').waitFor()
 *
 *     const state = await observeMarginNotesState(page)
 *     expect(state.duplicateNoteIds).toEqual([])
 *
 *     const rel = await assertMarginNotesRelationships(page, {
 *       expectPanelOpen: true,
 *       requirePanelNotes: true,
 *       testInfo,
 *       checkId: 'CHECK 1',
 *     })
 *     const scroll = await assertMarginNotesScrollBehavior(page, {
 *       requireScrollable: true,
 *       requireSectionTransition: true,
 *     })
 *     const phone = await verifyMarginNotesPhonePage(page, {
 *       testInfo,
 *       panel: { requireTapKind: true },
 *       scroll: true,
 *       checkIds: { panel: 'CHECK 2', scroll: 'CHECK 3' },
 *     })
 *
 *     const record = formatMarginNotesMeasurement('CHECK 4', scroll)
 *     const line = formatMarginNotesCheckLine(record)
 *     const annotation = toMarginNotesAnnotation(record)
 *     recordMarginNotesMeasurement(testInfo, 'CHECK 5', rel)
 *     expect(line).toContain('PASS')
 *     expect(annotation.type).toBe('mol-check')
 *     expect(phone.panel.canonicalNoteCount).toBe(state.canonicalNoteCount)
 *   } finally {
 *     await phoneCtx.close()
 *   }
 * })
 * ```
 *
 * @module
 */

/** Axis-aligned bounding box structurally matching Playwright's `boundingBox()` return value. */
export interface MarginNotesBox {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** Minimal structural locator interface compatible with Playwright `Locator`. */
export interface MarginNotesLocatorLike {
  first(): MarginNotesLocatorLike
  nth(index: number): MarginNotesLocatorLike
  locator(selector: string): MarginNotesLocatorLike
  count(): Promise<number>
  isVisible(): Promise<boolean>
  boundingBox(): Promise<MarginNotesBox | null>
  getAttribute(name: string): Promise<string | null>
  click(): Promise<void>
  tap?(): Promise<void>
  scrollIntoViewIfNeeded?(): Promise<void>
  hover?(): Promise<void>
  focus?(): Promise<void>
  blur?(): Promise<void>
}

/** Minimal structural keyboard interface compatible with Playwright `Keyboard`. */
export interface MarginNotesKeyboardLike {
  press(key: string): Promise<void>
}

/** Minimal structural mouse interface compatible with Playwright `Mouse`. */
export interface MarginNotesMouseLike {
  move(x: number, y: number): Promise<void>
}

/** Minimal structural page interface compatible with Playwright `Page`. */
export interface MarginNotesPageLike {
  evaluate<R, Arg>(pageFunction: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>
  evaluate<R>(pageFunction: () => R | Promise<R>): Promise<R>
  locator(selector: string): MarginNotesLocatorLike
  viewportSize?(): { width: number; height: number } | null
  keyboard?: MarginNotesKeyboardLike
  mouse?: MarginNotesMouseLike
  waitForTimeout?(timeout: number): Promise<void>
}

/** Minimal structural test-info interface assignable from Playwright `TestInfo`. */
export interface MarginNotesTestInfoLike {
  readonly annotations: Array<{ readonly type: string; readonly description?: string }>
}

/** Single check identifier or list of check identifiers bound to one measurement (e.g. `'CHECK 12'`, `'chk-a1b2c3d4'`, `'CHECK 12 [chk-a1b2c3d4]'`). */
export type MarginNotesCheckIdInput = string | readonly string[]

/** Optional per-assertion check recording options accepted by atomic `assertMarginNotes*` helpers. */
export interface MarginNotesCheckRecordingOptions {
  /** Optional Playwright `TestInfo` onto which a structured `mol-check` annotation is pushed when the assertion passes. */
  readonly testInfo?: MarginNotesTestInfoLike
  /** Explicit CHECK number or stable manifest ID(s) (e.g. `'CHECK 12'`, `'chk-a1b2c3d4'`, `'CHECK 12 [chk-a1b2c3d4]'`) bound to this measurement. */
  readonly checkId?: MarginNotesCheckIdInput
  /** Emit a compact `CHECK ... PASS` stdout line when recording explicit CHECK refs (defaults to `true` when `checkId` is explicitly supplied or when `testInfo` receives an explicit CHECK ref). */
  readonly emitStdout?: boolean
}

/** Structured measured check record derived from any margin-notes browser assertion. */
export interface MarginNotesMeasurementRecord {
  readonly checkId: string
  readonly status: 'pass' | 'fail'
  readonly measured: string
  readonly assertion: string
  /** Single-line `CHECK <N> [<id>]: <measured> PASS` summary for logs and reports. */
  readonly summary: string
  readonly metrics: Readonly<Record<string, number | boolean | string | null>>
}

/** Playwright annotation envelope assignable directly to `testInfo.annotations.push(...)`. */
export interface MarginNotesTestAnnotation {
  readonly type: 'mol-check'
  readonly description: string
}

/** One verified browser resource fetched by {@link assertMarginNotesLinksAndAssets}. */
export interface MarginNotesVerifiedResource {
  readonly kind: 'stylesheet' | 'script' | 'link'
  readonly url: string
  readonly status: number
  readonly contentType: string
  readonly byteLength: number
  readonly validJson?: boolean
}

/** Options for {@link assertMarginNotesLinksAndAssets}. */
export interface MarginNotesLinksAndAssetsOptions extends MarginNotesCheckRecordingOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Verify all same-origin `<a href>` links return HTTP 2xx with non-empty bodies (defaults to `true`). */
  readonly checkLinks?: boolean
  /** Verify all same-origin `<link rel="stylesheet">` and `<script src>` assets return HTTP 2xx (defaults to `true`). */
  readonly checkAssets?: boolean
  /** Require zero executable inline `<script>` tags without a `src` attribute (defaults to `true`). */
  readonly requireNoInlineScripts?: boolean
  /** Verify `#fragment` targets on same-page and same-origin HTML links exist (defaults to `true`). */
  readonly checkFragments?: boolean
  /** Parse `.json` and `application/json` link responses as valid JSON (defaults to `true`). */
  readonly validateJsonLinks?: boolean
  /** Verify margin-notes CSS/JS loading matches `[data-mn-root]` and `data-mn-has-notes` (defaults to `true`). */
  readonly checkMarginNotesAssets?: boolean
  /** Resource URL substrings or RegExps that must appear among verified stylesheets, scripts, or links. */
  readonly requiredResources?: readonly (string | RegExp)[]
  /** Resource URL substrings or RegExps that must NOT appear among stylesheets, scripts, or links. */
  readonly forbiddenResources?: readonly (string | RegExp)[]
}

/** Measurements returned by {@link assertMarginNotesLinksAndAssets}. */
export interface MarginNotesLinksAndAssetsResult {
  readonly pageUrl: string
  readonly stylesheetCount: number
  readonly scriptCount: number
  readonly inlineScriptCount: number
  readonly checkedLinkCount: number
  readonly jsonLinkCount: number
  readonly fragmentLinkCount: number
  readonly failedCount: number
  readonly hasNotes: boolean | null
  readonly marginNotesCssLoaded: boolean
  readonly marginNotesJsLoaded: boolean
  readonly resources: readonly MarginNotesVerifiedResource[]
}

/** Options for {@link assertMarginNotesDesktopGeometry}. */
export interface MarginNotesDesktopGeometryOptions extends MarginNotesCheckRecordingOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Maximum allowed vertical drift in pixels between a note and its target (defaults to `4`). */
  readonly maxAlignmentDriftPx?: number
  /** Minimum prose column width in pixels (defaults to `240`). */
  readonly minProseWidthPx?: number
  /** Minimum gutter column width in pixels (defaults to `120`). */
  readonly minGutterWidthPx?: number
  /** Minimum number of visible desktop notes required (defaults to `0`). */
  readonly minCheckedNoteCount?: number
  /** Maximum allowed horizontal page overflow in pixels (defaults to `1`). */
  readonly maxHorizontalOverflowPx?: number
  /** Minimum readable note font size in pixels (defaults to `11`). */
  readonly minNoteFontSizePx?: number
  /** Require visible desktop notes to render smaller than prose text (defaults to `true`). */
  readonly requireNotesSmallerThanProse?: boolean
  /** Require distinct accent colors when two or more note kinds are visible simultaneously (defaults to `true`). */
  readonly requireDistinctKindAccents?: boolean
  /** Require visible notes to share the prose font family (defaults to `false`). */
  readonly requireSameNoteFontFamily?: boolean
  /** Require visible notes to use a distinct font family from prose (defaults to `false`). */
  readonly requireDistinctNoteFontFamily?: boolean
  /** Also run {@link assertMarginNotesHoverFocus} and include `hoverFocus` in the returned result (defaults to `false`). */
  readonly verifyHoverFocus?: boolean
  /** Optional explicit CHECK identifier(s) recorded when `verifyHoverFocus` is true and `testInfo` is provided. */
  readonly hoverFocusCheckId?: MarginNotesCheckIdInput
}

/** Per-note alignment drift measurement recorded by {@link assertMarginNotesDesktopGeometry}. */
export interface MarginNotesAlignmentDriftMeasurement {
  readonly noteId: string
  readonly driftPx: number
}

/** Computed typography and accent summary for one visible note kind. */
export interface MarginNotesKindStyleMeasurement {
  readonly kindId: string
  readonly count: number
  readonly fontSizePx: number
  readonly fontFamily: string
  readonly accentColor: string
}

/** Desktop prose vs note typography measurements recorded by {@link assertMarginNotesDesktopGeometry}. */
export interface MarginNotesDesktopTypographyMeasurement {
  readonly proseFontSizePx: number
  readonly proseLineHeightPx: number
  readonly proseFontFamily: string
  readonly noteFontSizePx: number | null
  readonly noteFontFamily: string | null
  readonly noteScaleRatio: number | null
  readonly notesSmallerThanProse: boolean
  readonly notesShareProseFontFamily: boolean
  readonly uniformKindNoteSize: boolean
  readonly distinctKindAccents: boolean
  readonly kindStyles: readonly MarginNotesKindStyleMeasurement[]
}

/** Desktop column, switch, and sticky-placement measurements recorded by {@link assertMarginNotesDesktopGeometry}. */
export interface MarginNotesDesktopPlacementMeasurement {
  readonly gutterSide: 'right' | 'left' | 'none'
  readonly gutterGapPx: number | null
  readonly stickyTopPx: number
  readonly sideSwitchesVisible: boolean
  readonly barHidden: boolean
  readonly spacedTargetCount: number
  readonly minNoteGapPx: number | null
}

/** Options for {@link assertMarginNotesHoverFocus}. */
export interface MarginNotesHoverFocusOptions extends MarginNotesCheckRecordingOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Optional explicit note id whose linked block/target and gutter note to verify. */
  readonly noteId?: string
  /** Optional explicit target selector to hover and focus (auto-detected when omitted). */
  readonly targetSelector?: string
  /** Maximum milliseconds to poll for hover/focus state updates (defaults to `1500`). */
  readonly transitionTimeoutMs?: number
  /** Require computed painted styles (backgroundColor / boxShadow) to visibly change on emphasis and tint and return to baseline on blur (defaults to `true` when computed styles are available). */
  readonly requirePaintedStyles?: boolean
}

/** Painted computed-style changes measured during {@link assertMarginNotesHoverFocus}. */
export interface MarginNotesHoverFocusPaintedStyles {
  readonly noteBackgroundBefore: string
  readonly noteBackgroundEmphasized: string
  readonly noteBoxShadowBefore: string
  readonly noteBoxShadowEmphasized: string
  readonly noteEmphasisChanged: boolean
  readonly targetBackgroundBefore: string
  readonly targetBackgroundTinted: string
  readonly targetTintChanged: boolean
  readonly restoredToBaseline: boolean
}

/** Two-way hover and keyboard focus verification result returned by {@link assertMarginNotesHoverFocus}. */
export interface MarginNotesHoverFocusResult {
  readonly noteId: string
  readonly kindId: string
  readonly targetSelector: string
  readonly blockHoverEmphasizesNote: boolean
  readonly blockFocusEmphasizesNote: boolean
  readonly noteHoverTintsBlock: boolean
  readonly noteFocusTintsBlock: boolean
  readonly tintColor: string
  readonly cleanedUp: boolean
  /** Computed painted-style measurements when inspected in a styled browser DOM. */
  readonly paintedStyles?: MarginNotesHoverFocusPaintedStyles
}

/** Measurements returned by {@link assertMarginNotesDesktopGeometry}. */
export interface MarginNotesDesktopGeometryResult {
  readonly viewportWidth: number
  readonly proseWidthPx: number
  readonly gutterWidthPx: number
  readonly rowCount: number
  readonly alignMode: string
  readonly collisionMode: string
  readonly checkedNoteCount: number
  readonly readingLineTopPx: number
  readonly maxAlignmentDriftPx: number
  readonly alignmentDrifts: readonly MarginNotesAlignmentDriftMeasurement[]
  readonly noteOverlapCount: number
  readonly proseOverlapCount: number
  readonly clippedNoteCount: number
  readonly horizontalOverflowPx: number
  readonly typography: MarginNotesDesktopTypographyMeasurement
  readonly placement: MarginNotesDesktopPlacementMeasurement
  readonly hoverFocus?: MarginNotesHoverFocusResult
}

/** Options for {@link assertMarginNotesSwitchToggle}. */
export interface MarginNotesSwitchToggleOptions extends MarginNotesCheckRecordingOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Restore the switch to its initial state after verifying toggle ON/OFF (defaults to `true`). */
  readonly restore?: boolean
  /** Maximum milliseconds to poll for switch toggle and CSS transition settlement (defaults to `1500`). */
  readonly transitionTimeoutMs?: number
}

/** Result returned by {@link assertMarginNotesSwitchToggle}. */
export interface MarginNotesSwitchToggleResult {
  readonly kindId: string
  readonly placement: 'side' | 'bar'
  readonly initialChecked: boolean
  readonly toggledChecked: boolean
  readonly finalChecked: boolean
  readonly synchronizedSwitchCount: number
  readonly noteCount: number
  readonly visibleNotesBefore: number
  readonly visibleNotesAfterToggle: number
  readonly visibleNotesFinal: number
}

/** Options for {@link assertMarginNotesSwitches}. */
export interface MarginNotesSwitchesOptions extends MarginNotesCheckRecordingOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Explicit kind ids to verify (defaults to every active kind in `data-mn-kinds`). */
  readonly kindIds?: readonly string[]
  /** Restore every switch to its initial state after verifying toggle ON/OFF (defaults to `true`). */
  readonly restore?: boolean
  /** Maximum milliseconds to poll for each switch toggle and CSS transition settlement (defaults to `1500`). */
  readonly transitionTimeoutMs?: number
}

/** Aggregate result returned by {@link assertMarginNotesSwitches}. */
export interface MarginNotesSwitchesResult {
  readonly rootId: string
  readonly placement: 'side' | 'bar'
  readonly kindIds: readonly string[]
  readonly results: readonly MarginNotesSwitchToggleResult[]
}

/** Options for {@link assertMarginNotesPhonePanel}. */
export interface MarginNotesPhonePanelOptions extends MarginNotesCheckRecordingOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Explicit `panel: 'tap'` kind id to exercise (auto-detected from `data-mn-tap-kinds` when omitted). */
  readonly tapKindId?: string
  /** Explicit attributed block/target selector to scroll and tap (auto-detected when omitted). */
  readonly targetSelector?: string
  /** Throw when no tap-kind target exists on the page (defaults to `false`). */
  readonly requireTapKind?: boolean
  /** Maximum allowed horizontal page overflow in pixels (defaults to `1`). */
  readonly maxHorizontalOverflowPx?: number
  /** Minimum readable phone panel note font size in pixels (defaults to `11`). */
  readonly minNoteFontSizePx?: number
  /** Require phone panel notes to render smaller than phone prose text (defaults to `true`). */
  readonly requireNotesSmallerThanProse?: boolean
  /** Maximum milliseconds to poll for panel open/close, scroll, and CSS transition settlement (defaults to `1500`). */
  readonly transitionTimeoutMs?: number
}

/** Dismissal paths verified during {@link assertMarginNotesPhonePanel}. */
export interface MarginNotesPhoneDismissVerification {
  readonly secondTap: boolean
  readonly escape: boolean
  readonly dismissButton: boolean
}

/** Phone prose vs panel-note typography measurements recorded by {@link assertMarginNotesPhonePanel}. */
export interface MarginNotesPhoneTypographyMeasurement {
  readonly proseFontSizePx: number
  readonly proseFontFamily: string
  readonly panelNoteFontSizePx: number | null
  readonly panelNoteFontFamily: string | null
  readonly panelNoteScaleRatio: number | null
  readonly notesSmallerThanProse: boolean
}

/** Result returned by {@link assertMarginNotesPhonePanel}. */
export interface MarginNotesPhonePanelResult {
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly horizontalOverflowPx: number
  readonly canonicalNoteCount: number
  readonly readingLineTopPx: number
  readonly barHeightPx: number
  readonly barBottomGapPx: number
  readonly barSpaceReservedPx: number
  readonly panelOpenHeightPx: number | null
  readonly pinnedTargetAboveBar: boolean | null
  readonly verifiedTapKindId: string | null
  readonly verifiedNoteId: string | null
  readonly onStateVisiblePx: number | null
  readonly tapRevealVisiblePx: number | null
  readonly dismissVerified: MarginNotesPhoneDismissVerification
  readonly typography: MarginNotesPhoneTypographyMeasurement
}

/** Options for {@link assertMarginNotesTapTargets}. */
export interface MarginNotesTapTargetsOptions extends MarginNotesCheckRecordingOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Minimum accessible touch target width and height in pixels (defaults to `44`). */
  readonly minSizePx?: number
  /** Optional extra CSS selectors (for example site navigation controls) checked against `minSizePx` in the same pass. */
  readonly extraSelectors?: readonly string[]
}

/** Measured touch target dimensions for one visible control. */
export interface MarginNotesTapTargetMeasurement {
  readonly label: string
  readonly widthPx: number
  readonly heightPx: number
}

/** Measurements returned by {@link assertMarginNotesTapTargets}. */
export interface MarginNotesTapTargetsResult {
  readonly viewportWidth: number
  readonly placement: 'desktop' | 'phone'
  readonly checkedCount: number
  readonly minWidthPx: number
  readonly minHeightPx: number
  readonly controls: readonly MarginNotesTapTargetMeasurement[]
}

/** Options for {@link assertMarginNotesPlainDocument}. */
export interface MarginNotesPlainDocumentOptions extends MarginNotesCheckRecordingOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Maximum allowed horizontal page overflow in pixels (defaults to `1`). */
  readonly maxHorizontalOverflowPx?: number
}

/** Measurements returned by {@link assertMarginNotesPlainDocument}. */
export interface MarginNotesPlainDocumentResult {
  readonly viewportWidth: number
  readonly rootWidthPx: number
  readonly centeredOffsetPx: number
  readonly measure: string
  readonly proseFontSizePx: number
  readonly proseLineHeightPx: number
  readonly proseFontFamily: string
  readonly gutterCount: number
  readonly switchCount: number
  readonly barCount: number
  readonly noteCount: number
  readonly horizontalOverflowPx: number
}

/** Throws an error with `message` when `condition` is falsy. */
function assertCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message)
  }
}

/** Rounds a finite numeric measurement to one decimal place. */
function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** Rounds a finite numeric ratio to two decimal places. */
function round2(value: number): number {
  return Math.round(value * 100) / 100
}

/** Normalizes a computed CSS `font-family` string for stable comparison. */
function normalizeFontFamily(raw: string): string {
  return raw.replace(/\s+/g, ' ').replace(/["']/g, '').trim().toLowerCase()
}

const DEFAULT_TRANSITION_TIMEOUT_MS = 1_500
const DEFAULT_POLL_INTERVAL_MS = 25

/** Waits two browser animation frames so synchronous layout and IntersectionObserver callbacks flush. */
async function waitForAnimationFrames(page: MarginNotesPageLike): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        } else {
          resolve()
        }
      }),
  )
}

/**
 * Polls `read()` until `predicate(latest)` returns `true` or `timeoutMs` elapses,
 * returning the final observed snapshot for authoritative assertion reporting.
 */
async function pollUntil<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  options?: { readonly timeoutMs?: number; readonly intervalMs?: number },
): Promise<T> {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TRANSITION_TIMEOUT_MS
  const intervalMs = options?.intervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const deadline = Date.now() + Math.max(0, timeoutMs)
  let latest = await read()
  while (!predicate(latest) && Date.now() < deadline) {
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(intervalMs, remaining))
    })
    latest = await read()
  }
  return latest
}

/** Whether `checkId` carries an explicit CHECK number or stable manifest identifier (`chk-<hex>`). */
function isExplicitMarginNotesCheckRef(checkId: string): boolean {
  const trimmed = checkId.trim()
  if (!trimmed) return false
  return (
    /^(?:CHECK\s*#?\s*|#)?[1-9]\d*(?:\s*[[(]\s*(?:chk-[a-f0-9]{8,16}|[a-f0-9]{16})\s*[\])])?$/i.test(
      trimmed,
    ) || /^[[(]?\s*(?:chk-[a-f0-9]{8,16}|[a-f0-9]{16})\s*[\])]?$/i.test(trimmed)
  )
}

/** Normalizes one or more explicit check ID inputs, falling back to `defaultCheckId` when omitted. */
function resolveMarginNotesCheckIds(
  primary: MarginNotesCheckIdInput | undefined,
  alias: MarginNotesCheckIdInput | undefined,
  defaultCheckId: string,
): { readonly ids: readonly string[]; readonly explicit: boolean } {
  const out: string[] = []
  for (const input of [primary, alias]) {
    if (!input) continue
    const items = typeof input === 'string' ? [input] : input
    for (const raw of items) {
      const trimmed = raw.trim()
      if (trimmed && !out.includes(trimmed)) out.push(trimmed)
    }
  }
  if (out.length > 0) return { ids: out, explicit: true }
  return { ids: [defaultCheckId], explicit: false }
}

/** Records one assertion result under every resolved check ID when `testInfo` or explicit `checkId` is supplied. */
function recordOptionalHelperMeasurements(
  options: MarginNotesCheckRecordingOptions,
  defaultCheckId: string,
  result: MarginNotesAssertionResult,
): void {
  if (!options.testInfo && !options.checkId) return
  const resolved = resolveMarginNotesCheckIds(options.checkId, undefined, defaultCheckId)
  const shouldEmitStdout = options.emitStdout ?? resolved.explicit
  for (const id of resolved.ids) {
    recordMarginNotesMeasurement(options.testInfo, id, result, undefined, {
      emitStdout: shouldEmitStdout,
    })
  }
}

/** Taps a control when touch is enabled and falls back to click otherwise. */
async function activateControl(locator: MarginNotesLocatorLike, preferTap: boolean): Promise<void> {
  if (preferTap && typeof locator.tap === 'function') {
    try {
      await locator.tap()
      return
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      if (!/hasTouch|touch/i.test(msg)) throw error
    }
  }
  await locator.click()
}

/**
 * Verifies desktop (`>= 768px`) geometry, typography, and placement: prose/gutter widths,
 * unclipped sticky notes, target alignment, zero note/prose overlap, prose-vs-note font scale,
 * distinct kind accents, and zero horizontal overflow.
 *
 * @param page - Playwright `Page` (or compatible test page).
 * @param options - Optional selector, typography, and geometry tolerances.
 * @returns Desktop geometry, typography, and placement summary.
 */
export async function assertMarginNotesDesktopGeometry(
  page: MarginNotesPageLike,
  options: MarginNotesDesktopGeometryOptions = {},
): Promise<MarginNotesDesktopGeometryResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const maxAlignmentDriftPx = options.maxAlignmentDriftPx ?? 4
  const minProseWidthPx = options.minProseWidthPx ?? 240
  const minGutterWidthPx = options.minGutterWidthPx ?? 120
  const minCheckedNoteCount = options.minCheckedNoteCount ?? 0
  const maxHorizontalOverflowPx = options.maxHorizontalOverflowPx ?? 1
  const minNoteFontSizePx = options.minNoteFontSizePx ?? 11
  const requireNotesSmallerThanProse = options.requireNotesSmallerThanProse ?? true
  const requireDistinctKindAccents = options.requireDistinctKindAccents ?? true
  const requireSameNoteFontFamily = options.requireSameNoteFontFamily ?? false
  const requireDistinctNoteFontFamily = options.requireDistinctNoteFontFamily ?? false

  const data = await page.evaluate(
    async (arg: { rootSelector: string }) => {
      if (typeof requestAnimationFrame === 'function') {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        )
      }
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      if (!root) return { found: false as const }

      const resolveStickyTopPx = (el: HTMLElement): number => {
        const raw =
          getComputedStyle(el).getPropertyValue('--mn-sticky-top').trim() ||
          el.style.getPropertyValue('--mn-sticky-top').trim()
        if (!raw || raw === '0') return 0
        let px: number | null = null
        if (/^-?\d+(?:\.\d+)?px$/.test(raw)) {
          px = parseFloat(raw)
        } else {
          const base = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
          if (/^-?\d+(?:\.\d+)?rem$/.test(raw)) {
            px = parseFloat(raw) * base
          } else if (typeof document.createElement === 'function' && el.isConnected) {
            const probe = document.createElement('div')
            probe.setAttribute('aria-hidden', 'true')
            probe.style.position = 'fixed'
            probe.style.top = 'var(--mn-sticky-top,0px)'
            probe.style.left = '0'
            probe.style.width = '0'
            probe.style.height = '0'
            probe.style.visibility = 'hidden'
            probe.style.pointerEvents = 'none'
            el.appendChild(probe)
            try {
              const computedTop = getComputedStyle(probe).top.trim()
              if (/^-?\d+(?:\.\d+)?px$/.test(computedTop)) {
                px = parseFloat(computedTop)
              } else {
                const rectTop = probe.getBoundingClientRect().top
                probe.style.top = '0px'
                const delta = rectTop - probe.getBoundingClientRect().top
                if (Number.isFinite(delta) && delta !== 0) px = delta
              }
            } finally {
              probe.remove()
            }
          }
        }
        if (px === null || !Number.isFinite(px) || px <= 0) return 0
        return Math.min(px, window.innerHeight * 0.45)
      }

      const rootId = root.id || 'margin-notes'
      const bar = root.querySelector<HTMLElement>('[data-mn-bar]')
      const side = document.querySelector<HTMLElement>(
        `[data-mn-switches="side"][data-mn-for=${JSON.stringify(rootId)}]`,
      )
      const alignMode = root.getAttribute('data-mn-align') ?? 'row'
      const collisionMode = root.getAttribute('data-mn-collision') ?? 'space-targets'
      const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-mn-row]'))

      const proseSample =
        root.querySelector<HTMLElement>('[data-mn-prose] p') ??
        root.querySelector<HTMLElement>('[data-mn-prose] [data-mn-block]') ??
        root
      const proseStyle = getComputedStyle(proseSample)
      const proseFontSizePx = parseFloat(proseStyle.fontSize) || 0
      const proseLineHeightRaw = parseFloat(proseStyle.lineHeight)
      const proseLineHeightPx = Number.isFinite(proseLineHeightRaw)
        ? proseLineHeightRaw
        : proseFontSizePx * 1.6
      const proseFontFamily = proseStyle.fontFamily || ''

      let proseWidthPx = 0
      let gutterWidthPx = 0
      let gutterSide: 'right' | 'left' | 'none' = 'none'
      let gutterGapPx: number | null = null
      let minNoteGapPx: number | null = null
      let stickyChecked = false
      const blockingAncestors: string[] = []
      const rowDisplayValues: string[] = []
      const stickyPositions: string[] = []
      const noteOverlaps: string[] = []
      const proseOverlaps: string[] = []
      const clippedNotes: string[] = []
      const alignmentDrifts: Array<{ noteId: string; drift: number }> = []
      const visibleNoteStyles: Array<{
        noteId: string
        kindId: string
        fontSizePx: number
        fontFamily: string
        accentColor: string
      }> = []
      let checkedNoteCount = 0

      const isHiddenOrIgnored = (el: HTMLElement, ancestorStop?: HTMLElement | null): boolean => {
        if (el.hasAttribute('data-mn-mark') || el.hasAttribute('data-mn-pin')) return true
        const molId = el.getAttribute('data-mol-id')
        if (molId?.startsWith('margin-notes-mark-') || molId?.startsWith('margin-notes-pin-')) {
          return true
        }
        if (el.style.position === 'absolute') return true
        let cur: HTMLElement | null = el
        while (cur && cur !== ancestorStop && cur !== root) {
          if (cur.hidden || cur.hasAttribute('hidden')) return true
          if (cur.getAttribute('aria-hidden') === 'true') return true
          const cs = getComputedStyle(cur)
          if (cs.display === 'none' || cs.visibility === 'hidden') return true
          if (!ancestorStop) break
          cur = cur.parentElement
        }
        return false
      }

      const unwrapTarget = (el: HTMLElement): HTMLElement => {
        let cur: HTMLElement = el
        const pickFirstChild = (parent: HTMLElement): HTMLElement | null => {
          for (const node of Array.from(parent.childNodes)) {
            if (node.nodeType === 3) {
              if ((node.nodeValue ?? '').trim().length > 0) return null
              continue
            }
            if (node.nodeType === 1) {
              const child = node as HTMLElement
              if (isHiddenOrIgnored(child)) continue
              return child
            }
          }
          return null
        }
        if (cur.hasAttribute('data-mn-block')) {
          const inner = pickFirstChild(cur)
          if (inner) cur = inner
        }
        for (let depth = 0; depth < 16; depth += 1) {
          const tag = cur.tagName.toUpperCase()
          if (tag !== 'DIV' && tag !== 'SPAN') break
          const inner = pickFirstChild(cur)
          if (!inner) break
          cur = inner
        }
        return cur
      }

      const parseGapPx = (raw: string | undefined, base: number): number | null => {
        const token = (raw ?? '').trim().split(/\s+/)[0] ?? ''
        if (!token || token === 'normal') return null
        if (token === '0') return 0
        if (token.endsWith('px')) {
          const n = parseFloat(token)
          return Number.isFinite(n) && n >= 0 ? n : null
        }
        if (token.endsWith('rem')) {
          const n = parseFloat(token)
          return Number.isFinite(n) && n >= 0 ? n * base : null
        }
        return null
      }

      const rootFontSize = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      const resolvedReadingLineTopPx = resolveStickyTopPx(root)

      for (const row of rows) {
        const prose = row.querySelector<HTMLElement>('[data-mn-prose]')
        const gutter = row.querySelector<HTMLElement>('[data-mn-gutter]')
        const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')
        if (!prose || !gutter || !sticky) continue

        rowDisplayValues.push(getComputedStyle(row).display)
        const proseRect = prose.getBoundingClientRect()
        const gutterRect = gutter.getBoundingClientRect()
        const stickyRect = sticky.getBoundingClientRect()
        const stickyStyle = getComputedStyle(sticky)
        if (proseRect.width > proseWidthPx) proseWidthPx = proseRect.width
        if (gutterRect.width > gutterWidthPx) gutterWidthPx = gutterRect.width
        if (gutterRect.width > 0 && proseRect.width > 0) {
          if (gutterRect.left >= proseRect.right - 1) {
            gutterSide = 'right'
            const gap = gutterRect.left - proseRect.right
            gutterGapPx = gutterGapPx === null ? gap : Math.min(gutterGapPx, gap)
          } else if (proseRect.left >= gutterRect.right - 1) {
            gutterSide = 'left'
            const gap = proseRect.left - gutterRect.right
            gutterGapPx = gutterGapPx === null ? gap : Math.min(gutterGapPx, gap)
          }
        }

        if (!stickyChecked) {
          stickyChecked = true
          stickyPositions.push(stickyStyle.position)
          let cur = sticky.parentElement
          while (cur && cur !== document.documentElement) {
            const ovY = getComputedStyle(cur).overflowY
            if (ovY === 'hidden' || ovY === 'auto' || ovY === 'scroll') {
              blockingAncestors.push(`${cur.tagName.toLowerCase()}(overflow-y:${ovY})`)
            }
            cur = cur.parentElement
          }
        }

        const visibleNotes = Array.from(
          sticky.querySelectorAll<HTMLElement>('[data-mn-note]:not([hidden])'),
        )
        if (visibleNotes.length === 0) continue

        const rowTargets = Array.from(
          row.querySelectorAll<HTMLElement>(
            '[data-mn-target][data-mn-notes], [data-mn-block][data-mn-notes]',
          ),
        )
        const firstBlock = row.querySelector<HTMLElement>('[data-mn-block]')
        const findFirstTarget = (noteId: string): HTMLElement | null => {
          const matches = rowTargets.filter((el) =>
            (el.getAttribute('data-mn-notes') ?? '').trim().split(/\s+/).includes(noteId),
          )
          const matched = matches.find((el) => !isHiddenOrIgnored(el, row))
          if (matched) {
            if (matched.hasAttribute('data-mn-block')) {
              const innerMatches = Array.from(
                matched.querySelectorAll<HTMLElement>('[data-mn-target][data-mn-notes]'),
              ).filter((el) =>
                (el.getAttribute('data-mn-notes') ?? '').trim().split(/\s+/).includes(noteId),
              )
              const innerTarget = innerMatches.find((el) => !isHiddenOrIgnored(el, matched))
              if (innerTarget) return unwrapTarget(innerTarget)
            }
            return unwrapTarget(matched)
          }
          if (firstBlock && !isHiddenOrIgnored(firstBlock, row)) return unwrapTarget(firstBlock)
          return matches[0] ? unwrapTarget(matches[0]) : null
        }

        const cssGap =
          parseGapPx(stickyStyle.rowGap, rootFontSize) ?? parseGapPx(stickyStyle.gap, rootFontSize)
        const minGap = cssGap !== null && cssGap > 0 ? cssGap : 12
        const stickyCssTop = parseGapPx(stickyStyle.top, rootFontSize)
        const stickyTopThreshold = stickyCssTop ?? resolvedReadingLineTopPx
        const stickyShift = stickyRect.top - gutterRect.top
        const rowStickyStuck = stickyShift > 0.5

        const noteBoxes = visibleNotes.map((note) => ({
          id: note.getAttribute('data-mn-note') ?? '',
          kindId: note.getAttribute('data-mn-kind') ?? '',
          note,
          rect: note.getBoundingClientRect(),
          marginBottom: parseGapPx(getComputedStyle(note).marginBottom, rootFontSize) ?? 0,
        }))

        const seenTargets: Array<{ el: HTMLElement; top: number }> = []
        for (let i = 0; i < noteBoxes.length; i += 1) {
          const cur = noteBoxes[i]!
          checkedNoteCount += 1

          const noteStyle = getComputedStyle(cur.note)
          const labelEl = cur.note.querySelector<HTMLElement>('[data-mn-note-label]')
          const beforeBg = getComputedStyle(cur.note, '::before').backgroundColor
          const accentColor =
            (labelEl ? getComputedStyle(labelEl).color.trim() : '') ||
            (beforeBg && beforeBg !== 'rgba(0, 0, 0, 0)' && beforeBg !== 'transparent'
              ? beforeBg.trim()
              : '') ||
            noteStyle.getPropertyValue('--mn-note-accent').trim()
          visibleNoteStyles.push({
            noteId: cur.id,
            kindId: cur.kindId,
            fontSizePx: parseFloat(noteStyle.fontSize) || 0,
            fontFamily: noteStyle.fontFamily || '',
            accentColor,
          })

          if (cur.note.scrollHeight > cur.note.clientHeight + 2) {
            clippedNotes.push(cur.id)
          }
          // Check horizontal separation from prose column (works for LTR and RTL).
          const horizOverlap =
            Math.min(proseRect.right, cur.rect.right) - Math.max(proseRect.left, cur.rect.left)
          if (horizOverlap > 1) {
            proseOverlaps.push(`${cur.id}(${Math.round(horizOverlap)}px)`)
          }
          if (i > 0) {
            const prev = noteBoxes[i - 1]!
            const gap = cur.rect.top - prev.rect.bottom
            minNoteGapPx = minNoteGapPx === null ? gap : Math.min(minNoteGapPx, gap)
            if (prev.rect.bottom > cur.rect.top + 0.5) {
              noteOverlaps.push(
                `${prev.id}/${cur.id}(${Math.round(prev.rect.bottom - cur.rect.top)}px)`,
              )
            }
          }

          if (alignMode === 'first-target' && collisionMode !== 'stack') {
            const target = findFirstTarget(cur.id)
            if (target) {
              const targetTop = target.getBoundingClientRect().top
              const sharesSeenStart = seenTargets.some(
                (seen) =>
                  seen.el === target ||
                  ((seen.el.contains(target) || target.contains(seen.el)) &&
                    Math.abs(targetTop - seen.top) <= 1),
              )
              if (!sharesSeenStart) {
                seenTargets.push({ el: target, top: targetTop })
                if (!rowStickyStuck) {
                  const drift = Math.abs(cur.rect.top - targetTop)
                  alignmentDrifts.push({ noteId: cur.id, drift })
                } else if (i === 0) {
                  const gutterDrift = Math.abs(gutterRect.top - targetTop)
                  const expectedStickyTop = Math.max(
                    gutterRect.top,
                    Math.min(stickyTopThreshold, gutterRect.bottom - stickyRect.height),
                  )
                  const stickyDrift = Math.abs(cur.rect.top - expectedStickyTop)
                  alignmentDrifts.push({
                    noteId: cur.id,
                    drift: Math.max(gutterDrift, stickyDrift),
                  })
                } else {
                  const prev = noteBoxes[i - 1]!
                  const stackFloor = prev.rect.bottom + prev.marginBottom + minGap
                  const expectedTop = targetTop >= stackFloor - 1 ? targetTop : stackFloor
                  alignmentDrifts.push({
                    noteId: cur.id,
                    drift: Math.abs(cur.rect.top - expectedTop),
                  })
                }
              }
            }
          } else if (alignMode === 'row' && i === 0 && firstBlock) {
            const target = unwrapTarget(firstBlock)
            const targetTop = target.getBoundingClientRect().top
            if (!rowStickyStuck) {
              alignmentDrifts.push({ noteId: cur.id, drift: Math.abs(cur.rect.top - targetTop) })
            } else {
              const gutterDrift = Math.abs(gutterRect.top - targetTop)
              const expectedStickyTop = Math.max(
                gutterRect.top,
                Math.min(stickyTopThreshold, gutterRect.bottom - stickyRect.height),
              )
              const stickyDrift = Math.abs(cur.rect.top - expectedStickyTop)
              alignmentDrifts.push({
                noteId: cur.id,
                drift: Math.max(gutterDrift, stickyDrift),
              })
            }
          }
        }
      }

      const activeKinds = (root.getAttribute('data-mn-kinds') ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
      return {
        found: true as const,
        viewportWidth: window.innerWidth,
        alignMode,
        collisionMode,
        rowCount: rows.length,
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        attached: root.hasAttribute('data-mn-attached'),
        barHidden: !bar || getComputedStyle(bar).display === 'none',
        sideVisible: side ? getComputedStyle(side).display !== 'none' : activeKinds.length === 0,
        proseWidthPx: Math.round(proseWidthPx),
        gutterWidthPx: Math.round(gutterWidthPx),
        gutterSide,
        gutterGapPx: gutterGapPx === null ? null : Math.round(gutterGapPx * 10) / 10,
        readingLineTopPx: Math.round(resolveStickyTopPx(root) * 10) / 10,
        spacedTargetCount: root.querySelectorAll('[data-mn-target-spaced]').length,
        minNoteGapPx: minNoteGapPx === null ? null : Math.round(minNoteGapPx * 10) / 10,
        proseFontSizePx: Math.round(proseFontSizePx * 10) / 10,
        proseLineHeightPx: Math.round(proseLineHeightPx * 10) / 10,
        proseFontFamily,
        visibleNoteStyles,
        rowDisplayValues,
        stickyPositions,
        blockingAncestors,
        noteOverlaps,
        proseOverlaps,
        clippedNotes,
        alignmentDrifts,
        checkedNoteCount,
        horizontalOverflowPx: Math.round(document.documentElement.scrollWidth - window.innerWidth),
      }
    },
    { rootSelector },
  )

  assertCondition(data.found, `Margin-notes root "${rootSelector}" was not found on the page`)
  assertCondition(
    data.viewportWidth >= 768,
    `Expected desktop viewport (>= 768px), got ${data.viewportWidth}px`,
  )
  assertCondition(data.hasNotes, `Expected "${rootSelector}" to have data-mn-has-notes`)
  assertCondition(data.attached, `Expected "${rootSelector}" to have data-mn-attached`)
  assertCondition(data.barHidden, 'Expected mobile [data-mn-bar] to be hidden on desktop')
  assertCondition(data.sideVisible, 'Expected desktop [data-mn-switches="side"] to be visible')
  assertCondition(
    data.rowDisplayValues.length > 0 && data.rowDisplayValues.every((d) => d === 'grid'),
    `Expected all desktop [data-mn-row] elements to use display: grid, got ${JSON.stringify(data.rowDisplayValues)}`,
  )
  assertCondition(
    data.stickyPositions.every((p) => p === 'sticky'),
    `Expected desktop [data-mn-sticky] to use position: sticky, got ${JSON.stringify(data.stickyPositions)}`,
  )
  assertCondition(
    data.blockingAncestors.length === 0,
    `Sticky gutter blocked by overflow-y ancestor(s): ${data.blockingAncestors.join(', ')}`,
  )
  assertCondition(
    data.proseWidthPx >= minProseWidthPx,
    `Expected desktop prose width >= ${minProseWidthPx}px, got ${data.proseWidthPx}px`,
  )
  assertCondition(
    data.gutterWidthPx >= minGutterWidthPx,
    `Expected desktop gutter width >= ${minGutterWidthPx}px, got ${data.gutterWidthPx}px`,
  )
  assertCondition(
    data.proseOverlaps.length === 0,
    `Desktop notes overlap prose column: ${data.proseOverlaps.join(', ')}`,
  )
  assertCondition(
    data.noteOverlaps.length === 0,
    `Desktop sticky notes overlap vertically: ${data.noteOverlaps.join(', ')}`,
  )
  assertCondition(
    data.clippedNotes.length === 0,
    `Desktop notes clip text vertically: ${data.clippedNotes.join(', ')}`,
  )
  assertCondition(
    data.checkedNoteCount >= minCheckedNoteCount,
    `Expected at least ${minCheckedNoteCount} visible desktop note(s), found ${data.checkedNoteCount}`,
  )

  let worstDrift = 0
  for (const item of data.alignmentDrifts) {
    if (item.drift > worstDrift) worstDrift = item.drift
    assertCondition(
      item.drift <= maxAlignmentDriftPx,
      `Note "${item.noteId}" drifted ${Math.round(item.drift)}px from its target (max ${maxAlignmentDriftPx}px)`,
    )
  }

  assertCondition(
    data.horizontalOverflowPx <= maxHorizontalOverflowPx,
    `Unexpected desktop horizontal overflow: ${data.horizontalOverflowPx}px (max ${maxHorizontalOverflowPx}px)`,
  )

  const noteStyles = data.visibleNoteStyles ?? []
  const kindBuckets = new Map<
    string,
    { count: number; fontSizePx: number; fontFamily: string; accentColor: string }
  >()
  for (const item of noteStyles) {
    const existing = kindBuckets.get(item.kindId)
    if (existing) {
      existing.count += 1
    } else {
      kindBuckets.set(item.kindId, {
        count: 1,
        fontSizePx: round1(item.fontSizePx),
        fontFamily: item.fontFamily,
        accentColor: item.accentColor,
      })
    }
  }
  const kindStyles: MarginNotesKindStyleMeasurement[] = Array.from(kindBuckets.entries()).map(
    ([kindId, info]) => ({
      kindId,
      count: info.count,
      fontSizePx: info.fontSizePx,
      fontFamily: info.fontFamily,
      accentColor: info.accentColor,
    }),
  )

  const proseFontSizePx = data.proseFontSizePx ?? 0
  const proseLineHeightPx = data.proseLineHeightPx ?? 0
  const proseFontFamily = data.proseFontFamily ?? ''
  const normProseFont = normalizeFontFamily(proseFontFamily)

  const noteFontSizePx = noteStyles.length > 0 ? round1(noteStyles[0]!.fontSizePx) : null
  const noteFontFamily = noteStyles.length > 0 ? noteStyles[0]!.fontFamily : null
  const noteScaleRatio =
    noteFontSizePx !== null && proseFontSizePx > 0 ? round2(noteFontSizePx / proseFontSizePx) : null
  const notesSmallerThanProse =
    noteStyles.length === 0 ||
    (proseFontSizePx > 0 && noteStyles.every((s) => s.fontSizePx < proseFontSizePx - 0.1))
  const notesShareProseFontFamily =
    noteStyles.length === 0 ||
    noteStyles.every((s) => normalizeFontFamily(s.fontFamily) === normProseFont)
  const uniformKindNoteSize =
    kindStyles.length <= 1 ||
    kindStyles.every((k) => Math.abs(k.fontSizePx - kindStyles[0]!.fontSizePx) <= 0.5)
  const resolvedKindAccents = kindStyles.map((k) => k.accentColor.toLowerCase()).filter(Boolean)
  const distinctKindAccents =
    kindStyles.length <= 1 ||
    (resolvedKindAccents.length === kindStyles.length &&
      new Set(resolvedKindAccents).size === kindStyles.length)

  if (noteStyles.length > 0) {
    for (const item of noteStyles) {
      assertCondition(
        item.fontSizePx >= minNoteFontSizePx,
        `Desktop note "${item.noteId}" font size ${round1(item.fontSizePx)}px is below minimum ${minNoteFontSizePx}px`,
      )
    }
    if (requireNotesSmallerThanProse && proseFontSizePx > 0) {
      assertCondition(
        notesSmallerThanProse,
        `Expected desktop notes (${String(noteFontSizePx)}px) to render smaller than prose (${proseFontSizePx}px)`,
      )
    }
    if (requireDistinctKindAccents && kindStyles.length >= 2) {
      assertCondition(
        distinctKindAccents,
        `Expected distinct accent colors across visible note kinds, got ${JSON.stringify(
          kindStyles.map((k) => ({ kindId: k.kindId, accentColor: k.accentColor })),
        )}`,
      )
    }
    if (requireSameNoteFontFamily) {
      assertCondition(
        notesShareProseFontFamily,
        `Expected desktop notes (${String(noteFontFamily)}) to share prose font family (${proseFontFamily})`,
      )
    }
    if (requireDistinctNoteFontFamily) {
      assertCondition(
        !notesShareProseFontFamily,
        `Expected desktop notes (${String(noteFontFamily)}) to use a distinct font family from prose (${proseFontFamily})`,
      )
    }
  }

  const readingLineTopPx = data.readingLineTopPx ?? 0
  const hoverFocus = options.verifyHoverFocus
    ? await assertMarginNotesHoverFocus(page, {
        rootSelector,
        ...(options.hoverFocusCheckId
          ? {
              testInfo: options.testInfo,
              checkId: options.hoverFocusCheckId,
              emitStdout: options.emitStdout,
            }
          : {}),
      })
    : undefined

  const result: MarginNotesDesktopGeometryResult = {
    viewportWidth: data.viewportWidth,
    proseWidthPx: data.proseWidthPx,
    gutterWidthPx: data.gutterWidthPx,
    rowCount: data.rowCount,
    alignMode: data.alignMode,
    collisionMode: data.collisionMode,
    checkedNoteCount: data.checkedNoteCount,
    readingLineTopPx,
    maxAlignmentDriftPx: Math.round(worstDrift),
    alignmentDrifts: data.alignmentDrifts.map((item) => ({
      noteId: item.noteId,
      driftPx: round1(item.drift),
    })),
    noteOverlapCount: data.noteOverlaps.length,
    proseOverlapCount: data.proseOverlaps.length,
    clippedNoteCount: data.clippedNotes.length,
    horizontalOverflowPx: data.horizontalOverflowPx,
    typography: {
      proseFontSizePx,
      proseLineHeightPx,
      proseFontFamily,
      noteFontSizePx,
      noteFontFamily,
      noteScaleRatio,
      notesSmallerThanProse,
      notesShareProseFontFamily,
      uniformKindNoteSize,
      distinctKindAccents,
      kindStyles,
    },
    placement: {
      gutterSide: data.gutterSide ?? 'none',
      gutterGapPx: data.gutterGapPx ?? null,
      stickyTopPx: readingLineTopPx,
      sideSwitchesVisible: data.sideVisible,
      barHidden: data.barHidden,
      spacedTargetCount: data.spacedTargetCount ?? 0,
      minNoteGapPx: data.minNoteGapPx ?? null,
    },
    ...(hoverFocus ? { hoverFocus } : {}),
  }
  recordOptionalHelperMeasurements(options, 'margin-notes-desktop-geometry', result)
  return result
}

/**
 * Verifies desktop two-way hover and focus coupling: target hover/focus sets `[data-mn-emphasis]`
 * on its gutter note, note hover/focus sets `[data-mn-tint]` and `--mn-tint-color` on its target,
 * pointer and focus states track independently, and blur clears both.
 *
 * @param page - Playwright `Page` (or compatible test page).
 * @param options - Optional root selector, note id, or target selector.
 * @returns Verification summary for hover/focus transitions.
 */
export async function assertMarginNotesHoverFocus(
  page: MarginNotesPageLike,
  options: MarginNotesHoverFocusOptions = {},
): Promise<MarginNotesHoverFocusResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'

  const located = await page.evaluate(
    (arg: { rootSelector: string; noteId?: string; targetSelector?: string }) => {
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      if (!root) return { found: false as const }
      const visibleNotes = Array.from(
        root.querySelectorAll<HTMLElement>('[data-mn-sticky] [data-mn-note]:not([hidden])'),
      )
      const candidates = arg.noteId
        ? visibleNotes.filter((n) => n.getAttribute('data-mn-note') === arg.noteId)
        : visibleNotes
      const targets = arg.targetSelector
        ? Array.from(root.querySelectorAll<HTMLElement>(arg.targetSelector))
        : Array.from(
            root.querySelectorAll<HTMLElement>(
              '[data-mn-target][data-mn-notes], [data-mn-block][data-mn-notes]',
            ),
          )
      let matchedNoteId: string | null = null
      let matchedKindId = ''
      let resolvedTargetSelector: string | null = arg.targetSelector ?? null
      let neutralPoint = { x: 0, y: 0 }

      for (const note of candidates) {
        const id = note.getAttribute('data-mn-note') ?? ''
        if (!id) continue
        const target = targets.find((el) =>
          (el.getAttribute('data-mn-notes') ?? '').trim().split(/\s+/).includes(id),
        )
        if (!target) continue
        matchedNoteId = id
        matchedKindId = note.getAttribute('data-mn-kind') ?? ''
        if (!resolvedTargetSelector) {
          const blockId = target.getAttribute('data-mn-block')
          resolvedTargetSelector = blockId
            ? `[data-mn-block=${JSON.stringify(blockId)}]`
            : target.id
              ? `[id=${JSON.stringify(target.id)}]`
              : `[data-mn-target][data-mn-notes~=${JSON.stringify(id)}], [data-mn-block][data-mn-notes~=${JSON.stringify(id)}]`
        }
        const tRect = target.getBoundingClientRect()
        const nRect = note.getBoundingClientRect()
        const hits = (x: number, y: number): boolean =>
          (x >= tRect.left && x <= tRect.right && y >= tRect.top && y <= tRect.bottom) ||
          (x >= nRect.left && x <= nRect.right && y >= nRect.top && y <= nRect.bottom)
        const probes = [
          { x: 0, y: 0 },
          { x: Math.max(0, window.innerWidth - 2), y: 0 },
          { x: 0, y: Math.max(0, window.innerHeight - 2) },
          { x: Math.max(0, window.innerWidth - 2), y: Math.max(0, window.innerHeight - 2) },
        ]
        neutralPoint = probes.find((pt) => !hits(pt.x, pt.y)) ?? { x: 0, y: 0 }
        break
      }

      return {
        found: true as const,
        viewportWidth: window.innerWidth,
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        attached: root.hasAttribute('data-mn-attached'),
        noteId: matchedNoteId,
        kindId: matchedKindId,
        targetSelector: resolvedTargetSelector,
        neutralPoint,
      }
    },
    {
      rootSelector,
      noteId: options.noteId,
      targetSelector: options.targetSelector,
    },
  )

  assertCondition(located.found, `Margin-notes root "${rootSelector}" was not found`)
  assertCondition(
    located.viewportWidth >= 768,
    `Expected desktop viewport (>= 768px) for hover/focus verification, got ${located.viewportWidth}px`,
  )
  assertCondition(
    located.hasNotes && located.attached,
    `Root "${rootSelector}" must have data-mn-has-notes and data-mn-attached`,
  )
  assertCondition(
    located.noteId && located.targetSelector,
    options.noteId
      ? `Visible gutter note "${options.noteId}" with a linked block/target was not found`
      : `No visible gutter note with a linked [data-mn-block] or [data-mn-target] was found under "${rootSelector}"`,
  )

  const noteId = located.noteId
  const targetSelector = located.targetSelector
  const noteSelector = `[data-mn-note=${JSON.stringify(noteId)}]`
  const root = page.locator(rootSelector).first()
  const targetLoc = root.locator(targetSelector).first()
  const noteLoc = root.locator(noteSelector).first()

  interface HoverFocusState {
    readonly noteEmphasized: boolean
    readonly blockTinted: boolean
    readonly tintColor: string
    readonly noteBackgroundColor?: string
    readonly noteBoxShadow?: string
    readonly targetBackgroundColor?: string
    readonly noteTransitioning?: boolean
    readonly targetTransitioning?: boolean
  }

  const readState = (): Promise<HoverFocusState> =>
    page.evaluate(
      (arg: { rootSelector: string; targetSelector: string; noteSelector: string }) => {
        const r = document.querySelector<HTMLElement>(arg.rootSelector)
        const target = r?.querySelector<HTMLElement>(arg.targetSelector)
        const note = r?.querySelector<HTMLElement>(arg.noteSelector)
        const hasRunningTransition = (el: HTMLElement | null | undefined): boolean => {
          if (!el || typeof el.getAnimations !== 'function') return false
          return el
            .getAnimations()
            .some((anim) => anim.playState === 'running' && 'transitionProperty' in anim)
        }
        const tintProp = target?.style.getPropertyValue('--mn-tint-color').trim() ?? ''
        const targetStyle = target ? getComputedStyle(target) : null
        const noteStyle = note ? getComputedStyle(note) : null
        const targetBackgroundColor = targetStyle ? targetStyle.backgroundColor.trim() : ''
        const noteBackgroundColor = noteStyle ? noteStyle.backgroundColor.trim() : ''
        const noteBoxShadow = noteStyle ? noteStyle.boxShadow.trim() : ''
        return {
          noteEmphasized: Boolean(note?.hasAttribute('data-mn-emphasis')),
          blockTinted: Boolean(target?.hasAttribute('data-mn-tint')),
          tintColor: tintProp || targetBackgroundColor,
          noteBackgroundColor,
          noteBoxShadow,
          targetBackgroundColor,
          noteTransitioning: hasRunningTransition(note),
          targetTransitioning: hasRunningTransition(target),
        }
      },
      { rootSelector, targetSelector, noteSelector },
    )

  const dispatchMouse = (selector: string, type: 'mouseenter' | 'mouseleave'): Promise<void> =>
    page.evaluate(
      (arg: { rootSelector: string; selector: string; type: string }) => {
        const r = document.querySelector<HTMLElement>(arg.rootSelector)
        const el = r?.querySelector<HTMLElement>(arg.selector)
        el?.dispatchEvent(new MouseEvent(arg.type, { bubbles: false }))
      },
      { rootSelector, selector, type },
    )

  const blurActive = (selector: string): Promise<void> =>
    page.evaluate(
      (arg: { rootSelector: string; selector: string }) => {
        const r = document.querySelector<HTMLElement>(arg.rootSelector)
        const el = r?.querySelector<HTMLElement>(arg.selector)
        el?.blur()
        if (document.activeElement instanceof HTMLElement) {
          document.activeElement.blur()
        }
      },
      { rootSelector, selector },
    )

  const focusEl = async (loc: MarginNotesLocatorLike, selector: string): Promise<void> => {
    if (typeof loc.focus === 'function') {
      await loc.focus()
    } else {
      await page.evaluate(
        (arg: { rootSelector: string; selector: string }) => {
          const r = document.querySelector<HTMLElement>(arg.rootSelector)
          const el = r?.querySelector<HTMLElement>(arg.selector)
          el?.focus()
        },
        { rootSelector, selector },
      )
    }
  }

  const hoverEl = async (loc: MarginNotesLocatorLike, selector: string): Promise<void> => {
    if (typeof loc.hover === 'function') {
      await loc.hover()
    } else {
      await dispatchMouse(selector, 'mouseenter')
    }
  }

  const movePointerAway = async (selector: string): Promise<void> => {
    if (page.mouse) {
      await page.mouse.move(located.neutralPoint.x, located.neutralPoint.y)
    }
    await dispatchMouse(selector, 'mouseleave')
  }

  const transitionTimeoutMs = options.transitionTimeoutMs ?? DEFAULT_TRANSITION_TIMEOUT_MS
  const requirePaintedStyles = options.requirePaintedStyles ?? true
  const isPaintedBg = (value: string | undefined): boolean =>
    Boolean(value && value !== 'rgba(0, 0, 0, 0)' && value !== 'transparent')

  // Capture resting baseline styles before triggering hover/focus interactions.
  const baseline = await readState()
  const hasPaintedStyles =
    baseline.noteBackgroundColor !== undefined || baseline.targetBackgroundColor !== undefined
  const baseNoteBg = baseline.noteBackgroundColor ?? ''
  const baseNoteShadow = baseline.noteBoxShadow ?? ''
  const baseTargetBg = baseline.targetBackgroundColor ?? ''
  const noteStyleChanged = (state: HoverFocusState): boolean =>
    (state.noteBackgroundColor ?? '') !== baseNoteBg ||
    (state.noteBoxShadow ?? '') !== baseNoteShadow
  const targetStyleChanged = (state: HoverFocusState): boolean =>
    (state.targetBackgroundColor ?? '') !== baseTargetBg && isPaintedBg(state.targetBackgroundColor)

  // 1. Target hover emphasizes its linked gutter note (attribute + painted computed style).
  await hoverEl(targetLoc, targetSelector)
  await waitForAnimationFrames(page)
  const afterBlockHover = await pollUntil(
    readState,
    (state) =>
      state.noteEmphasized &&
      (!hasPaintedStyles ||
        !requirePaintedStyles ||
        (!state.noteTransitioning && noteStyleChanged(state))),
    { timeoutMs: transitionTimeoutMs },
  )
  assertCondition(
    afterBlockHover.noteEmphasized,
    `Hovering target "${targetSelector}" did not set data-mn-emphasis on note "${noteId}"`,
  )
  if (hasPaintedStyles && requirePaintedStyles) {
    assertCondition(
      noteStyleChanged(afterBlockHover),
      `Hovering target "${targetSelector}" set data-mn-emphasis on note "${noteId}" but painted style did not change (bg="${afterBlockHover.noteBackgroundColor ?? ''}", shadow="${afterBlockHover.noteBoxShadow ?? ''}")`,
    )
  }

  // 2. Target keyboard focus keeps note emphasized even when pointer moves onto the gutter note,
  //    while hovering the gutter note independently tints the linked target (attribute + painted bg).
  await focusEl(targetLoc, targetSelector)
  await hoverEl(noteLoc, noteSelector)
  if (!page.mouse) {
    await dispatchMouse(targetSelector, 'mouseleave')
  }
  await waitForAnimationFrames(page)
  const afterBlockFocusAndNoteHover = await pollUntil(
    readState,
    (state) =>
      state.noteEmphasized &&
      state.blockTinted &&
      state.tintColor.length > 0 &&
      (!hasPaintedStyles ||
        !requirePaintedStyles ||
        (!state.noteTransitioning &&
          !state.targetTransitioning &&
          noteStyleChanged(state) &&
          targetStyleChanged(state))),
    { timeoutMs: transitionTimeoutMs },
  )
  assertCondition(
    afterBlockFocusAndNoteHover.noteEmphasized,
    `Focusing target "${targetSelector}" did not preserve data-mn-emphasis on note "${noteId}" after pointer left the target`,
  )
  assertCondition(
    afterBlockFocusAndNoteHover.blockTinted,
    `Hovering note "${noteId}" did not set data-mn-tint on target "${targetSelector}"`,
  )
  assertCondition(
    afterBlockFocusAndNoteHover.tintColor.length > 0,
    `Hovering note "${noteId}" did not apply --mn-tint-color on target "${targetSelector}"`,
  )
  if (hasPaintedStyles && requirePaintedStyles) {
    assertCondition(
      targetStyleChanged(afterBlockFocusAndNoteHover),
      `Hovering note "${noteId}" set data-mn-tint on target "${targetSelector}" but painted backgroundColor did not change (before="${baseTargetBg}", after="${afterBlockFocusAndNoteHover.targetBackgroundColor ?? ''}")`,
    )
  }

  // 3. Blurring the target clears note emphasis.
  if (typeof targetLoc.blur === 'function') {
    await targetLoc.blur()
  } else {
    await blurActive(targetSelector)
  }
  await waitForAnimationFrames(page)
  const afterBlockBlur = await pollUntil(readState, (state) => !state.noteEmphasized, {
    timeoutMs: transitionTimeoutMs,
  })
  assertCondition(
    !afterBlockBlur.noteEmphasized,
    `Blurring target "${targetSelector}" did not clear data-mn-emphasis on note "${noteId}"`,
  )

  // 4. Focusing the gutter note keeps the prose target tinted after pointer leaves the note.
  await focusEl(noteLoc, noteSelector)
  await movePointerAway(noteSelector)
  await waitForAnimationFrames(page)
  const afterNoteFocus = await pollUntil(
    readState,
    (state) =>
      state.blockTinted &&
      (!hasPaintedStyles ||
        !requirePaintedStyles ||
        (!state.targetTransitioning && targetStyleChanged(state))),
    { timeoutMs: transitionTimeoutMs },
  )
  assertCondition(
    afterNoteFocus.blockTinted,
    `Focusing note "${noteId}" did not preserve data-mn-tint on target "${targetSelector}" after pointer left the note`,
  )
  if (hasPaintedStyles && requirePaintedStyles) {
    assertCondition(
      targetStyleChanged(afterNoteFocus),
      `Focusing note "${noteId}" did not preserve painted backgroundColor on target "${targetSelector}" (before="${baseTargetBg}", after="${afterNoteFocus.targetBackgroundColor ?? ''}")`,
    )
  }

  // 5. Blurring the note clears all hover/focus emphasis and tint states cleanly and restores baseline styles.
  if (typeof noteLoc.blur === 'function') {
    await noteLoc.blur()
  } else {
    await blurActive(noteSelector)
  }
  await waitForAnimationFrames(page)
  const afterCleanup = await pollUntil(
    readState,
    (state) =>
      !state.noteEmphasized &&
      !state.blockTinted &&
      (!hasPaintedStyles ||
        !requirePaintedStyles ||
        (!state.noteTransitioning &&
          !state.targetTransitioning &&
          (state.noteBackgroundColor ?? '') === baseNoteBg &&
          (state.noteBoxShadow ?? '') === baseNoteShadow &&
          (state.targetBackgroundColor ?? '') === baseTargetBg)),
    { timeoutMs: transitionTimeoutMs },
  )
  const cleanedUp = !afterCleanup.noteEmphasized && !afterCleanup.blockTinted
  assertCondition(
    cleanedUp,
    `Expected hover/focus states to clear after blur for note "${noteId}" (emphasized=${String(afterCleanup.noteEmphasized)}, tinted=${String(afterCleanup.blockTinted)})`,
  )
  const restoredToBaseline =
    !hasPaintedStyles ||
    ((afterCleanup.noteBackgroundColor ?? '') === baseNoteBg &&
      (afterCleanup.noteBoxShadow ?? '') === baseNoteShadow &&
      (afterCleanup.targetBackgroundColor ?? '') === baseTargetBg)
  if (hasPaintedStyles && requirePaintedStyles) {
    assertCondition(
      restoredToBaseline,
      `Expected painted styles to restore to baseline after blur for note "${noteId}" (noteBg="${afterCleanup.noteBackgroundColor ?? ''}" vs "${baseNoteBg}", targetBg="${afterCleanup.targetBackgroundColor ?? ''}" vs "${baseTargetBg}")`,
    )
  }

  const paintedStyles: MarginNotesHoverFocusPaintedStyles | undefined = hasPaintedStyles
    ? {
        noteBackgroundBefore: baseNoteBg,
        noteBackgroundEmphasized: afterBlockHover.noteBackgroundColor ?? '',
        noteBoxShadowBefore: baseNoteShadow,
        noteBoxShadowEmphasized: afterBlockHover.noteBoxShadow ?? '',
        noteEmphasisChanged: noteStyleChanged(afterBlockHover),
        targetBackgroundBefore: baseTargetBg,
        targetBackgroundTinted: afterBlockFocusAndNoteHover.targetBackgroundColor ?? '',
        targetTintChanged: targetStyleChanged(afterBlockFocusAndNoteHover),
        restoredToBaseline,
      }
    : undefined

  const result: MarginNotesHoverFocusResult = {
    noteId,
    kindId: located.kindId,
    targetSelector,
    blockHoverEmphasizesNote: afterBlockHover.noteEmphasized,
    blockFocusEmphasizesNote: afterBlockFocusAndNoteHover.noteEmphasized,
    noteHoverTintsBlock: afterBlockFocusAndNoteHover.blockTinted,
    noteFocusTintsBlock: afterNoteFocus.blockTinted,
    tintColor: afterBlockFocusAndNoteHover.tintColor,
    cleanedUp,
    ...(paintedStyles ? { paintedStyles } : {}),
  }
  recordOptionalHelperMeasurements(options, 'margin-notes-desktop-hover-focus', result)
  return result
}

/**
 * Verifies a real `role="switch"` toggle for `kindId`: `aria-checked` stays
 * synchronized across desktop side and phone bar switches, and toggling ON/OFF
 * shows and hides that kind's notes cleanly.
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param kindId - Declared `MarginNoteKind.id` to toggle.
 * @param options - Optional root selector and restore toggle flag.
 * @returns Toggle verification summary.
 */
export async function assertMarginNotesSwitchToggle(
  page: MarginNotesPageLike,
  kindId: string,
  options: MarginNotesSwitchToggleOptions = {},
): Promise<MarginNotesSwitchToggleResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const restore = options.restore ?? true
  const transitionTimeoutMs = options.transitionTimeoutMs ?? DEFAULT_TRANSITION_TIMEOUT_MS

  interface SwitchInspection {
    readonly found: true
    readonly rootId: string
    readonly isPhone: boolean
    readonly hasNotes: boolean
    readonly attached: boolean
    readonly switchStates: Array<{
      readonly placement: string
      readonly role: string
      readonly checked: string | null
    }>
    readonly noteCount: number
    readonly visibleNotes: number
    readonly panelNotes: number
    readonly knobOffsetPx?: number | null
    readonly switchTransitioning?: boolean
  }

  const inspect = (): Promise<{ readonly found: false } | SwitchInspection> =>
    page.evaluate(
      (arg: { rootSelector: string; kindId: string }) => {
        const root = document.querySelector<HTMLElement>(arg.rootSelector)
        if (!root) return { found: false as const }
        const rootId = root.id || 'margin-notes'
        const isPhone = window.innerWidth < 768
        const activePlacement = isPhone ? 'bar' : 'side'
        const switches = Array.from(
          document.querySelectorAll<HTMLElement>(
            `[data-mn-switch][data-mn-kind=${JSON.stringify(arg.kindId)}][data-mn-for=${JSON.stringify(rootId)}]`,
          ),
        )
        const switchStates = switches.map((sw) => ({
          placement: sw.closest('[data-mn-switches]')?.getAttribute('data-mn-switches') ?? '',
          role: sw.getAttribute('role') ?? '',
          checked: sw.getAttribute('aria-checked'),
        }))
        const activeSwitchEl =
          switches.find(
            (sw) =>
              sw.closest('[data-mn-switches]')?.getAttribute('data-mn-switches') ===
              activePlacement,
          ) ?? switches[0]
        const trackEl = activeSwitchEl?.querySelector<HTMLElement>('[data-mn-track]') ?? null
        const knobEl = activeSwitchEl?.querySelector<HTMLElement>('[data-mn-knob]') ?? null
        const hasRunningTransition = (el: HTMLElement | null): boolean => {
          if (!el || typeof el.getAnimations !== 'function') return false
          return el
            .getAnimations()
            .some((anim) => anim.playState === 'running' && 'transitionProperty' in anim)
        }
        let knobOffsetPx: number | null = null
        if (trackEl && knobEl) {
          const trackRect = trackEl.getBoundingClientRect()
          const knobRect = knobEl.getBoundingClientRect()
          if (trackRect.width > 0 && knobRect.width > 0) {
            knobOffsetPx = Math.round((knobRect.left - trackRect.left) * 10) / 10
          }
        }
        const switchTransitioning = hasRunningTransition(knobEl) || hasRunningTransition(trackEl)
        const notes = Array.from(
          root.querySelectorAll<HTMLElement>(
            `[data-mn-note][data-mn-kind=${JSON.stringify(arg.kindId)}]`,
          ),
        )
        const visibleNotes = notes.filter((n) => !n.hidden).length
        const panel = root.querySelector<HTMLElement>('[data-mn-panel]')
        const panelNotes = panel
          ? Array.from(
              panel.querySelectorAll<HTMLElement>(
                `[data-mn-note][data-mn-kind=${JSON.stringify(arg.kindId)}]:not([hidden])`,
              ),
            ).length
          : 0
        return {
          found: true as const,
          rootId,
          isPhone,
          hasNotes: root.hasAttribute('data-mn-has-notes'),
          attached: root.hasAttribute('data-mn-attached'),
          switchStates,
          noteCount: notes.length,
          visibleNotes,
          panelNotes,
          knobOffsetPx,
          switchTransitioning,
        }
      },
      { rootSelector, kindId },
    )

  const before = await inspect()
  assertCondition(before.found, `Margin-notes root "${rootSelector}" was not found`)
  assertCondition(before.hasNotes && before.attached, `Root "${rootSelector}" is not attached`)
  assertCondition(
    before.switchStates.length > 0,
    `No [data-mn-switch] found for kind "${kindId}" on root "${before.rootId}"`,
  )
  for (const st of before.switchStates) {
    assertCondition(
      st.role === 'switch',
      `Switch for kind "${kindId}" (${st.placement}) must have role="switch", got "${st.role}"`,
    )
    assertCondition(
      st.checked === 'true' || st.checked === 'false',
      `Switch for kind "${kindId}" (${st.placement}) has invalid aria-checked "${String(st.checked)}"`,
    )
  }
  const initialChecked = before.switchStates[0]!.checked === 'true'
  assertCondition(
    before.switchStates.every((st) => st.checked === String(initialChecked)),
    `Switches for kind "${kindId}" are out of sync before toggle: ${JSON.stringify(before.switchStates)}`,
  )
  assertCondition(
    before.noteCount > 0,
    `Expected at least one placed note for kind "${kindId}", found 0`,
  )

  const activePlacement = before.isPhone ? 'bar' : 'side'
  const activeSwitch = page
    .locator(
      `[data-mn-switches="${activePlacement}"][data-mn-for=${JSON.stringify(before.rootId)}] [data-mn-switch][data-mn-kind=${JSON.stringify(kindId)}]`,
    )
    .first()

  const initialKnobOffsetPx = typeof before.knobOffsetPx === 'number' ? before.knobOffsetPx : null

  const matchesSwitchState = (
    snap: { readonly found: false } | SwitchInspection,
    expectedOn: boolean,
    knobRule?: { readonly mode: 'moved' | 'restored'; readonly baselinePx: number },
  ): boolean => {
    if (!snap.found) return false
    if (!snap.switchStates.every((st) => st.checked === String(expectedOn))) return false
    if (!snap.isPhone) {
      if (expectedOn && snap.visibleNotes !== snap.noteCount) return false
      if (!expectedOn && snap.visibleNotes !== 0) return false
    } else if (!expectedOn && snap.panelNotes !== 0) {
      return false
    }
    if (snap.switchTransitioning) return false
    if (knobRule && typeof snap.knobOffsetPx === 'number') {
      const delta = Math.abs(snap.knobOffsetPx - knobRule.baselinePx)
      if (knobRule.mode === 'moved' && delta < 4) return false
      if (knobRule.mode === 'restored' && delta > 2) return false
    }
    return true
  }

  const verifyNotesForState = (
    snap: SwitchInspection,
    expectedOn: boolean,
    phase: string,
    knobRule?: { readonly mode: 'moved' | 'restored'; readonly baselinePx: number },
  ): void => {
    assertCondition(
      snap.switchStates.every((st) => st.checked === String(expectedOn)),
      `Switches for kind "${kindId}" out of sync ${phase}: ${JSON.stringify(snap.switchStates)}`,
    )
    if (!snap.isPhone) {
      if (expectedOn) {
        assertCondition(
          snap.visibleNotes === snap.noteCount,
          `Expected all ${snap.noteCount} "${kindId}" notes visible on desktop ${phase}, got ${snap.visibleNotes}`,
        )
      } else {
        assertCondition(
          snap.visibleNotes === 0,
          `Expected 0 "${kindId}" notes visible on desktop ${phase}, got ${snap.visibleNotes}`,
        )
      }
    } else if (!expectedOn) {
      assertCondition(
        snap.panelNotes === 0,
        `Expected 0 "${kindId}" notes in phone panel when OFF ${phase}, got ${snap.panelNotes}`,
      )
    }
    if (knobRule && typeof snap.knobOffsetPx === 'number') {
      const delta = Math.abs(snap.knobOffsetPx - knobRule.baselinePx)
      if (knobRule.mode === 'moved') {
        assertCondition(
          delta >= 4,
          `Switch knob for kind "${kindId}" did not move ${phase} (offset remained ${snap.knobOffsetPx}px vs ${knobRule.baselinePx}px)`,
        )
      } else {
        assertCondition(
          delta <= 2,
          `Switch knob for kind "${kindId}" did not return to initial position ${phase} (${snap.knobOffsetPx}px vs ${knobRule.baselinePx}px)`,
        )
      }
    }
  }

  verifyNotesForState(before, initialChecked, 'before toggle')

  await activateControl(activeSwitch, before.isPhone)
  await waitForAnimationFrames(page)

  const toggleKnobRule =
    initialKnobOffsetPx !== null
      ? ({ mode: 'moved', baselinePx: initialKnobOffsetPx } as const)
      : undefined
  const toggled = await pollUntil(
    inspect,
    (snap) => matchesSwitchState(snap, !initialChecked, toggleKnobRule),
    { timeoutMs: transitionTimeoutMs },
  )
  assertCondition(toggled.found, `Margin-notes root "${rootSelector}" disappeared after toggle`)
  verifyNotesForState(toggled, !initialChecked, 'after toggle', toggleKnobRule)

  let finalSnap = toggled
  let finalChecked = !initialChecked
  if (restore) {
    await activateControl(activeSwitch, before.isPhone)
    await waitForAnimationFrames(page)
    const restoreKnobRule =
      initialKnobOffsetPx !== null
        ? ({ mode: 'restored', baselinePx: initialKnobOffsetPx } as const)
        : undefined
    const restored = await pollUntil(
      inspect,
      (snap) => matchesSwitchState(snap, initialChecked, restoreKnobRule),
      { timeoutMs: transitionTimeoutMs },
    )
    assertCondition(restored.found, `Margin-notes root "${rootSelector}" disappeared after restore`)
    verifyNotesForState(restored, initialChecked, 'after restore', restoreKnobRule)
    finalSnap = restored
    finalChecked = initialChecked
  }

  const result: MarginNotesSwitchToggleResult = {
    kindId,
    placement: activePlacement,
    initialChecked,
    toggledChecked: !initialChecked,
    finalChecked,
    synchronizedSwitchCount: finalSnap.switchStates.length,
    noteCount: before.noteCount,
    visibleNotesBefore: before.isPhone ? before.panelNotes : before.visibleNotes,
    visibleNotesAfterToggle: toggled.isPhone ? toggled.panelNotes : toggled.visibleNotes,
    visibleNotesFinal: finalSnap.isPhone ? finalSnap.panelNotes : finalSnap.visibleNotes,
  }
  recordOptionalHelperMeasurements(options, `margin-notes-switch-${kindId}`, result)
  return result
}

/**
 * Verifies every active `role="switch"` declared on `[data-mn-root]` (or the
 * explicit `options.kindIds` list) via {@link assertMarginNotesSwitchToggle},
 * confirming synchronized `aria-checked` state and note visibility across all
 * active kinds in one call.
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional root selector, explicit kind ids, and restore flag.
 * @returns Aggregate switch verification summary across every tested kind.
 */
export async function assertMarginNotesSwitches(
  page: MarginNotesPageLike,
  options: MarginNotesSwitchesOptions = {},
): Promise<MarginNotesSwitchesResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const meta = await page.evaluate(
    (arg: { rootSelector: string }) => {
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      if (!root) return { found: false as const }
      const rootId = root.id || 'margin-notes'
      const kinds = (root.getAttribute('data-mn-kinds') ?? '').trim().split(/\s+/).filter(Boolean)
      return {
        found: true as const,
        rootId,
        isPhone: window.innerWidth < 768,
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        attached: root.hasAttribute('data-mn-attached'),
        kinds,
      }
    },
    { rootSelector },
  )

  assertCondition(meta.found, `Margin-notes root "${rootSelector}" was not found`)
  assertCondition(meta.hasNotes && meta.attached, `Root "${rootSelector}" is not attached`)
  const kindIds = options.kindIds ? [...options.kindIds] : meta.kinds
  assertCondition(
    kindIds.length > 0,
    `No active switch kinds found in data-mn-kinds on root "${meta.rootId}"`,
  )

  const results: MarginNotesSwitchToggleResult[] = []
  for (const kindId of kindIds) {
    results.push(
      await assertMarginNotesSwitchToggle(page, kindId, {
        rootSelector,
        restore: options.restore,
        transitionTimeoutMs: options.transitionTimeoutMs,
      }),
    )
  }

  const result: MarginNotesSwitchesResult = {
    rootId: meta.rootId,
    placement: meta.isPhone ? 'bar' : 'side',
    kindIds,
    results,
  }
  recordOptionalHelperMeasurements(
    options,
    `margin-notes-${meta.isPhone ? 'phone' : 'desktop'}-switches`,
    result,
  )
  return result
}

/**
 * Verifies phone (`< 768px`) fixed bar, `--mn-bar-space` clearance, hidden desktop switches,
 * zero overflow, canonical single-node `30vh` panel relocation, `--mn-sticky-top` reading line,
 * typography scale, ON-state follow, and OFF-state tap reveal + dismiss (second tap, `Escape`, Hide notes).
 *
 * @param page - Playwright `Page` (or compatible test page).
 * @param options - Optional selector, typography, and tap-kind options.
 * @returns Phone panel and typography measurements.
 */
export async function assertMarginNotesPhonePanel(
  page: MarginNotesPageLike,
  options: MarginNotesPhonePanelOptions = {},
): Promise<MarginNotesPhonePanelResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const maxHorizontalOverflowPx = options.maxHorizontalOverflowPx ?? 1
  const minNoteFontSizePx = options.minNoteFontSizePx ?? 11
  const requireNotesSmallerThanProse = options.requireNotesSmallerThanProse ?? true

  const initial = await page.evaluate(
    (arg: { rootSelector: string; tapKindId?: string; targetSelector?: string }) => {
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      if (!root) return { found: false as const }

      const resolveStickyTopPx = (el: HTMLElement): number => {
        const raw =
          getComputedStyle(el).getPropertyValue('--mn-sticky-top').trim() ||
          el.style.getPropertyValue('--mn-sticky-top').trim()
        if (!raw || raw === '0') return 0
        let px: number | null = null
        if (/^-?\d+(?:\.\d+)?px$/.test(raw)) {
          px = parseFloat(raw)
        } else {
          const base = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
          if (/^-?\d+(?:\.\d+)?rem$/.test(raw)) {
            px = parseFloat(raw) * base
          } else if (typeof document.createElement === 'function' && el.isConnected) {
            const probe = document.createElement('div')
            probe.setAttribute('aria-hidden', 'true')
            probe.style.position = 'fixed'
            probe.style.top = 'var(--mn-sticky-top,0px)'
            probe.style.left = '0'
            probe.style.width = '0'
            probe.style.height = '0'
            probe.style.visibility = 'hidden'
            probe.style.pointerEvents = 'none'
            el.appendChild(probe)
            try {
              const computedTop = getComputedStyle(probe).top.trim()
              if (/^-?\d+(?:\.\d+)?px$/.test(computedTop)) {
                px = parseFloat(computedTop)
              } else {
                const rectTop = probe.getBoundingClientRect().top
                probe.style.top = '0px'
                const delta = rectTop - probe.getBoundingClientRect().top
                if (Number.isFinite(delta) && delta !== 0) px = delta
              }
            } finally {
              probe.remove()
            }
          }
        }
        if (px === null || !Number.isFinite(px) || px <= 0) return 0
        return Math.min(px, window.innerHeight * 0.45)
      }

      const rootId = root.id || 'margin-notes'
      const bar = root.querySelector<HTMLElement>('[data-mn-bar]')
      const barStyle = bar ? getComputedStyle(bar) : null
      const barRect = bar ? bar.getBoundingClientRect() : null
      const side = document.querySelector<HTMLElement>(
        `[data-mn-switches="side"][data-mn-for=${JSON.stringify(rootId)}]`,
      )
      const allNotes = Array.from(root.querySelectorAll<HTMLElement>('[data-mn-note]'))
      const seen = new Set<string>()
      const duplicateIds: string[] = []
      const kindByNote = new Map<string, string>()
      for (const n of allNotes) {
        const id = n.getAttribute('data-mn-note') ?? ''
        if (seen.has(id)) duplicateIds.push(id)
        seen.add(id)
        kindByNote.set(id, n.getAttribute('data-mn-kind') ?? '')
      }

      const proseSample =
        root.querySelector<HTMLElement>('[data-mn-prose] p') ??
        root.querySelector<HTMLElement>('[data-mn-prose] [data-mn-block]') ??
        root
      const proseStyle = getComputedStyle(proseSample)
      const proseFontSizePx = parseFloat(proseStyle.fontSize) || 0
      const proseFontFamily = proseStyle.fontFamily || ''

      const panel = root.querySelector<HTMLElement>('[data-mn-panel]')
      const openPanelNote =
        panel?.querySelector<HTMLElement>('[data-mn-note]:not([hidden])') ?? null
      const openPanelNoteStyle = openPanelNote ? getComputedStyle(openPanelNote) : null

      const barSpaceRaw = getComputedStyle(document.documentElement)
        .getPropertyValue('--mn-bar-space')
        .trim()
      const baseFont = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      const barSpaceReservedPx = barSpaceRaw.endsWith('px')
        ? parseFloat(barSpaceRaw) || 0
        : barSpaceRaw.endsWith('rem')
          ? (parseFloat(barSpaceRaw) || 0) * baseFont
          : barRect
            ? Math.round(barRect.height + 16)
            : 0

      const tapKinds = (root.getAttribute('data-mn-tap-kinds') ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
      const chosenTapKind = arg.tapKindId ?? tapKinds[0] ?? null
      let targetNoteId: string | null = null
      let resolvedTargetSelector: string | null = arg.targetSelector ?? null

      if (chosenTapKind) {
        const candidates = arg.targetSelector
          ? Array.from(root.querySelectorAll<HTMLElement>(arg.targetSelector))
          : Array.from(
              root.querySelectorAll<HTMLElement>(
                '[data-mn-block][data-mn-notes], [data-mn-target][data-mn-notes]',
              ),
            )
        for (const el of candidates) {
          const noteId = (el.getAttribute('data-mn-notes') ?? '')
            .trim()
            .split(/\s+/)
            .find((id) => kindByNote.get(id) === chosenTapKind)
          if (noteId) {
            targetNoteId = noteId
            if (!resolvedTargetSelector) {
              const blockId = el.getAttribute('data-mn-block')
              resolvedTargetSelector = blockId
                ? `[data-mn-block=${JSON.stringify(blockId)}]`
                : el.id
                  ? `[id=${JSON.stringify(el.id)}]`
                  : `[data-mn-block][data-mn-notes~=${JSON.stringify(noteId)}], [data-mn-target][data-mn-notes~=${JSON.stringify(noteId)}]`
            }
            break
          }
        }
      }

      const barSwitchChecked = chosenTapKind
        ? root
            .querySelector<HTMLElement>(
              `[data-mn-switches="bar"] [data-mn-switch][data-mn-kind=${JSON.stringify(chosenTapKind)}]`,
            )
            ?.getAttribute('aria-checked') === 'true'
        : false

      return {
        found: true as const,
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        attached: root.hasAttribute('data-mn-attached'),
        barVisible: Boolean(barStyle && barStyle.display !== 'none'),
        barPosition: barStyle?.position ?? '',
        barHeightPx: barRect ? Math.round(barRect.height * 10) / 10 : 0,
        barBottomGapPx: barRect
          ? Math.round(Math.abs(window.innerHeight - barRect.bottom) * 10) / 10
          : 0,
        barSpaceReservedPx: Math.round(barSpaceReservedPx * 10) / 10,
        readingLineTopPx: Math.round(resolveStickyTopPx(root) * 10) / 10,
        sideHidden: !side || getComputedStyle(side).display === 'none',
        canonicalNoteCount: allNotes.length,
        duplicateIds,
        horizontalOverflowPx: Math.round(document.documentElement.scrollWidth - window.innerWidth),
        proseFontSizePx: Math.round(proseFontSizePx * 10) / 10,
        proseFontFamily,
        initialPanelOpenHeightPx:
          panel && panel.hasAttribute('data-mn-open')
            ? Math.round(panel.getBoundingClientRect().height * 10) / 10
            : null,
        initialPanelNoteFontSizePx: openPanelNoteStyle
          ? Math.round((parseFloat(openPanelNoteStyle.fontSize) || 0) * 10) / 10
          : null,
        initialPanelNoteFontFamily: openPanelNoteStyle ? openPanelNoteStyle.fontFamily || '' : null,
        chosenTapKind,
        targetNoteId,
        resolvedTargetSelector,
        barSwitchChecked,
      }
    },
    {
      rootSelector,
      tapKindId: options.tapKindId,
      targetSelector: options.targetSelector,
    },
  )

  assertCondition(initial.found, `Margin-notes root "${rootSelector}" was not found`)
  assertCondition(
    initial.viewportWidth < 768,
    `Expected phone viewport (< 768px), got ${initial.viewportWidth}px`,
  )
  assertCondition(initial.hasNotes, `Expected "${rootSelector}" to have data-mn-has-notes`)
  assertCondition(initial.attached, `Expected "${rootSelector}" to have data-mn-attached`)
  assertCondition(initial.barVisible, 'Expected [data-mn-bar] to be visible on phone viewport')
  const barPosition = initial.barPosition ?? 'fixed'
  assertCondition(
    barPosition === 'fixed',
    `Expected phone [data-mn-bar] to use position: fixed, got "${barPosition}"`,
  )
  const barBottomGapPx = initial.barBottomGapPx ?? 0
  assertCondition(
    barBottomGapPx <= 4,
    `Expected phone [data-mn-bar] to stay docked at viewport bottom (gap ${barBottomGapPx}px)`,
  )
  assertCondition(
    initial.sideHidden,
    'Expected desktop [data-mn-switches="side"] to be hidden on phone viewport',
  )
  assertCondition(
    initial.duplicateIds.length === 0,
    `Duplicate canonical [data-mn-note] nodes found: ${initial.duplicateIds.join(', ')}`,
  )
  assertCondition(
    initial.horizontalOverflowPx <= maxHorizontalOverflowPx,
    `Phone horizontal overflow ${initial.horizontalOverflowPx}px exceeds ${maxHorizontalOverflowPx}px`,
  )

  const viewportHeight = initial.viewportHeight ?? 844
  const readingLineTopPx = initial.readingLineTopPx ?? 0
  const barHeightPx = initial.barHeightPx ?? 0
  const barSpaceReservedPx = initial.barSpaceReservedPx ?? 0
  const proseFontSizePx = initial.proseFontSizePx ?? 0
  const proseFontFamily = initial.proseFontFamily ?? ''
  const maxOpenPanelHeightPx = Math.ceil(viewportHeight * 0.3) + 12

  const buildTypography = (
    noteFontSizePx: number | null,
    noteFontFamily: string | null,
  ): MarginNotesPhoneTypographyMeasurement => {
    const scaleRatio =
      noteFontSizePx !== null && proseFontSizePx > 0
        ? round2(noteFontSizePx / proseFontSizePx)
        : null
    const smaller =
      noteFontSizePx === null || (proseFontSizePx > 0 && noteFontSizePx < proseFontSizePx - 0.1)
    if (noteFontSizePx !== null) {
      assertCondition(
        noteFontSizePx >= minNoteFontSizePx,
        `Phone panel note font size ${noteFontSizePx}px is below minimum ${minNoteFontSizePx}px`,
      )
      if (requireNotesSmallerThanProse && proseFontSizePx > 0) {
        assertCondition(
          smaller,
          `Expected phone panel notes (${noteFontSizePx}px) to render smaller than phone prose (${proseFontSizePx}px)`,
        )
      }
    }
    return {
      proseFontSizePx,
      proseFontFamily,
      panelNoteFontSizePx: noteFontSizePx,
      panelNoteFontFamily: noteFontFamily,
      panelNoteScaleRatio: scaleRatio,
      notesSmallerThanProse: smaller,
    }
  }

  if (!initial.chosenTapKind || !initial.targetNoteId || !initial.resolvedTargetSelector) {
    assertCondition(
      !options.requireTapKind,
      'Expected a tap-kind note target on the page, but none was found',
    )
    const openHeight = initial.initialPanelOpenHeightPx ?? null
    if (openHeight !== null) {
      assertCondition(
        openHeight <= maxOpenPanelHeightPx,
        `Open phone panel height ${openHeight}px exceeds 30vh cap (${maxOpenPanelHeightPx}px)`,
      )
    }
    const result: MarginNotesPhonePanelResult = {
      viewportWidth: initial.viewportWidth,
      viewportHeight,
      horizontalOverflowPx: initial.horizontalOverflowPx,
      canonicalNoteCount: initial.canonicalNoteCount,
      readingLineTopPx,
      barHeightPx,
      barBottomGapPx,
      barSpaceReservedPx,
      panelOpenHeightPx: openHeight,
      pinnedTargetAboveBar: null,
      verifiedTapKindId: null,
      verifiedNoteId: null,
      onStateVisiblePx: null,
      tapRevealVisiblePx: null,
      dismissVerified: {
        secondTap: false,
        escape: false,
        dismissButton: false,
      },
      typography: buildTypography(
        initial.initialPanelNoteFontSizePx ?? null,
        initial.initialPanelNoteFontFamily ?? null,
      ),
    }
    recordOptionalHelperMeasurements(options, 'margin-notes-phone-panel', result)
    return result
  }

  const tapKindId = initial.chosenTapKind
  const targetNoteId = initial.targetNoteId
  const targetSelector = initial.resolvedTargetSelector
  const transitionTimeoutMs = options.transitionTimeoutMs ?? DEFAULT_TRANSITION_TIMEOUT_MS

  const root = page.locator(rootSelector).first()
  const barSwitch = root
    .locator(`[data-mn-switches="bar"] [data-mn-switch][data-mn-kind=${JSON.stringify(tapKindId)}]`)
    .first()
  const target = root.locator(targetSelector).first()
  const dismissBtn = root.locator('[data-mn-dismiss]').first()

  interface PanelNoteMeasure {
    readonly open: boolean
    readonly inPanel: boolean
    readonly where: string
    readonly visiblePx: number
    readonly noteHeight: number
    readonly panelHeightPx?: number
    readonly noteFontSizePx?: number | null
    readonly noteFontFamily?: string | null
    readonly pinnedTargetAboveBar?: boolean | null
    readonly targetPinned?: boolean
    readonly expectPanelOpenAfterDismiss?: boolean
    readonly dismissHidden: boolean
    readonly panelTransitioning?: boolean
    readonly barSwitchChecked?: boolean
    readonly barSwitchTransitioning?: boolean
  }

  const measureNoteInPanel = (noteId: string): Promise<PanelNoteMeasure> =>
    page.evaluate(
      (arg: {
        rootSelector: string
        noteId: string
        targetSelector: string
        tapKindId: string
      }) => {
        const r = document.querySelector<HTMLElement>(arg.rootSelector)
        const panel = r?.querySelector<HTMLElement>('[data-mn-panel]')
        const bar = r?.querySelector<HTMLElement>('[data-mn-bar]')
        const note = r?.querySelector<HTMLElement>(`[data-mn-note=${JSON.stringify(arg.noteId)}]`)
        const targetEl = r?.querySelector<HTMLElement>(arg.targetSelector)
        const barSw = r?.querySelector<HTMLElement>(
          `[data-mn-switches="bar"] [data-mn-switch][data-mn-kind=${JSON.stringify(arg.tapKindId)}]`,
        )
        const hasRunningTransition = (el: HTMLElement | null): boolean => {
          if (!el || typeof el.getAnimations !== 'function') return false
          return el
            .getAnimations()
            .some((anim) => anim.playState === 'running' && 'transitionProperty' in anim)
        }
        const barSwitchChecked = barSw ? barSw.getAttribute('aria-checked') === 'true' : undefined
        const barSwitchTransitioning =
          hasRunningTransition(barSw?.querySelector<HTMLElement>('[data-mn-knob]') ?? null) ||
          hasRunningTransition(barSw?.querySelector<HTMLElement>('[data-mn-track]') ?? null)
        if (!panel || !note) {
          return {
            open: false,
            inPanel: false,
            where: '',
            visiblePx: 0,
            noteHeight: 0,
            panelHeightPx: 0,
            noteFontSizePx: null,
            noteFontFamily: null,
            pinnedTargetAboveBar: null,
            targetPinned: false,
            expectPanelOpenAfterDismiss: false,
            dismissHidden: true,
            panelTransitioning: false,
            ...(barSwitchChecked !== undefined ? { barSwitchChecked } : {}),
            barSwitchTransitioning,
          }
        }
        const dismiss = r?.querySelector<HTMLElement>('[data-mn-dismiss]')
        const inPanel = note.parentElement === panel && !note.hidden
        const panelRect = panel.getBoundingClientRect()
        const noteRect = note.getBoundingClientRect()
        const visiblePx =
          inPanel && panelRect.height > 0
            ? Math.max(
                0,
                Math.min(noteRect.bottom, panelRect.bottom) - Math.max(noteRect.top, panelRect.top),
              )
            : 0
        const noteStyle = inPanel ? getComputedStyle(note) : null
        const barRect = bar?.getBoundingClientRect()
        const targetRect = targetEl?.getBoundingClientRect()
        const targetPinned = Boolean(targetEl && targetEl.hasAttribute('data-mn-pinned'))
        const pinnedTargetAboveBar =
          targetPinned && barRect && targetRect ? targetRect.top < barRect.top - 2 : null
        const allKinds = new Set(
          (r?.getAttribute('data-mn-kinds') ?? '').trim().split(/\s+/).filter(Boolean),
        )
        const tapKindSet = new Set(
          (r?.getAttribute('data-mn-tap-kinds') ?? '').trim().split(/\s+/).filter(Boolean),
        )
        const shownKinds = new Set(
          Array.from(
            r?.querySelectorAll<HTMLElement>('[data-mn-switches="bar"] [data-mn-switch]') ?? [],
          )
            .filter((sw) => sw.getAttribute('aria-checked') === 'true')
            .map((sw) => sw.getAttribute('data-mn-kind') ?? '')
            .filter(Boolean),
        )
        const row = targetEl?.closest<HTMLElement>('[data-mn-row]')
        const rowNoteIds = (row?.getAttribute('data-mn-row-notes') ?? '')
          .trim()
          .split(/\s+/)
          .filter(Boolean)
        // Mirror client.ts dismissPinned(): dismissing a tapped target also
        // dismisses any enabled tap-kind notes attached to that same target.
        const dismissedSameBlockTapIds = new Set(
          (targetEl?.getAttribute('data-mn-notes') ?? '')
            .trim()
            .split(/\s+/)
            .filter((tid) => {
              if (!tid) return false
              const tn = r?.querySelector<HTMLElement>(`[data-mn-note=${JSON.stringify(tid)}]`)
              const tk = tn?.getAttribute('data-mn-kind') ?? ''
              return tapKindSet.has(tk) && shownKinds.has(tk)
            }),
        )
        const countedRowNoteIds = new Set<string>()
        let remainingEnabledCount = 0
        for (const rid of rowNoteIds) {
          if (countedRowNoteIds.has(rid) || dismissedSameBlockTapIds.has(rid)) continue
          countedRowNoteIds.add(rid)
          const rn = r?.querySelector<HTMLElement>(`[data-mn-note=${JSON.stringify(rid)}]`)
          if (!rn) continue
          const rk = rn.getAttribute('data-mn-kind') ?? ''
          const isShown = !allKinds.has(rk) || shownKinds.has(rk)
          if ((!tapKindSet.has(rk) || shownKinds.has(rk)) && isShown) {
            remainingEnabledCount += 1
          }
        }
        return {
          open: panel.hasAttribute('data-mn-open'),
          inPanel,
          where: note.getAttribute('data-mn-where') ?? '',
          visiblePx,
          noteHeight: noteRect.height,
          panelHeightPx: Math.round(panelRect.height * 10) / 10,
          noteFontSizePx: noteStyle
            ? Math.round((parseFloat(noteStyle.fontSize) || 0) * 10) / 10
            : null,
          noteFontFamily: noteStyle ? noteStyle.fontFamily || '' : null,
          pinnedTargetAboveBar,
          targetPinned,
          expectPanelOpenAfterDismiss: remainingEnabledCount > 0,
          dismissHidden: dismiss ? Boolean(dismiss.hidden) : true,
          panelTransitioning: hasRunningTransition(panel),
          ...(barSwitchChecked !== undefined ? { barSwitchChecked } : {}),
          barSwitchTransitioning,
        }
      },
      { rootSelector, noteId, targetSelector, tapKindId },
    )

  const minRequiredVisiblePx = (m: PanelNoteMeasure): number =>
    Math.min(32, Math.max(8, m.noteHeight - 2))

  const scrollTargetIntoView = async (): Promise<void> => {
    await page.evaluate(
      (arg: { rootSelector: string; targetSelector: string; readingLineTopPx: number }) => {
        const r = document.querySelector<HTMLElement>(arg.rootSelector)
        const el = r?.querySelector<HTMLElement>(arg.targetSelector)
        if (!r || !el) return
        const row = el.closest<HTMLElement>('[data-mn-row]')
        const rows = Array.from(r.querySelectorAll<HTMLElement>('[data-mn-row]'))
        const rowIndex = row ? rows.indexOf(row) : -1
        const prevRow = rowIndex > 0 ? rows[rowIndex - 1] : null
        const prevProse = prevRow?.querySelector<HTMLElement>('[data-mn-prose]') ?? prevRow
        const nextRow = rowIndex >= 0 && rowIndex + 1 < rows.length ? rows[rowIndex + 1] : null
        const rowProse = row?.querySelector<HTMLElement>('[data-mn-prose]') ?? row
        const rowHeading = row?.querySelector<HTMLElement>(
          '[data-mn-prose] > [data-mn-block]:first-child > :is(h1,h2,h3,h4,h5,h6)',
        )
        const nextHeading = nextRow?.querySelector<HTMLElement>(
          '[data-mn-prose] > [data-mn-block]:first-child > :is(h1,h2,h3,h4,h5,h6)',
        )
        const barStrip = r.querySelector<HTMLElement>('[data-mn-switches="bar"]')
        const rawStripH = barStrip ? barStrip.getBoundingClientRect().height : 0
        const stripH =
          Number.isFinite(rawStripH) && rawStripH > 0
            ? Math.min(Math.round(rawStripH), Math.round(window.innerHeight * 0.35))
            : 0
        const topPad = arg.readingLineTopPx
        const readingBand = Math.max(
          0,
          Math.min(topPad + 140, window.innerHeight - stripH) - topPad,
        )
        const scrollY = window.scrollY || 0
        const elDocTop = scrollY + el.getBoundingClientRect().top
        let desiredY = Math.max(0, elDocTop - topPad - 8)
        let minClearPrevY = 0
        if (prevProse) {
          const prevRect = prevProse.getBoundingClientRect()
          if (prevRect.bottom > prevRect.top) {
            minClearPrevY = Math.ceil(scrollY + prevRect.bottom - topPad) + 2
            desiredY = Math.max(desiredY, minClearPrevY)
          }
        }
        if (nextHeading) {
          const nextHeadingDocTop = scrollY + nextHeading.getBoundingClientRect().top
          const rowProseRect = rowProse?.getBoundingClientRect()
          const rowProseHeight =
            rowProseRect && rowProseRect.bottom > rowProseRect.top
              ? rowProseRect.bottom - rowProseRect.top
              : 0
          const isShortHeadedRow =
            rowHeading !== null && rowProseHeight > 0 && rowProseHeight <= readingBand
          const rowHeadingDocBottom = rowHeading
            ? scrollY + rowHeading.getBoundingClientRect().bottom
            : null
          const ownHeadingStillVisible =
            rowHeadingDocBottom !== null && rowHeadingDocBottom - desiredY > topPad + 1
          if (isShortHeadedRow) {
            // Short headed sections retain reading-line ownership naturally until
            // their prose ends or the next heading reaches `top + 1`.
            const maxYBeforeNextHeadingLine = Math.max(
              0,
              Math.floor(nextHeadingDocTop - topPad - 2),
            )
            if (desiredY > maxYBeforeNextHeadingLine) {
              desiredY = Math.max(minClearPrevY, maxYBeforeNextHeadingLine)
            }
          } else if (!ownHeadingStillVisible) {
            // Unheaded leads and tall sections yield to a following heading
            // entering `[topPad, topPad + readingBand]`.
            const maxYBeforeNextHeading = Math.max(
              0,
              Math.floor(nextHeadingDocTop - topPad - readingBand - 2),
            )
            if (desiredY > maxYBeforeNextHeading) {
              desiredY = Math.max(minClearPrevY, maxYBeforeNextHeading)
            }
          }
        }
        window.scrollTo(0, Math.round(desiredY))
      },
      { rootSelector, targetSelector, readingLineTopPx },
    )
    await waitForAnimationFrames(page)
  }

  let currentlyChecked = initial.barSwitchChecked
  const setTapSwitch = async (on: boolean, strict = true): Promise<void> => {
    if (currentlyChecked === on) return
    await activateControl(barSwitch, true)
    await waitForAnimationFrames(page)
    const afterSwitch = await pollUntil(
      () => measureNoteInPanel(targetNoteId),
      (m) =>
        (m.barSwitchChecked === undefined || m.barSwitchChecked === on) &&
        !m.barSwitchTransitioning &&
        !m.panelTransitioning,
      { timeoutMs: strict ? transitionTimeoutMs : Math.min(400, transitionTimeoutMs) },
    )
    if (strict && afterSwitch.barSwitchChecked !== undefined) {
      assertCondition(
        afterSwitch.barSwitchChecked === on,
        `Phone bar switch for "${tapKindId}" did not change aria-checked to "${String(on)}"`,
      )
    }
    currentlyChecked = afterSwitch.barSwitchChecked ?? on
  }

  let onStateVisiblePx!: number
  let tapRevealVisiblePx!: number
  let panelOpenHeightPx: number | null = initial.initialPanelOpenHeightPx ?? null
  let measuredPanelNoteFontSizePx: number | null = initial.initialPanelNoteFontSizePx ?? null
  let measuredPanelNoteFontFamily: string | null = initial.initialPanelNoteFontFamily ?? null
  let pinnedTargetAboveBar: boolean | null = null
  let secondTapDismissed!: boolean
  let escapeDismissed = false
  let dismissButtonDismissed!: boolean

  try {
    // 1. Tap kind switched ON: scrolling target into view makes its note visible inside panel without tapping.
    await setTapSwitch(true)
    await scrollTargetIntoView()
    const whileOn = await pollUntil(
      () => measureNoteInPanel(targetNoteId),
      (m) => m.open && m.inPanel && m.visiblePx >= minRequiredVisiblePx(m) && !m.panelTransitioning,
      { timeoutMs: transitionTimeoutMs },
    )
    assertCondition(
      whileOn.open && whileOn.inPanel,
      `Phone panel did not render tap note "${targetNoteId}" when "${tapKindId}" switch is ON`,
    )
    assertCondition(
      whileOn.visiblePx >= minRequiredVisiblePx(whileOn),
      `Tap note "${targetNoteId}" is scrolled out of view inside the phone panel (${Math.round(whileOn.visiblePx)}px visible)`,
    )
    if (typeof whileOn.panelHeightPx === 'number' && whileOn.panelHeightPx > 0) {
      assertCondition(
        whileOn.panelHeightPx <= maxOpenPanelHeightPx,
        `Open phone panel height ${whileOn.panelHeightPx}px exceeds 30vh cap (${maxOpenPanelHeightPx}px)`,
      )
      panelOpenHeightPx = whileOn.panelHeightPx
    }
    if (typeof whileOn.noteFontSizePx === 'number' && whileOn.noteFontSizePx > 0) {
      measuredPanelNoteFontSizePx = whileOn.noteFontSizePx
      measuredPanelNoteFontFamily = whileOn.noteFontFamily ?? null
    }
    onStateVisiblePx = Math.round(whileOn.visiblePx)

    // 2. Tap kind switched OFF: tap reveals note visibly; second tap, Escape, and Hide notes dismiss.
    await setTapSwitch(false)
    await scrollTargetIntoView()
    const whileOff = await pollUntil(
      () => measureNoteInPanel(targetNoteId),
      (m) => !m.inPanel && m.where === 'gutter' && !m.panelTransitioning,
      { timeoutMs: transitionTimeoutMs },
    )
    assertCondition(
      !whileOff.inPanel && whileOff.where === 'gutter',
      `Expected note "${targetNoteId}" to return to gutter when "${tapKindId}" switch is OFF`,
    )

    await activateControl(target, true)
    await waitForAnimationFrames(page)
    const afterTap = await pollUntil(
      () => measureNoteInPanel(targetNoteId),
      (m) =>
        m.open &&
        m.inPanel &&
        !m.dismissHidden &&
        m.visiblePx >= minRequiredVisiblePx(m) &&
        !m.panelTransitioning &&
        m.pinnedTargetAboveBar !== false,
      { timeoutMs: transitionTimeoutMs },
    )
    assertCondition(
      afterTap.open && afterTap.inPanel && !afterTap.dismissHidden,
      `Tapping target did not reveal note "${targetNoteId}" and Hide notes button`,
    )
    assertCondition(
      afterTap.visiblePx >= minRequiredVisiblePx(afterTap),
      `Tapped note "${targetNoteId}" is scrolled out of view inside the phone panel (${Math.round(afterTap.visiblePx)}px visible)`,
    )
    if (typeof afterTap.panelHeightPx === 'number' && afterTap.panelHeightPx > 0) {
      assertCondition(
        afterTap.panelHeightPx <= maxOpenPanelHeightPx,
        `Open phone panel height ${afterTap.panelHeightPx}px exceeds 30vh cap (${maxOpenPanelHeightPx}px)`,
      )
      panelOpenHeightPx = afterTap.panelHeightPx
    }
    if (typeof afterTap.noteFontSizePx === 'number' && afterTap.noteFontSizePx > 0) {
      measuredPanelNoteFontSizePx = afterTap.noteFontSizePx
      measuredPanelNoteFontFamily = afterTap.noteFontFamily ?? null
    }
    if (afterTap.pinnedTargetAboveBar !== undefined) {
      pinnedTargetAboveBar = afterTap.pinnedTargetAboveBar
    }
    tapRevealVisiblePx = Math.round(afterTap.visiblePx)

    const isDismissSettled = (m: PanelNoteMeasure): boolean => {
      const expectedOpen = m.expectPanelOpenAfterDismiss ?? false
      return (
        !m.inPanel &&
        m.where === 'gutter' &&
        m.dismissHidden &&
        !m.targetPinned &&
        m.open === expectedOpen &&
        !m.panelTransitioning
      )
    }

    const assertDismissOutcome = (m: PanelNoteMeasure, triggerLabel: string): void => {
      assertCondition(
        !m.inPanel && m.where === 'gutter' && m.dismissHidden && !m.targetPinned,
        `${triggerLabel} did not dismiss revealed note "${targetNoteId}" (inPanel=${String(m.inPanel)}, where=${JSON.stringify(m.where)}, dismissHidden=${String(m.dismissHidden)}, targetPinned=${String(Boolean(m.targetPinned))})`,
      )
      const expectedOpen = m.expectPanelOpenAfterDismiss ?? false
      assertCondition(
        m.open === expectedOpen,
        expectedOpen
          ? `${triggerLabel} closed phone panel even though an enabled follow note remains in the active row`
          : `${triggerLabel} left phone panel open even though no enabled follow notes remain in the active row`,
      )
    }

    // Second tap dismisses.
    await activateControl(target, true)
    await waitForAnimationFrames(page)
    const afterSecondTap = await pollUntil(
      () => measureNoteInPanel(targetNoteId),
      isDismissSettled,
      {
        timeoutMs: transitionTimeoutMs,
      },
    )
    assertDismissOutcome(afterSecondTap, 'Second tap')
    secondTapDismissed = true

    // Escape dismisses (when keyboard API is present).
    if (page.keyboard) {
      await activateControl(target, true)
      await waitForAnimationFrames(page)
      await pollUntil(
        () => measureNoteInPanel(targetNoteId),
        (m) => m.open && m.inPanel && !m.dismissHidden,
        { timeoutMs: transitionTimeoutMs },
      )
      await page.keyboard.press('Escape')
      await waitForAnimationFrames(page)
      const afterEscape = await pollUntil(
        () => measureNoteInPanel(targetNoteId),
        isDismissSettled,
        {
          timeoutMs: transitionTimeoutMs,
        },
      )
      assertDismissOutcome(afterEscape, 'Escape')
      escapeDismissed = true
    }

    // Hide notes button dismisses.
    await activateControl(target, true)
    await waitForAnimationFrames(page)
    await pollUntil(
      () => measureNoteInPanel(targetNoteId),
      (m) => m.open && m.inPanel && !m.dismissHidden,
      { timeoutMs: transitionTimeoutMs },
    )
    await activateControl(dismissBtn, true)
    await waitForAnimationFrames(page)
    const afterDismissBtn = await pollUntil(
      () => measureNoteInPanel(targetNoteId),
      isDismissSettled,
      {
        timeoutMs: transitionTimeoutMs,
      },
    )
    assertDismissOutcome(afterDismissBtn, 'Clicking [data-mn-dismiss]')
    dismissButtonDismissed = true
  } finally {
    await setTapSwitch(initial.barSwitchChecked, false)
  }

  const result: MarginNotesPhonePanelResult = {
    viewportWidth: initial.viewportWidth,
    viewportHeight,
    horizontalOverflowPx: initial.horizontalOverflowPx,
    canonicalNoteCount: initial.canonicalNoteCount,
    readingLineTopPx,
    barHeightPx,
    barBottomGapPx,
    barSpaceReservedPx,
    panelOpenHeightPx,
    pinnedTargetAboveBar,
    verifiedTapKindId: tapKindId,
    verifiedNoteId: targetNoteId,
    onStateVisiblePx,
    tapRevealVisiblePx,
    dismissVerified: {
      secondTap: secondTapDismissed,
      escape: escapeDismissed,
      dismissButton: dismissButtonDismissed,
    },
    typography: buildTypography(measuredPanelNoteFontSizePx, measuredPanelNoteFontFamily),
  }
  recordOptionalHelperMeasurements(options, 'margin-notes-phone-panel', result)
  return result
}

/**
 * Verifies every visible margin-notes switch and dismiss control (plus any
 * optional `extraSelectors`) meets the minimum touch-target size (`>= 44px` by
 * default).
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional root selector, minimum touch target size, and extra selectors.
 * @returns Minimum measured width and height across checked controls.
 */
export async function assertMarginNotesTapTargets(
  page: MarginNotesPageLike,
  options: MarginNotesTapTargetsOptions = {},
): Promise<MarginNotesTapTargetsResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const minSizePx = options.minSizePx ?? 44
  const extraSelectors = options.extraSelectors ? [...options.extraSelectors] : []

  const data = await page.evaluate(
    (arg: { rootSelector: string; extraSelectors: string[] }) => {
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      if (!root) return { found: false as const }
      const rootId = root.id || 'margin-notes'
      const controls: HTMLElement[] = [
        ...Array.from(
          document.querySelectorAll<HTMLElement>(
            `[data-mn-switch][data-mn-for=${JSON.stringify(rootId)}]`,
          ),
        ),
        ...Array.from(root.querySelectorAll<HTMLElement>('[data-mn-dismiss]')),
      ]
      const seen = new Set<HTMLElement>(controls)
      for (const selector of arg.extraSelectors) {
        for (const el of Array.from(document.querySelectorAll<HTMLElement>(selector))) {
          if (!seen.has(el)) {
            seen.add(el)
            controls.push(el)
          }
        }
      }
      const visible: Array<{ label: string; width: number; height: number }> = []
      for (const el of controls) {
        if (el.hidden) continue
        let hiddenByStyle = false
        let cur: HTMLElement | null = el
        while (cur) {
          const cs = getComputedStyle(cur)
          if (cs.display === 'none' || cs.visibility === 'hidden') {
            hiddenByStyle = true
            break
          }
          cur = cur.parentElement
        }
        if (hiddenByStyle) continue
        const rect = el.getBoundingClientRect()
        if (rect.width === 0 && rect.height === 0) continue
        const label =
          el.getAttribute('data-mol-id') ??
          el.getAttribute('data-mn-kind') ??
          el.textContent?.trim() ??
          el.tagName.toLowerCase()
        visible.push({
          label,
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        })
      }
      return {
        found: true as const,
        viewportWidth: window.innerWidth,
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        visible,
      }
    },
    { rootSelector, extraSelectors },
  )

  assertCondition(data.found, `Margin-notes root "${rootSelector}" was not found`)
  assertCondition(
    data.visible.length > 0,
    `No visible margin-notes controls found for root "${rootSelector}"`,
  )

  let minWidthPx = Number.POSITIVE_INFINITY
  let minHeightPx = Number.POSITIVE_INFINITY
  for (const item of data.visible) {
    if (item.width < minWidthPx) minWidthPx = item.width
    if (item.height < minHeightPx) minHeightPx = item.height
    assertCondition(
      item.width >= minSizePx && item.height >= minSizePx,
      `Margin-notes control "${item.label}" is ${item.width}x${item.height}px (minimum ${minSizePx}x${minSizePx}px)`,
    )
  }

  const viewportWidth = data.viewportWidth ?? 1280
  const result: MarginNotesTapTargetsResult = {
    viewportWidth,
    placement: viewportWidth < 768 ? 'phone' : 'desktop',
    checkedCount: data.visible.length,
    minWidthPx,
    minHeightPx,
    controls: data.visible.map((item) => ({
      label: item.label,
      widthPx: item.width,
      heightPx: item.height,
    })),
  }
  recordOptionalHelperMeasurements(options, `margin-notes-${result.placement}-tap-targets`, result)
  return result
}

/**
 * Verifies a plain note-free document renders centered prose with zero gutter,
 * zero switches, zero phone bar, loaded `--mn-measure` scale, shared prose
 * typography, and zero horizontal overflow. Plain documents intentionally omit
 * `marginNotesScript` and never set `data-mn-attached`.
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional root selector and horizontal overflow tolerance.
 * @returns Plain document geometry and typography measurements.
 */
export async function assertMarginNotesPlainDocument(
  page: MarginNotesPageLike,
  options: MarginNotesPlainDocumentOptions = {},
): Promise<MarginNotesPlainDocumentResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const maxHorizontalOverflowPx = options.maxHorizontalOverflowPx ?? 1

  const data = await page.evaluate(
    async (arg: { rootSelector: string }) => {
      if (typeof requestAnimationFrame === 'function') {
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        )
      }
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      if (!root) return { found: false as const }
      const rootId = root.id || 'margin-notes'
      const rootRect = root.getBoundingClientRect()
      const parent = root.parentElement
      const parentRect = parent ? parent.getBoundingClientRect() : null
      const leftSpace = parentRect ? rootRect.left - parentRect.left : rootRect.left
      const rightSpace = parentRect
        ? parentRect.right - rootRect.right
        : window.innerWidth - rootRect.right
      const centeredOffsetPx = Math.round(Math.abs(leftSpace - rightSpace) * 10) / 10
      const proseSample =
        root.querySelector<HTMLElement>('[data-mn-prose] p') ??
        root.querySelector<HTMLElement>('[data-mn-prose] [data-mn-block]') ??
        root
      const proseStyle = getComputedStyle(proseSample)
      const proseFontSizePx = parseFloat(proseStyle.fontSize) || 0
      const proseLineHeightRaw = parseFloat(proseStyle.lineHeight)
      const proseLineHeightPx = Number.isFinite(proseLineHeightRaw)
        ? proseLineHeightRaw
        : proseFontSizePx * 1.6
      return {
        found: true as const,
        viewportWidth: window.innerWidth,
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        attached: root.hasAttribute('data-mn-attached'),
        gutterCount: root.querySelectorAll('[data-mn-gutter]').length,
        barCount: root.querySelectorAll('[data-mn-bar]').length,
        noteCount: root.querySelectorAll('[data-mn-note]').length,
        switchCount: document.querySelectorAll(
          `[data-mn-switch][data-mn-for=${JSON.stringify(rootId)}]`,
        ).length,
        rootWidthPx: Math.round(rootRect.width),
        centeredOffsetPx,
        measure: getComputedStyle(root).getPropertyValue('--mn-measure').trim(),
        proseFontSizePx: Math.round(proseFontSizePx * 10) / 10,
        proseLineHeightPx: Math.round(proseLineHeightPx * 10) / 10,
        proseFontFamily: proseStyle.fontFamily || '',
        horizontalOverflowPx: Math.round(document.documentElement.scrollWidth - window.innerWidth),
      }
    },
    { rootSelector },
  )

  assertCondition(data.found, `Margin-notes root "${rootSelector}" was not found`)
  assertCondition(!data.hasNotes, `Plain document "${rootSelector}" must not set data-mn-has-notes`)
  assertCondition(!data.attached, `Plain document "${rootSelector}" must not set data-mn-attached`)
  assertCondition(
    data.gutterCount === 0,
    `Plain document must render 0 gutters, found ${data.gutterCount}`,
  )
  assertCondition(
    data.barCount === 0,
    `Plain document must render 0 phone bars, found ${data.barCount}`,
  )
  assertCondition(
    data.noteCount === 0,
    `Plain document must render 0 notes, found ${data.noteCount}`,
  )
  assertCondition(
    data.switchCount === 0,
    `Plain document must render 0 switches, found ${data.switchCount}`,
  )
  assertCondition(
    data.measure.length > 0,
    'Expected marginNotesCss to be loaded on plain pages so --mn-measure is defined',
  )
  assertCondition(
    data.horizontalOverflowPx <= maxHorizontalOverflowPx,
    `Plain document horizontal overflow ${data.horizontalOverflowPx}px exceeds ${maxHorizontalOverflowPx}px`,
  )

  const result: MarginNotesPlainDocumentResult = {
    viewportWidth: data.viewportWidth ?? 1280,
    rootWidthPx: data.rootWidthPx,
    centeredOffsetPx: data.centeredOffsetPx ?? 0,
    measure: data.measure,
    proseFontSizePx: data.proseFontSizePx ?? 0,
    proseLineHeightPx: data.proseLineHeightPx ?? 0,
    proseFontFamily: data.proseFontFamily ?? '',
    gutterCount: data.gutterCount,
    switchCount: data.switchCount,
    barCount: data.barCount,
    noteCount: data.noteCount,
    horizontalOverflowPx: data.horizontalOverflowPx,
  }
  recordOptionalHelperMeasurements(options, 'margin-notes-plain-document', result)
  return result
}

/** Matches a resource URL against a caller-supplied substring or regular expression. */
function matchesResourceMatcher(url: string, matcher: string | RegExp): boolean {
  if (typeof matcher === 'string') return url.includes(matcher)
  matcher.lastIndex = 0
  return matcher.test(url)
}

/**
 * Verifies live same-origin stylesheets, scripts, links, `#fragment` anchors, `.json` links,
 * strict-CSP (no inline `<script>` by default), `margin-notes.css`/`margin-notes.js` loading
 * parity with `data-mn-has-notes`, and optional `requiredResources`/`forbiddenResources` rules.
 *
 * @param page - Playwright `Page` (or compatible test page).
 * @param options - Optional link, asset, fragment, CSP, and resource filters.
 * @returns Verification counts and fetched resource entries.
 */
export async function assertMarginNotesLinksAndAssets(
  page: MarginNotesPageLike,
  options: MarginNotesLinksAndAssetsOptions = {},
): Promise<MarginNotesLinksAndAssetsResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const checkLinks = options.checkLinks ?? true
  const checkAssets = options.checkAssets ?? true
  const requireNoInlineScripts = options.requireNoInlineScripts ?? true
  const checkFragments = options.checkFragments ?? true
  const validateJsonLinks = options.validateJsonLinks ?? true
  const checkMarginNotesAssets = options.checkMarginNotesAssets ?? true

  interface RawLinksAndAssetsEvaluation {
    readonly pageUrl: string
    readonly hasRoot: boolean
    readonly hasNotes: boolean | null
    readonly attached: boolean
    readonly measureDefined: boolean
    readonly stylesheetCount: number
    readonly scriptCount: number
    readonly inlineScriptCount: number
    readonly checkedLinkCount: number
    readonly jsonLinkCount: number
    readonly fragmentLinkCount: number
    readonly hasMarginNotesCssRef: boolean
    readonly hasMarginNotesJsRef: boolean
    readonly resources: MarginNotesVerifiedResource[]
    readonly failures: string[]
  }

  const data = await page.evaluate(
    async (arg: {
      rootSelector: string
      checkLinks: boolean
      checkAssets: boolean
      checkFragments: boolean
      validateJsonLinks: boolean
    }): Promise<RawLinksAndAssetsEvaluation> => {
      const NON_EXEC_SCRIPT_TYPES = new Set([
        'application/json',
        'application/ld+json',
        'importmap',
        'speculationrules',
        'text/template',
        'text/plain',
      ])
      const pageUrl = window.location.href
      const isHttpOrigin =
        window.location.protocol === 'http:' || window.location.protocol === 'https:'
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      const hasRoot = root !== null
      const hasNotes = root ? root.hasAttribute('data-mn-has-notes') : null
      const attached = root ? root.hasAttribute('data-mn-attached') : false
      const measureDefined =
        getComputedStyle(root ?? document.documentElement)
          .getPropertyValue('--mn-measure')
          .trim().length > 0

      const resources: MarginNotesVerifiedResource[] = []
      const failures: string[] = []
      const fetchedCache = new Map<
        string,
        {
          readonly ok: boolean
          readonly status: number
          readonly contentType: string
          readonly text: string
          readonly byteLength: number
        }
      >()

      const fetchUrl = async (
        url: string,
      ): Promise<{
        readonly ok: boolean
        readonly status: number
        readonly contentType: string
        readonly text: string
        readonly byteLength: number
      }> => {
        const cached = fetchedCache.get(url)
        if (cached) return cached
        try {
          const response = await fetch(url, { credentials: 'same-origin' })
          const text = await response.text()
          const byteLength = new TextEncoder().encode(text).byteLength
          const entry = {
            ok: response.ok,
            status: response.status,
            contentType: response.headers.get('content-type') ?? '',
            text,
            byteLength,
          }
          fetchedCache.set(url, entry)
          return entry
        } catch (error) {
          const entry = {
            ok: false,
            status: 0,
            contentType: '',
            text: error instanceof Error ? error.message : String(error),
            byteLength: 0,
          }
          fetchedCache.set(url, entry)
          return entry
        }
      }

      const normalizeFragment = (rawHash: string): string => {
        const trimmed = rawHash.startsWith('#') ? rawHash.slice(1) : rawHash
        const directiveIdx = trimmed.indexOf(':~:')
        const base = directiveIdx === -1 ? trimmed : trimmed.slice(0, directiveIdx)
        if (!base || base.toLowerCase() === 'top') return ''
        try {
          return decodeURIComponent(base)
        } catch (_error) {
          // Fall back to the raw fragment when percent-decoding fails.
          return base
        }
      }

      const hasAnchorInDoc = (doc: Document, targetId: string): boolean => {
        if (doc.getElementById(targetId)) return true
        const escaped =
          typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
            ? CSS.escape(targetId)
            : targetId.replace(/["\\]/g, '\\$&')
        return doc.querySelector(`[name="${escaped}"]`) !== null
      }

      let stylesheetCount = 0
      let scriptCount = 0
      let inlineScriptCount = 0
      let checkedLinkCount = 0
      let jsonLinkCount = 0
      let fragmentLinkCount = 0
      let hasMarginNotesCssRef = false
      let hasMarginNotesJsRef = false

      const styleLinks = Array.from(
        document.querySelectorAll<HTMLLinkElement>('link[rel~="stylesheet"][href]'),
      )
      const seenStyleUrls = new Set<string>()
      for (const link of styleLinks) {
        const rawHref = (link.getAttribute('href') ?? '').trim()
        if (!rawHref) continue
        if (/margin-notes\.css(?:[?#]|$)/i.test(rawHref)) hasMarginNotesCssRef = true
        if (!arg.checkAssets) continue
        if (!isHttpOrigin) {
          failures.push(`Cannot verify external stylesheet "${rawHref}" on non-HTTP page`)
          continue
        }
        let parsed: URL
        try {
          parsed = new URL(rawHref, document.baseURI)
        } catch (_error) {
          // Record malformed stylesheet URLs as explicit verification failures.
          failures.push(`Malformed stylesheet href "${rawHref}"`)
          continue
        }
        if (parsed.origin !== window.location.origin) continue
        const targetUrl = `${parsed.origin}${parsed.pathname}${parsed.search}`
        if (seenStyleUrls.has(targetUrl)) continue
        seenStyleUrls.add(targetUrl)
        stylesheetCount += 1
        const res = await fetchUrl(targetUrl)
        if (!res.ok || res.byteLength === 0) {
          failures.push(
            `Broken stylesheet "${targetUrl}" (HTTP ${res.status}, ${res.byteLength} bytes)`,
          )
        } else {
          resources.push({
            kind: 'stylesheet',
            url: targetUrl,
            status: res.status,
            contentType: res.contentType,
            byteLength: res.byteLength,
          })
        }
      }

      const scripts = Array.from(document.querySelectorAll<HTMLScriptElement>('script'))
      const seenScriptUrls = new Set<string>()
      for (const script of scripts) {
        const rawSrc = script.getAttribute('src')
        if (rawSrc === null) {
          const scriptType = (script.getAttribute('type') ?? '').trim().toLowerCase()
          if (!NON_EXEC_SCRIPT_TYPES.has(scriptType)) {
            inlineScriptCount += 1
          }
          continue
        }
        const trimmedSrc = rawSrc.trim()
        if (!trimmedSrc) continue
        if (/margin-notes\.js(?:[?#]|$)/i.test(trimmedSrc)) hasMarginNotesJsRef = true
        if (!arg.checkAssets) continue
        if (!isHttpOrigin) {
          failures.push(`Cannot verify external script "${trimmedSrc}" on non-HTTP page`)
          continue
        }
        let parsed: URL
        try {
          parsed = new URL(trimmedSrc, document.baseURI)
        } catch (_error) {
          // Record malformed script URLs as explicit verification failures.
          failures.push(`Malformed script src "${trimmedSrc}"`)
          continue
        }
        if (parsed.origin !== window.location.origin) continue
        const targetUrl = `${parsed.origin}${parsed.pathname}${parsed.search}`
        if (seenScriptUrls.has(targetUrl)) continue
        seenScriptUrls.add(targetUrl)
        scriptCount += 1
        const res = await fetchUrl(targetUrl)
        if (!res.ok || res.byteLength === 0) {
          failures.push(
            `Broken script "${targetUrl}" (HTTP ${res.status}, ${res.byteLength} bytes)`,
          )
        } else {
          resources.push({
            kind: 'script',
            url: targetUrl,
            status: res.status,
            contentType: res.contentType,
            byteLength: res.byteLength,
          })
        }
      }

      const anchors = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))
      const seenLinkUrls = new Set<string>()
      const seenFragments = new Set<string>()
      for (const anchor of anchors) {
        const rawHref = (anchor.getAttribute('href') ?? '').trim()
        if (!rawHref) continue
        if (/^(?:mailto:|tel:|javascript:|data:|blob:)/i.test(rawHref)) continue

        if (rawHref.startsWith('#')) {
          if (!arg.checkFragments) continue
          const fragId = normalizeFragment(rawHref)
          if (!fragId || seenFragments.has(`self#${fragId}`)) continue
          seenFragments.add(`self#${fragId}`)
          fragmentLinkCount += 1
          if (!hasAnchorInDoc(document, fragId)) {
            failures.push(`Broken same-page fragment link "#${fragId}"`)
          }
          continue
        }

        if (!isHttpOrigin) continue
        let parsed: URL
        try {
          parsed = new URL(rawHref, document.baseURI)
        } catch (_error) {
          // Record malformed link URLs as explicit verification failures.
          failures.push(`Malformed link href "${rawHref}"`)
          continue
        }
        if (parsed.origin !== window.location.origin) continue

        const isSamePage =
          parsed.pathname === window.location.pathname && parsed.search === window.location.search
        const fragId = arg.checkFragments ? normalizeFragment(parsed.hash) : ''
        if (isSamePage && fragId) {
          if (!seenFragments.has(`self#${fragId}`)) {
            seenFragments.add(`self#${fragId}`)
            fragmentLinkCount += 1
            if (!hasAnchorInDoc(document, fragId)) {
              failures.push(`Broken same-page fragment link "${rawHref}"`)
            }
          }
        }

        if (!arg.checkLinks) continue
        const targetUrl = `${parsed.origin}${parsed.pathname}${parsed.search}`
        let res = fetchedCache.get(targetUrl)
        if (!seenLinkUrls.has(targetUrl)) {
          seenLinkUrls.add(targetUrl)
          checkedLinkCount += 1
          res = await fetchUrl(targetUrl)
          if (!res.ok || res.byteLength === 0) {
            failures.push(
              `Broken link "${targetUrl}" (HTTP ${res.status}, ${res.byteLength} bytes)`,
            )
          } else {
            const isJson =
              parsed.pathname.toLowerCase().endsWith('.json') ||
              res.contentType.toLowerCase().includes('application/json')
            let validJson: boolean | undefined
            if (isJson && arg.validateJsonLinks) {
              jsonLinkCount += 1
              try {
                JSON.parse(res.text)
                validJson = true
              } catch (_error) {
                // Record invalid JSON responses as explicit link verification failures.
                validJson = false
                failures.push(`Invalid JSON payload at "${targetUrl}"`)
              }
            }
            resources.push({
              kind: 'link',
              url: targetUrl,
              status: res.status,
              contentType: res.contentType,
              byteLength: res.byteLength,
              ...(validJson !== undefined ? { validJson } : {}),
            })
          }
        }
        if (!isSamePage && fragId && res && res.ok) {
          const fragKey = `${targetUrl}#${fragId}`
          if (!seenFragments.has(fragKey)) {
            seenFragments.add(fragKey)
            fragmentLinkCount += 1
            const looksHtml =
              res.contentType.toLowerCase().includes('text/html') ||
              res.text.trimStart().startsWith('<')
            if (looksHtml && typeof DOMParser === 'function') {
              const parsedDoc = new DOMParser().parseFromString(res.text, 'text/html')
              if (!hasAnchorInDoc(parsedDoc, fragId)) {
                failures.push(`Broken cross-page fragment "${fragKey}"`)
              }
            }
          }
        }
      }

      return {
        pageUrl,
        hasRoot,
        hasNotes,
        attached,
        measureDefined,
        stylesheetCount,
        scriptCount,
        inlineScriptCount,
        checkedLinkCount,
        jsonLinkCount,
        fragmentLinkCount,
        hasMarginNotesCssRef,
        hasMarginNotesJsRef,
        resources,
        failures,
      }
    },
    {
      rootSelector,
      checkLinks,
      checkAssets,
      checkFragments,
      validateJsonLinks,
    },
  )

  const allFailures = [...data.failures]
  if (requireNoInlineScripts && data.inlineScriptCount > 0) {
    allFailures.push(
      `Expected zero executable inline <script> tags (strict CSP), found ${data.inlineScriptCount}`,
    )
  }

  const marginNotesCssLoaded =
    data.measureDefined ||
    data.resources.some(
      (r) => r.kind === 'stylesheet' && /margin-notes\.css(?:[?#]|$)/i.test(r.url),
    )
  const marginNotesJsLoaded =
    data.resources.some((r) => r.kind === 'script' && /margin-notes\.js(?:[?#]|$)/i.test(r.url)) ||
    data.attached

  if (checkMarginNotesAssets && data.hasRoot) {
    if (!marginNotesCssLoaded) {
      allFailures.push(
        `Expected margin-notes.css to be loaded for "${rootSelector}" so --mn-measure is defined`,
      )
    }
    if (data.hasNotes === true && !data.attached) {
      allFailures.push(
        `Expected annotated root "${rootSelector}" to mount data-mn-attached after loading margin-notes runtime`,
      )
    }
    if (data.hasNotes === false) {
      if (data.attached) {
        allFailures.push(`Plain note-free root "${rootSelector}" must not mount data-mn-attached`)
      }
      if (data.hasMarginNotesJsRef) {
        allFailures.push('Plain note-free page must not load margin-notes.js')
      }
    }
  }

  for (const matcher of options.requiredResources ?? []) {
    const found = data.resources.some((r) => matchesResourceMatcher(r.url, matcher))
    if (!found) {
      allFailures.push(`Missing required page resource matching ${String(matcher)}`)
    }
  }

  for (const matcher of options.forbiddenResources ?? []) {
    const hit = data.resources.find((r) => matchesResourceMatcher(r.url, matcher))
    if (hit) {
      allFailures.push(`Forbidden page resource present (${String(matcher)}): ${hit.url}`)
    }
  }

  assertCondition(
    allFailures.length === 0,
    `Page link/asset integrity failed on "${data.pageUrl}": ${allFailures.join('; ')}`,
  )

  const result: MarginNotesLinksAndAssetsResult = {
    pageUrl: data.pageUrl,
    stylesheetCount: data.stylesheetCount,
    scriptCount: data.scriptCount,
    inlineScriptCount: data.inlineScriptCount,
    checkedLinkCount: data.checkedLinkCount,
    jsonLinkCount: data.jsonLinkCount,
    fragmentLinkCount: data.fragmentLinkCount,
    failedCount: 0,
    hasNotes: data.hasNotes,
    marginNotesCssLoaded,
    marginNotesJsLoaded,
    resources: data.resources,
  }
  recordOptionalHelperMeasurements(options, 'margin-notes-links-assets', result)
  return result
}

/** Observed DOM state for one canonical `[data-mn-note]` element (in gutter or phone panel). */
export interface MarginNotesObservedNote {
  readonly id: string
  readonly kind: string
  readonly where: string
  readonly inGutter: boolean
  readonly inPanel: boolean
  readonly hidden: boolean
  readonly homeRowId: string
}

/** Observed DOM state for one annotated `[data-mn-block]` or `[data-mn-target]` element. */
export interface MarginNotesObservedTarget {
  readonly id: string | null
  readonly rowId: string
  readonly noteIds: readonly string[]
  readonly missingNoteIds: readonly string[]
  readonly marked: boolean
  readonly pinned: boolean
}

/** Options for {@link observeMarginNotesState}. */
export interface MarginNotesObserveOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
}

/** Structured DOM snapshot returned by {@link observeMarginNotesState} and {@link assertMarginNotesRelationships}. */
export interface MarginNotesObservedState {
  readonly found: boolean
  readonly attached: boolean
  readonly hasNotes: boolean
  readonly panelOpen: boolean
  readonly canonicalNoteCount: number
  readonly duplicateNoteIds: readonly string[]
  readonly notes: readonly MarginNotesObservedNote[]
  readonly gutterNoteIds: readonly string[]
  readonly panelNoteIds: readonly string[]
  readonly visibleNoteIds: readonly string[]
  readonly hiddenNoteIds: readonly string[]
  readonly targets: readonly MarginNotesObservedTarget[]
  readonly multiNoteTargets: readonly MarginNotesObservedTarget[]
  readonly danglingTargetLinks: ReadonlyArray<{
    readonly targetId: string | null
    readonly rowId: string
    readonly missingNoteId: string
  }>
  readonly misplacedPanelNotes: readonly string[]
}

/** Options for {@link assertMarginNotesRelationships}. */
export interface MarginNotesRelationshipsOptions
  extends MarginNotesObserveOptions, MarginNotesCheckRecordingOptions {
  /** Require at least one target referencing 2 or more space-separated note IDs in `data-mn-notes`. */
  readonly requireMultiNoteTarget?: boolean
  /** Require at least one hidden canonical note (for example a default-off kind). */
  readonly requireHiddenNotes?: boolean
  /** Assert whether `[data-mn-panel]` currently has `data-mn-open`. */
  readonly expectPanelOpen?: boolean
  /** Require at least one canonical note currently relocated into `[data-mn-panel]`. */
  readonly requirePanelNotes?: boolean
  /** Require every canonical note to currently sit in its gutter (`data-mn-where="gutter"`). */
  readonly requireAllInGutter?: boolean
}

/**
 * Observes live margin-notes DOM across gutter and phone panel: parses space-separated
 * `data-mn-notes`, tracks hidden default-off notes, and reports panel relocation
 * (`data-mn-open`, `data-mn-where="panel"` vs `"gutter"`).
 *
 * @param page - Playwright `Page` (or compatible test page).
 * @param options - Optional root selector (`'[data-mn-root]'`).
 * @returns Structured {@link MarginNotesObservedState} snapshot.
 */
export async function observeMarginNotesState(
  page: MarginNotesPageLike,
  options: MarginNotesObserveOptions = {},
): Promise<MarginNotesObservedState> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  return page.evaluate((selector: string) => {
    const root = document.querySelector<HTMLElement>(selector)
    if (!root) {
      return {
        found: false,
        attached: false,
        hasNotes: false,
        panelOpen: false,
        canonicalNoteCount: 0,
        duplicateNoteIds: [],
        notes: [],
        gutterNoteIds: [],
        panelNoteIds: [],
        visibleNoteIds: [],
        hiddenNoteIds: [],
        targets: [],
        multiNoteTargets: [],
        danglingTargetLinks: [],
        misplacedPanelNotes: [],
      }
    }
    const panel = root.querySelector<HTMLElement>('[data-mn-panel]')
    const panelOpen = Boolean(panel && panel.hasAttribute('data-mn-open'))
    const rawNotes = Array.from(root.querySelectorAll<HTMLElement>('[data-mn-note]'))
    const seenIds = new Set<string>()
    const duplicateNoteIds: string[] = []
    const notes: MarginNotesObservedNote[] = []
    const gutterNoteIds: string[] = []
    const panelNoteIds: string[] = []
    const visibleNoteIds: string[] = []
    const hiddenNoteIds: string[] = []
    const misplacedPanelNotes: string[] = []

    for (const el of rawNotes) {
      const id = el.getAttribute('data-mn-note') ?? ''
      if (id) {
        if (seenIds.has(id)) duplicateNoteIds.push(id)
        seenIds.add(id)
      }
      const kind = el.getAttribute('data-mn-kind') ?? ''
      const where = el.getAttribute('data-mn-where') ?? ''
      const inPanel = Boolean(panel && el.parentElement === panel)
      const inGutter = Boolean(el.closest('[data-mn-sticky]'))
      const hidden = Boolean(el.hidden)
      const homeRowId = el.getAttribute('data-mn-home') ?? ''
      notes.push({ id, kind, where, inGutter, inPanel, hidden, homeRowId })
      if (inPanel) panelNoteIds.push(id)
      if (inGutter) gutterNoteIds.push(id)
      if (hidden) hiddenNoteIds.push(id)
      else visibleNoteIds.push(id)
      if (
        (where === 'panel' && !inPanel) ||
        (inPanel && where !== 'panel') ||
        (where === 'gutter' && !inGutter) ||
        (inGutter && where !== 'gutter')
      ) {
        misplacedPanelNotes.push(id || '(unnamed)')
      }
    }

    const rawTargets = Array.from(
      root.querySelectorAll<HTMLElement>(
        '[data-mn-block][data-mn-notes], [data-mn-target][data-mn-notes]',
      ),
    )
    const targets: MarginNotesObservedTarget[] = []
    const multiNoteTargets: MarginNotesObservedTarget[] = []
    const danglingTargetLinks: Array<{
      targetId: string | null
      rowId: string
      missingNoteId: string
    }> = []

    for (const el of rawTargets) {
      const targetId = el.getAttribute('id')
      const rowId = el.closest<HTMLElement>('[data-mn-row]')?.getAttribute('data-mn-row') ?? ''
      const noteIds = (el.getAttribute('data-mn-notes') ?? '').trim().split(/\s+/).filter(Boolean)
      const missingNoteIds = noteIds.filter((id) => !seenIds.has(id))
      for (const missingNoteId of missingNoteIds) {
        danglingTargetLinks.push({ targetId, rowId, missingNoteId })
      }
      const observed: MarginNotesObservedTarget = {
        id: targetId,
        rowId,
        noteIds,
        missingNoteIds,
        marked: el.hasAttribute('data-mn-marked'),
        pinned: el.hasAttribute('data-mn-pinned'),
      }
      targets.push(observed)
      if (noteIds.length >= 2) multiNoteTargets.push(observed)
    }

    return {
      found: true,
      attached: root.hasAttribute('data-mn-attached'),
      hasNotes: root.hasAttribute('data-mn-has-notes'),
      panelOpen,
      canonicalNoteCount: rawNotes.length,
      duplicateNoteIds,
      notes,
      gutterNoteIds,
      panelNoteIds,
      visibleNoteIds,
      hiddenNoteIds,
      targets,
      multiNoteTargets,
      danglingTargetLinks,
      misplacedPanelNotes,
    }
  }, rootSelector)
}

/**
 * Verifies canonical `[data-mn-note]` uniqueness, space-separated `data-mn-notes` links, hidden
 * notes, and phone panel relocation (`data-mn-where="panel"` in open `[data-mn-panel]` vs
 * `"gutter"` in `[data-mn-sticky]`), throwing on dangling IDs, duplicates, or container mismatches.
 *
 * @param page - Playwright `Page` (or compatible test page).
 * @param options - Optional multi-ID, hidden-note, and panel assertions.
 * @returns Verified {@link MarginNotesObservedState} snapshot.
 */
export async function assertMarginNotesRelationships(
  page: MarginNotesPageLike,
  options: MarginNotesRelationshipsOptions = {},
): Promise<MarginNotesObservedState> {
  const state = await observeMarginNotesState(page, options)
  assertCondition(state.found, 'Expected [data-mn-root] element to exist on the page')
  assertCondition(
    state.duplicateNoteIds.length === 0,
    `Duplicate canonical [data-mn-note] IDs found: ${state.duplicateNoteIds.join(', ')}`,
  )
  assertCondition(
    state.danglingTargetLinks.length === 0,
    `Dangling data-mn-notes references: ${state.danglingTargetLinks
      .map((d) => `${(d.targetId ?? d.rowId) || 'target'} -> ${d.missingNoteId}`)
      .join(', ')}`,
  )
  assertCondition(
    state.misplacedPanelNotes.length === 0,
    `Notes have mismatched data-mn-where vs gutter/panel DOM container: ${state.misplacedPanelNotes.join(', ')}`,
  )
  if (state.panelOpen) {
    assertCondition(
      state.panelNoteIds.length > 0,
      'Expected open [data-mn-panel][data-mn-open] to hold at least one relocated [data-mn-note]',
    )
  } else if (state.attached) {
    assertCondition(
      state.panelNoteIds.length === 0,
      `Expected closed [data-mn-panel] to hold zero notes, found: ${state.panelNoteIds.join(', ')}`,
    )
  }
  if (options.requireMultiNoteTarget) {
    assertCondition(
      state.multiNoteTargets.length > 0,
      'Expected at least one target with multiple space-separated note IDs in data-mn-notes',
    )
  }
  if (options.requireHiddenNotes) {
    assertCondition(
      state.hiddenNoteIds.length > 0,
      'Expected at least one hidden canonical [data-mn-note][hidden] element',
    )
  }
  if (options.expectPanelOpen !== undefined) {
    assertCondition(
      state.panelOpen === options.expectPanelOpen,
      `Expected [data-mn-panel] open=${String(options.expectPanelOpen)}, got ${String(state.panelOpen)}`,
    )
  }
  if (options.requirePanelNotes) {
    assertCondition(
      state.panelNoteIds.length > 0,
      'Expected at least one canonical note relocated into [data-mn-panel]',
    )
  }
  if (options.requireAllInGutter) {
    assertCondition(
      state.panelNoteIds.length === 0 && state.gutterNoteIds.length === state.canonicalNoteCount,
      `Expected all ${state.canonicalNoteCount} canonical notes in gutter, got gutter=${state.gutterNoteIds.length} panel=${state.panelNoteIds.length}`,
    )
  }
  recordOptionalHelperMeasurements(options, 'margin-notes-relationships', state)
  return state
}

/** Options for {@link assertMarginNotesScrollBehavior}. */
export interface MarginNotesScrollOptions extends MarginNotesCheckRecordingOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Maximum allowed vertical alignment drift in pixels under desktop scroll (defaults to `4`). */
  readonly maxAlignmentDriftPx?: number
  /** Require the page to actually be vertically scrollable (`scrollHeight > innerHeight`, defaults to `false`). */
  readonly requireScrollable?: boolean
  /** On desktop, require at least one tall row to exercise sticky travel while scrolled (defaults to `false`). */
  readonly requireStickyTravel?: boolean
  /** On phone, require at least one active-section panel transition while scrolling across rows (defaults to `false`). */
  readonly requireSectionTransition?: boolean
  /** Maximum milliseconds to poll for scroll-driven panel updates on phones (defaults to `1500`). */
  readonly transitionTimeoutMs?: number
}

/** One desktop row scroll sample recorded by {@link assertMarginNotesScrollBehavior}. */
export interface MarginNotesScrollDesktopSample {
  readonly rowId: string
  readonly scrollY: number
  readonly stickyPinned: boolean
  readonly noteTopPx: number | null
  readonly maxDriftPx: number
}

/** One phone section scroll sample recorded by {@link assertMarginNotesScrollBehavior}. */
export interface MarginNotesScrollPhoneSample {
  readonly rowId: string
  readonly scrollY: number
  readonly activePanelNoteIds: readonly string[]
  readonly canonicalNoteCount: number
}

/** Real scrolling measurements returned by {@link assertMarginNotesScrollBehavior}. */
export interface MarginNotesScrollResult {
  readonly placement: 'desktop' | 'phone'
  readonly viewportWidth: number
  readonly viewportHeight: number
  readonly scrollHeightPx: number
  readonly scrollable: boolean
  readonly maxScrollYPx: number
  readonly checkedRowCount: number
  readonly stickyRowsVerified: number
  readonly maxScrolledAlignmentDriftPx: number
  readonly sectionTransitionsVerified: number
  readonly bottomSectionActivated: boolean
  readonly canonicalNoteCount: number
  readonly restoredScrollY: number
  readonly desktopSamples: readonly MarginNotesScrollDesktopSample[]
  readonly phoneSamples: readonly MarginNotesScrollPhoneSample[]
}

/**
 * Verifies real desktop (`>= 768px`) and phone (`< 768px`) scrolling, then restores scrollY:
 * desktop checks sticky pinning near `--mn-sticky-top` and alignment (`<= maxAlignmentDriftPx`)
 * without overlap; phone checks active-section panel transitions, bottom final row, and
 * canonical relocation.
 *
 * @param page - Playwright `Page` (or compatible test page).
 * @param options - Optional thresholds, root selector, and recording options.
 * @returns Structured {@link MarginNotesScrollResult} metrics.
 */
export async function assertMarginNotesScrollBehavior(
  page: MarginNotesPageLike,
  options: MarginNotesScrollOptions = {},
): Promise<MarginNotesScrollResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const maxAlignmentDriftPx = options.maxAlignmentDriftPx ?? 4
  const transitionTimeoutMs = options.transitionTimeoutMs ?? DEFAULT_TRANSITION_TIMEOUT_MS

  const plan = await page.evaluate((selector: string) => {
    const root = document.querySelector<HTMLElement>(selector)
    if (!root) return { found: false as const }

    const resolveStickyTopPx = (el: HTMLElement): number => {
      const raw =
        getComputedStyle(el).getPropertyValue('--mn-sticky-top').trim() ||
        el.style.getPropertyValue('--mn-sticky-top').trim()
      if (!raw || raw === '0') return 0
      if (/^-?\d+(?:\.\d+)?px$/.test(raw)) {
        return Math.min(Math.max(0, parseFloat(raw)), window.innerHeight * 0.45)
      }
      const base = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
      if (/^-?\d+(?:\.\d+)?rem$/.test(raw)) {
        return Math.min(Math.max(0, parseFloat(raw) * base), window.innerHeight * 0.45)
      }
      const probe = document.createElement('div')
      probe.setAttribute('aria-hidden', 'true')
      probe.style.position = 'fixed'
      probe.style.top = 'var(--mn-sticky-top,0px)'
      probe.style.visibility = 'hidden'
      el.appendChild(probe)
      try {
        const topPx = parseFloat(getComputedStyle(probe).top)
        return Number.isFinite(topPx) && topPx > 0 ? Math.min(topPx, window.innerHeight * 0.45) : 0
      } finally {
        probe.remove()
      }
    }

    const initialScrollY = Math.round(window.scrollY || 0)
    const viewportWidth = window.innerWidth
    const viewportHeight = window.innerHeight
    const scrollHeightPx = Math.round(document.documentElement.scrollHeight)
    const maxReachableScrollY = Math.max(0, scrollHeightPx - viewportHeight)
    const readingLineTopPx = resolveStickyTopPx(root)
    const barStrip = root.querySelector<HTMLElement>('[data-mn-switches="bar"]')
    const rawStripH = barStrip ? barStrip.getBoundingClientRect().height : 0
    const stripH =
      Number.isFinite(rawStripH) && rawStripH > 0
        ? Math.min(Math.round(rawStripH), Math.round(viewportHeight * 0.35))
        : 0
    const readingBandPx = Math.max(
      0,
      Math.min(readingLineTopPx + 140, viewportHeight - stripH) - readingLineTopPx,
    )
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-mn-row]'))
    const canonicalNoteCount = root.querySelectorAll('[data-mn-note]').length

    const rowInfos = rows.map((row, index) => {
      const rowId = row.getAttribute('data-mn-row') ?? `row-${index}`
      const rowNotes = (row.getAttribute('data-mn-row-notes') ?? '')
        .trim()
        .split(/\s+/)
        .filter(Boolean)
      const prose = row.querySelector<HTMLElement>('[data-mn-prose]') ?? row
      const gutter = row.querySelector<HTMLElement>('[data-mn-gutter]')
      const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')
      const heading = row.querySelector<HTMLElement>(
        '[data-mn-prose] > [data-mn-block]:first-child > :is(h1,h2,h3,h4,h5,h6)',
      )
      const anchor = heading ?? prose
      const rowRect = row.getBoundingClientRect()
      const gutterRect = gutter?.getBoundingClientRect()
      const stickyRect = sticky?.getBoundingClientRect()
      const anchorRect = anchor.getBoundingClientRect()
      const visibleNotes = sticky
        ? Array.from(sticky.querySelectorAll<HTMLElement>('[data-mn-note]:not([hidden])'))
        : []
      let minStackHeight = 0
      for (let i = 0; i < visibleNotes.length; i += 1) {
        if (i > 0) minStackHeight += 12
        minStackHeight += visibleNotes[i]!.getBoundingClientRect().height
      }
      const prevRow = index > 0 ? rows[index - 1] : null
      const prevProse = prevRow?.querySelector<HTMLElement>('[data-mn-prose]') ?? prevRow
      const prevProseBottom = prevProse
        ? Math.round(initialScrollY + prevProse.getBoundingClientRect().bottom)
        : null
      const nextRow = index + 1 < rows.length ? rows[index + 1] : null
      const nextHeading = nextRow?.querySelector<HTMLElement>(
        '[data-mn-prose] > [data-mn-block]:first-child > :is(h1,h2,h3,h4,h5,h6)',
      )
      const nextHeadingDocTop = nextHeading
        ? Math.round(initialScrollY + nextHeading.getBoundingClientRect().top)
        : null
      const activeOnNoteIds = rowNotes.filter((id) => {
        const note = root.querySelector<HTMLElement>(`[data-mn-note=${JSON.stringify(id)}]`)
        if (!note) return false
        const kind = note.getAttribute('data-mn-kind') ?? ''
        const sw = document.querySelector<HTMLElement>(
          `[data-mn-switch][data-mn-kind=${JSON.stringify(kind)}][data-mn-for=${JSON.stringify(root.id || 'margin-notes')}]`,
        )
        return !sw || sw.getAttribute('aria-checked') === 'true'
      })
      return {
        rowId,
        hasHeading: Boolean(heading),
        rowDocTop: Math.round(initialScrollY + rowRect.top),
        gutterDocTop: Math.round(initialScrollY + (gutterRect?.top ?? rowRect.top)),
        gutterHeight: Math.round(gutterRect?.height ?? rowRect.height),
        stickyHeight: Math.round(stickyRect?.height ?? 0),
        minStackHeight: Math.round(minStackHeight),
        visibleNoteCount: visibleNotes.length,
        anchorDocTop: Math.round(initialScrollY + anchorRect.top),
        prevProseBottom,
        nextHeadingDocTop,
        rowNotes,
        activeOnNoteIds,
      }
    })

    return {
      found: true as const,
      hasNotes: root.hasAttribute('data-mn-has-notes'),
      attached: root.hasAttribute('data-mn-attached'),
      initialScrollY,
      viewportWidth,
      viewportHeight,
      scrollHeightPx,
      maxReachableScrollY,
      readingLineTopPx,
      readingBandPx,
      canonicalNoteCount,
      rowInfos,
    }
  }, rootSelector)

  assertCondition(plan.found, `Margin-notes root "${rootSelector}" was not found`)
  assertCondition(
    plan.hasNotes && plan.attached,
    `Root "${rootSelector}" must have data-mn-has-notes and data-mn-attached for scroll verification`,
  )
  const scrollable = plan.maxReachableScrollY > 4
  if (options.requireScrollable) {
    assertCondition(
      scrollable,
      `Expected a scrollable page (scrollHeight ${plan.scrollHeightPx}px > viewportHeight ${plan.viewportHeight}px)`,
    )
  }

  const isPhone = plan.viewportWidth < 768
  const scrollToY = async (y: number | 'bottom'): Promise<number> => {
    const actualY = await page.evaluate((target: number | 'bottom') => {
      const liveMax = Math.max(0, document.documentElement.scrollHeight - window.innerHeight)
      const clamped =
        target === 'bottom' ? liveMax : Math.max(0, Math.min(Math.round(target), liveMax))
      window.scrollTo(0, clamped)
      window.dispatchEvent(new Event('scroll'))
      return Math.round(window.scrollY || 0)
    }, y)
    await waitForAnimationFrames(page)
    return actualY
  }

  let maxScrollYPx = 0
  let stickyRowsVerified = 0
  let maxScrolledAlignmentDriftPx = 0
  let sectionTransitionsVerified = 0
  let bottomSectionActivated = false
  const desktopSamples: MarginNotesScrollDesktopSample[] = []
  const phoneSamples: MarginNotesScrollPhoneSample[] = []

  try {
    if (!isPhone) {
      const notedRows = plan.rowInfos.filter((r) => r.visibleNoteCount > 0)
      for (const info of notedRows) {
        // 1. Scroll so the row sits cleanly visible below readingLineTopPx (unstuck check).
        const unstuckY = Math.max(0, info.gutterDocTop - Math.round(plan.readingLineTopPx) - 32)
        const actualUnstuckY = await scrollToY(unstuckY)
        if (actualUnstuckY > maxScrollYPx) maxScrollYPx = actualUnstuckY

        const unstuckGeom = await assertMarginNotesDesktopGeometry(page, {
          rootSelector,
          maxAlignmentDriftPx,
        })
        if (unstuckGeom.maxAlignmentDriftPx > maxScrolledAlignmentDriftPx) {
          maxScrolledAlignmentDriftPx = unstuckGeom.maxAlignmentDriftPx
        }
        desktopSamples.push({
          rowId: info.rowId,
          scrollY: actualUnstuckY,
          stickyPinned: false,
          noteTopPx: null,
          maxDriftPx: unstuckGeom.maxAlignmentDriftPx,
        })

        // 2. If this row has enough scroll room for sticky travel, scroll partway down it and verify
        //    both sticky pinning near --mn-sticky-top AND aligned visible downstream targets.
        const travelRoom = info.gutterHeight - Math.max(info.minStackHeight, 48)
        const desiredStickyDelta = Math.min(140, Math.floor(travelRoom * 0.5))
        const desiredStickyY =
          info.gutterDocTop - Math.round(plan.readingLineTopPx) + desiredStickyDelta
        if (
          travelRoom >= 48 &&
          desiredStickyDelta >= 24 &&
          desiredStickyY <= plan.maxReachableScrollY
        ) {
          const actualStickyY = await scrollToY(desiredStickyY)
          if (actualStickyY > maxScrollYPx) maxScrollYPx = actualStickyY

          const stickyGeom = await assertMarginNotesDesktopGeometry(page, {
            rootSelector,
            maxAlignmentDriftPx,
          })
          if (stickyGeom.maxAlignmentDriftPx > maxScrolledAlignmentDriftPx) {
            maxScrolledAlignmentDriftPx = stickyGeom.maxAlignmentDriftPx
          }

          const stickyProbe = await page.evaluate(
            (arg: { rootSelector: string; rowId: string; readingLineTopPx: number }) => {
              const root = document.querySelector<HTMLElement>(arg.rootSelector)
              const row = root?.querySelector<HTMLElement>(
                `[data-mn-row=${JSON.stringify(arg.rowId)}]`,
              )
              const gutter = row?.querySelector<HTMLElement>('[data-mn-gutter]')
              const sticky = row?.querySelector<HTMLElement>('[data-mn-sticky]')
              const firstNote = sticky?.querySelector<HTMLElement>('[data-mn-note]:not([hidden])')
              if (!gutter || !sticky || !firstNote) {
                return { stickyPinned: false, noteTopPx: null, inBounds: false }
              }
              const gr = gutter.getBoundingClientRect()
              const sr = sticky.getBoundingClientRect()
              const nr = firstNote.getBoundingClientRect()
              const stickyPinned =
                sr.top > gr.top + 1 && Math.abs(nr.top - arg.readingLineTopPx) <= 12
              const inBounds = nr.top >= gr.top - 1 && sr.bottom <= gr.bottom + 2
              return {
                stickyPinned,
                noteTopPx: Math.round(nr.top * 10) / 10,
                inBounds,
              }
            },
            {
              rootSelector,
              rowId: info.rowId,
              readingLineTopPx: plan.readingLineTopPx,
            },
          )
          assertCondition(
            stickyProbe.inBounds,
            `Scrolled desktop sticky gutter escaped row bounds on row "${info.rowId}"`,
          )
          if (stickyProbe.stickyPinned) stickyRowsVerified += 1
          desktopSamples.push({
            rowId: info.rowId,
            scrollY: actualStickyY,
            stickyPinned: stickyProbe.stickyPinned,
            noteTopPx: stickyProbe.noteTopPx,
            maxDriftPx: stickyGeom.maxAlignmentDriftPx,
          })
        }
      }

      if (scrollable) {
        if (maxScrollYPx === 0) {
          const probeY = await scrollToY(Math.min(120, plan.maxReachableScrollY))
          if (probeY > maxScrollYPx) maxScrollYPx = probeY
        }
        assertCondition(
          maxScrollYPx > 0,
          `Page reported scrollHeight ${plan.scrollHeightPx}px > viewport ${plan.viewportHeight}px but window.scrollY could not advance`,
        )
      }
      if (options.requireStickyTravel) {
        assertCondition(
          stickyRowsVerified > 0,
          'Expected at least one tall desktop row to exercise sticky travel during scroll',
        )
      }
    } else {
      const readPhoneSnapshot = (): Promise<MarginNotesObservedState> =>
        observeMarginNotesState(page, { rootSelector })

      const activeRows = plan.rowInfos.filter((r) => r.activeOnNoteIds.length > 0)
      let prevPanelKey: string | null = null

      for (const info of activeRows) {
        const idealY = info.anchorDocTop - Math.round(plan.readingLineTopPx) - 8
        const minClearPrev =
          info.prevProseBottom !== null
            ? info.prevProseBottom - Math.round(plan.readingLineTopPx) + 2
            : 0
        let desiredY = Math.max(idealY, minClearPrev)
        if (!info.hasHeading && info.nextHeadingDocTop !== null) {
          const maxYBeforeNextHeading = Math.max(
            0,
            Math.floor(info.nextHeadingDocTop - plan.readingLineTopPx - plan.readingBandPx - 2),
          )
          if (desiredY > maxYBeforeNextHeading) {
            desiredY = Math.max(minClearPrev, maxYBeforeNextHeading)
          }
        }
        const targetY = Math.max(0, Math.min(desiredY, plan.maxReachableScrollY))
        const actualY = await scrollToY(targetY)
        if (actualY > maxScrollYPx) maxScrollYPx = actualY

        const expectedSet = new Set(info.activeOnNoteIds)
        const snap = await pollUntil(
          readPhoneSnapshot,
          (state) =>
            state.found &&
            state.misplacedPanelNotes.length === 0 &&
            state.duplicateNoteIds.length === 0 &&
            info.activeOnNoteIds.every((id) => state.panelNoteIds.includes(id)),
          { timeoutMs: transitionTimeoutMs },
        )
        assertCondition(
          snap.duplicateNoteIds.length === 0 && snap.misplacedPanelNotes.length === 0,
          `Phone scroll to row "${info.rowId}" produced invalid panel relocation state`,
        )
        assertCondition(
          snap.canonicalNoteCount === plan.canonicalNoteCount,
          `Phone canonical note count changed during scroll to "${info.rowId}" (${snap.canonicalNoteCount} vs ${plan.canonicalNoteCount})`,
        )
        const allExpectedInPanel = info.activeOnNoteIds.every((id) =>
          snap.panelNoteIds.includes(id),
        )
        if (actualY < plan.maxReachableScrollY - 2) {
          assertCondition(
            allExpectedInPanel && snap.panelNoteIds.some((id) => expectedSet.has(id)),
            `Phone scroll to row "${info.rowId}" did not activate expected panel notes ${JSON.stringify(info.activeOnNoteIds)} (got ${JSON.stringify(snap.panelNoteIds)})`,
          )
        }
        const panelKey = snap.panelNoteIds.join(',')
        if (prevPanelKey !== null && panelKey !== prevPanelKey) {
          sectionTransitionsVerified += 1
        }
        prevPanelKey = panelKey
        phoneSamples.push({
          rowId: info.rowId,
          scrollY: actualY,
          activePanelNoteIds: snap.panelNoteIds,
          canonicalNoteCount: snap.canonicalNoteCount,
        })
      }

      if (scrollable) {
        // Scroll to live document bottom twice across animation frames so any
        // panel-height ResizeObserver update to --mn-bar-space is absorbed.
        await scrollToY('bottom')
        const bottomY = await scrollToY('bottom')
        if (bottomY > maxScrollYPx) maxScrollYPx = bottomY
        assertCondition(
          maxScrollYPx > 0,
          `Phone page reported scrollHeight ${plan.scrollHeightPx}px > viewport ${plan.viewportHeight}px but window.scrollY could not advance`,
        )
        const lastActive = activeRows[activeRows.length - 1]
        if (lastActive) {
          const bottomSnap = await pollUntil(
            readPhoneSnapshot,
            (state) =>
              state.found &&
              state.misplacedPanelNotes.length === 0 &&
              lastActive.activeOnNoteIds.every((id) => state.panelNoteIds.includes(id)),
            { timeoutMs: transitionTimeoutMs },
          )
          bottomSectionActivated = lastActive.activeOnNoteIds.every((id) =>
            bottomSnap.panelNoteIds.includes(id),
          )
          assertCondition(
            bottomSectionActivated,
            `Scrolling to bottom of phone page did not activate final section "${lastActive.rowId}" notes ${JSON.stringify(lastActive.activeOnNoteIds)} (got ${JSON.stringify(bottomSnap.panelNoteIds)})`,
          )
        }

        // Scroll back to top and confirm opening section re-activates cleanly.
        await scrollToY(0)
        const firstActive = activeRows[0]
        if (firstActive && firstActive.rowDocTop < plan.viewportHeight) {
          const topSnap = await pollUntil(
            readPhoneSnapshot,
            (state) =>
              state.found &&
              firstActive.activeOnNoteIds.every((id) => state.panelNoteIds.includes(id)),
            { timeoutMs: transitionTimeoutMs },
          )
          const topKey = topSnap.panelNoteIds.join(',')
          if (prevPanelKey !== null && topKey !== prevPanelKey) {
            sectionTransitionsVerified += 1
          }
        }
      }

      if (options.requireSectionTransition) {
        assertCondition(
          sectionTransitionsVerified > 0,
          'Expected phone scrolling across sections to transition active panel notes at least once',
        )
      }
    }
  } finally {
    await scrollToY(plan.initialScrollY)
  }

  const restoredScrollY = await page.evaluate(() => Math.round(window.scrollY || 0))
  const result: MarginNotesScrollResult = {
    placement: isPhone ? 'phone' : 'desktop',
    viewportWidth: plan.viewportWidth,
    viewportHeight: plan.viewportHeight,
    scrollHeightPx: plan.scrollHeightPx,
    scrollable,
    maxScrollYPx,
    checkedRowCount: isPhone ? phoneSamples.length : desktopSamples.length,
    stickyRowsVerified,
    maxScrolledAlignmentDriftPx: round1(maxScrolledAlignmentDriftPx),
    sectionTransitionsVerified,
    bottomSectionActivated,
    canonicalNoteCount: plan.canonicalNoteCount,
    restoredScrollY,
    desktopSamples,
    phoneSamples,
  }
  recordOptionalHelperMeasurements(options, `margin-notes-${result.placement}-scroll`, result)
  return result
}

/** Union of all structured assertion results accepted by {@link formatMarginNotesMeasurement}. */
export type MarginNotesAssertionResult =
  | MarginNotesDesktopGeometryResult
  | MarginNotesHoverFocusResult
  | MarginNotesSwitchesResult
  | MarginNotesSwitchToggleResult
  | MarginNotesPhonePanelResult
  | MarginNotesTapTargetsResult
  | MarginNotesPlainDocumentResult
  | MarginNotesLinksAndAssetsResult
  | MarginNotesObservedState
  | MarginNotesScrollResult

/**
 * Formats a {@link MarginNotesMeasurementRecord} (or checkId/measured/status triple) into a
 * single runner-captured `CHECK <N> [<id>]: <measured> PASS|FAIL` line with zero em-dashes.
 */
export function formatMarginNotesCheckLine(
  record: Pick<MarginNotesMeasurementRecord, 'checkId' | 'status' | 'measured'>,
): string {
  const verdict = record.status === 'pass' ? 'PASS' : 'FAIL'
  const trimmedId = record.checkId.trim()
  const numWithId =
    /^(?:CHECK\s*#?\s*|#)?([1-9]\d*)(?:\s*[[(]\s*(chk-[a-f0-9]{8,16}|[a-f0-9]{16})\s*[\])])?$/i.exec(
      trimmedId,
    )
  if (numWithId) {
    const n = numWithId[1]!
    const id = numWithId[2]?.toLowerCase()
    const prefix = id ? `CHECK ${n} [${id}]` : `CHECK ${n}`
    return `${prefix}: ${record.measured} ${verdict}`
  }
  const idOnly = /^[[(]?\s*(chk-[a-f0-9]{8,16}|[a-f0-9]{16})\s*[\])]?$/i.exec(trimmedId)
  if (idOnly) {
    return `[${idOnly[1]!.toLowerCase()}]: ${record.measured} ${verdict}`
  }
  return `${trimmedId}: ${record.measured} ${verdict}`
}

/**
 * Formats any `assertMarginNotes*` result into a {@link MarginNotesMeasurementRecord} with
 * structured metrics and a `mol-check` summary line.
 *
 * @param checkId - Stable check id (e.g. `'CHECK 12 [chk-a1b2c3d4]'` or helper name).
 * @param result - Result returned by an `assertMarginNotes*` helper.
 * @param assertion - Optional assertion description.
 * @returns Structured {@link MarginNotesMeasurementRecord}.
 */
export function formatMarginNotesMeasurement(
  checkId: string,
  result: MarginNotesAssertionResult,
  assertion?: string,
): MarginNotesMeasurementRecord {
  const buildRecord = (
    measured: string,
    resolvedAssertion: string,
    metrics: Readonly<Record<string, number | boolean | string | null>>,
  ): MarginNotesMeasurementRecord => ({
    checkId,
    status: 'pass',
    measured,
    assertion: resolvedAssertion,
    summary: formatMarginNotesCheckLine({ checkId, status: 'pass', measured }),
    metrics,
  })
  if ('proseWidthPx' in result && 'gutterWidthPx' in result) {
    return buildRecord(
      `viewport=${result.viewportWidth}px prose=${result.proseWidthPx}px/${result.typography.proseFontSizePx}px ` +
        `gutter=${result.gutterWidthPx}px(${result.placement.gutterSide}) notes=${result.checkedNoteCount} ` +
        `noteFont=${result.typography.noteFontSizePx ?? 0}px drift=${result.maxAlignmentDriftPx}px ` +
        `overlaps=${result.noteOverlapCount}/${result.proseOverlapCount} clipped=${result.clippedNoteCount} ` +
        `overflow=${result.horizontalOverflowPx}px`,
      assertion ?? 'desktop margin-notes geometry, alignment, typography scale, and placement pass',
      {
        viewportWidth: result.viewportWidth,
        proseWidthPx: result.proseWidthPx,
        gutterWidthPx: result.gutterWidthPx,
        checkedNoteCount: result.checkedNoteCount,
        maxAlignmentDriftPx: result.maxAlignmentDriftPx,
        noteOverlapCount: result.noteOverlapCount,
        proseOverlapCount: result.proseOverlapCount,
        clippedNoteCount: result.clippedNoteCount,
        horizontalOverflowPx: result.horizontalOverflowPx,
        proseFontSizePx: result.typography.proseFontSizePx,
        noteFontSizePx: result.typography.noteFontSizePx,
        noteScaleRatio: result.typography.noteScaleRatio,
        notesSmallerThanProse: result.typography.notesSmallerThanProse,
        distinctKindAccents: result.typography.distinctKindAccents,
        readingLineTopPx: result.readingLineTopPx,
      },
    )
  }
  if ('blockHoverEmphasizesNote' in result) {
    const paintedPart = result.paintedStyles
      ? ` paintedEmphasis=${result.paintedStyles.noteEmphasisChanged} paintedTint=${result.paintedStyles.targetTintChanged} restored=${result.paintedStyles.restoredToBaseline}`
      : ''
    return buildRecord(
      `note="${result.noteId}" kind="${result.kindId}" blockHover=${result.blockHoverEmphasizesNote} ` +
        `blockFocus=${result.blockFocusEmphasizesNote} noteHover=${result.noteHoverTintsBlock} ` +
        `noteFocus=${result.noteFocusTintsBlock} tint="${result.tintColor}" cleanedUp=${result.cleanedUp}${paintedPart}`,
      assertion ??
        'desktop two-way hover and keyboard focus emphasis, tint, painted style changes, and blur cleanup pass',
      {
        noteId: result.noteId,
        kindId: result.kindId,
        blockHoverEmphasizesNote: result.blockHoverEmphasizesNote,
        blockFocusEmphasizesNote: result.blockFocusEmphasizesNote,
        noteHoverTintsBlock: result.noteHoverTintsBlock,
        noteFocusTintsBlock: result.noteFocusTintsBlock,
        tintColor: result.tintColor,
        cleanedUp: result.cleanedUp,
        ...(result.paintedStyles
          ? {
              noteEmphasisChanged: result.paintedStyles.noteEmphasisChanged,
              targetTintChanged: result.paintedStyles.targetTintChanged,
              stylesRestoredToBaseline: result.paintedStyles.restoredToBaseline,
            }
          : {}),
      },
    )
  }
  if ('results' in result && 'kindIds' in result) {
    return buildRecord(
      `placement="${result.placement}" kinds=${result.kindIds.length}(${result.kindIds.join(',')}) ` +
        `toggled=${result.results.length} synced=${result.results.every((r) => r.synchronizedSwitchCount > 0)}`,
      assertion ?? 'all margin-notes switches toggle visibility and stay aria-checked synchronized',
      {
        placement: result.placement,
        kindCount: result.kindIds.length,
        kinds: result.kindIds.join(','),
        toggledCount: result.results.length,
      },
    )
  }
  if ('initialChecked' in result && 'toggledChecked' in result) {
    return buildRecord(
      `kind="${result.kindId}" placement="${result.placement}" synced=${result.synchronizedSwitchCount} ` +
        `notes=${result.noteCount} visible=${result.visibleNotesBefore}->${result.visibleNotesAfterToggle}->${result.visibleNotesFinal}`,
      assertion ?? 'margin-notes switch toggles aria-checked and note visibility cleanly',
      {
        kindId: result.kindId,
        placement: result.placement,
        initialChecked: result.initialChecked,
        toggledChecked: result.toggledChecked,
        finalChecked: result.finalChecked,
        synchronizedSwitchCount: result.synchronizedSwitchCount,
        noteCount: result.noteCount,
        visibleNotesBefore: result.visibleNotesBefore,
        visibleNotesAfterToggle: result.visibleNotesAfterToggle,
        visibleNotesFinal: result.visibleNotesFinal,
      },
    )
  }
  if ('barHeightPx' in result && 'dismissVerified' in result) {
    return buildRecord(
      `viewport=${result.viewportWidth}x${result.viewportHeight} bar=${result.barHeightPx}px ` +
        `gap=${result.barBottomGapPx}px panel=${result.panelOpenHeightPx ?? 0}px ` +
        `notes=${result.canonicalNoteCount} tapVisible=${result.tapRevealVisiblePx ?? 0}px ` +
        `dismiss=${Number(result.dismissVerified.secondTap)}/${Number(result.dismissVerified.escape)}/${Number(result.dismissVerified.dismissButton)} ` +
        `overflow=${result.horizontalOverflowPx}px`,
      assertion ?? 'phone touch bar, 30vh panel, tap reveal, and dismissal paths pass',
      {
        viewportWidth: result.viewportWidth,
        viewportHeight: result.viewportHeight,
        barHeightPx: result.barHeightPx,
        barBottomGapPx: result.barBottomGapPx,
        barSpaceReservedPx: result.barSpaceReservedPx,
        panelOpenHeightPx: result.panelOpenHeightPx,
        canonicalNoteCount: result.canonicalNoteCount,
        readingLineTopPx: result.readingLineTopPx,
        onStateVisiblePx: result.onStateVisiblePx,
        tapRevealVisiblePx: result.tapRevealVisiblePx,
        dismissSecondTap: result.dismissVerified.secondTap,
        dismissEscape: result.dismissVerified.escape,
        dismissButton: result.dismissVerified.dismissButton,
        horizontalOverflowPx: result.horizontalOverflowPx,
      },
    )
  }
  if ('minWidthPx' in result && 'minHeightPx' in result) {
    return buildRecord(
      `placement="${result.placement}" checked=${result.checkedCount} min=${result.minWidthPx}x${result.minHeightPx}px`,
      assertion ?? 'all visible touch targets meet minimum accessible dimensions',
      {
        viewportWidth: result.viewportWidth,
        placement: result.placement,
        checkedCount: result.checkedCount,
        minWidthPx: result.minWidthPx,
        minHeightPx: result.minHeightPx,
      },
    )
  }
  if ('gutterCount' in result && 'switchCount' in result) {
    return buildRecord(
      `viewport=${result.viewportWidth}px root=${result.rootWidthPx}px prose=${result.proseFontSizePx}px ` +
        `measure="${result.measure}" gutters=${result.gutterCount} switches=${result.switchCount} ` +
        `bars=${result.barCount} notes=${result.noteCount} overflow=${result.horizontalOverflowPx}px`,
      assertion ??
        'plain note-free document renders centered prose with shared scale and zero margin-notes chrome',
      {
        viewportWidth: result.viewportWidth,
        rootWidthPx: result.rootWidthPx,
        centeredOffsetPx: result.centeredOffsetPx,
        measure: result.measure,
        proseFontSizePx: result.proseFontSizePx,
        proseLineHeightPx: result.proseLineHeightPx,
        gutterCount: result.gutterCount,
        switchCount: result.switchCount,
        barCount: result.barCount,
        noteCount: result.noteCount,
        horizontalOverflowPx: result.horizontalOverflowPx,
      },
    )
  }
  if ('canonicalNoteCount' in result && 'danglingTargetLinks' in result) {
    return buildRecord(
      `notes=${result.canonicalNoteCount} gutter=${result.gutterNoteIds.length} ` +
        `panel=${result.panelNoteIds.length} panelOpen=${result.panelOpen} ` +
        `visible=${result.visibleNoteIds.length} hidden=${result.hiddenNoteIds.length} ` +
        `multiTargets=${result.multiNoteTargets.length} dangling=${result.danglingTargetLinks.length}`,
      assertion ??
        'canonical margin notes, space-separated data-mn-notes links, and gutter/panel relocation stay consistent',
      {
        canonicalNoteCount: result.canonicalNoteCount,
        gutterNoteCount: result.gutterNoteIds.length,
        panelNoteCount: result.panelNoteIds.length,
        panelOpen: result.panelOpen,
        visibleNoteCount: result.visibleNoteIds.length,
        hiddenNoteCount: result.hiddenNoteIds.length,
        multiNoteTargetCount: result.multiNoteTargets.length,
        danglingTargetLinkCount: result.danglingTargetLinks.length,
      },
    )
  }
  if ('desktopSamples' in result && 'phoneSamples' in result) {
    return buildRecord(
      `placement="${result.placement}" scrollable=${result.scrollable} maxScrollY=${result.maxScrollYPx}px ` +
        `rows=${result.checkedRowCount} stickyRows=${result.stickyRowsVerified} ` +
        `drift=${result.maxScrolledAlignmentDriftPx}px transitions=${result.sectionTransitionsVerified} ` +
        `bottomActive=${result.bottomSectionActivated}`,
      assertion ??
        'real scroll behavior preserves desktop sticky alignment and phone section-following panel updates',
      {
        placement: result.placement,
        viewportWidth: result.viewportWidth,
        viewportHeight: result.viewportHeight,
        scrollHeightPx: result.scrollHeightPx,
        scrollable: result.scrollable,
        maxScrollYPx: result.maxScrollYPx,
        checkedRowCount: result.checkedRowCount,
        stickyRowsVerified: result.stickyRowsVerified,
        maxScrolledAlignmentDriftPx: result.maxScrolledAlignmentDriftPx,
        sectionTransitionsVerified: result.sectionTransitionsVerified,
        bottomSectionActivated: result.bottomSectionActivated,
        canonicalNoteCount: result.canonicalNoteCount,
      },
    )
  }
  return buildRecord(
    `stylesheets=${result.stylesheetCount} scripts=${result.scriptCount} ` +
      `inlineScripts=${result.inlineScriptCount} links=${result.checkedLinkCount} ` +
      `json=${result.jsonLinkCount} fragments=${result.fragmentLinkCount} ` +
      `failed=${result.failedCount} mnCss=${result.marginNotesCssLoaded} mnJs=${result.marginNotesJsLoaded}`,
    assertion ??
      'all page stylesheets, scripts, links, fragments, and published artifacts resolve cleanly',
    {
      stylesheetCount: result.stylesheetCount,
      scriptCount: result.scriptCount,
      inlineScriptCount: result.inlineScriptCount,
      checkedLinkCount: result.checkedLinkCount,
      jsonLinkCount: result.jsonLinkCount,
      fragmentLinkCount: result.fragmentLinkCount,
      failedCount: result.failedCount,
      marginNotesCssLoaded: result.marginNotesCssLoaded,
      marginNotesJsLoaded: result.marginNotesJsLoaded,
    },
  )
}

/**
 * Wraps a {@link MarginNotesMeasurementRecord} in a Playwright `mol-check`
 * annotation object ready for `testInfo.annotations.push(...)`.
 *
 * @param record - Measurement record returned by {@link formatMarginNotesMeasurement}.
 * @returns Playwright annotation envelope.
 */
export function toMarginNotesAnnotation(
  record: MarginNotesMeasurementRecord,
): MarginNotesTestAnnotation {
  return {
    type: 'mol-check',
    description: JSON.stringify(record),
  }
}

/**
 * Formats an assertion result, pushes a `mol-check` annotation onto `testInfo.annotations` when
 * provided, and logs one summary line for explicit CHECK refs (or `options.emitStdout: true`).
 *
 * @param testInfo - Optional Playwright `TestInfo`.
 * @param checkId - Stable check identifier.
 * @param result - Result from an `assertMarginNotes*` helper.
 * @param assertion - Optional description.
 * @param options - Optional stdout override.
 * @returns Recorded {@link MarginNotesMeasurementRecord}.
 */
export function recordMarginNotesMeasurement(
  testInfo: MarginNotesTestInfoLike | undefined,
  checkId: string,
  result: MarginNotesAssertionResult,
  assertion?: string,
  options?: { readonly emitStdout?: boolean },
): MarginNotesMeasurementRecord {
  const record = formatMarginNotesMeasurement(checkId, result, assertion)
  if (testInfo) {
    testInfo.annotations.push(toMarginNotesAnnotation(record))
  }
  const emitStdout =
    options?.emitStdout ?? (testInfo !== undefined && isExplicitMarginNotesCheckRef(checkId))
  if (emitStdout) {
    console.log(record.summary)
  }
  return record
}

/** Explicit per-check CHECK numbers or stable manifest IDs for {@link verifyMarginNotesDesktopPage}. */
export interface MarginNotesDesktopPageCheckIds {
  readonly geometry?: MarginNotesCheckIdInput
  readonly hoverFocus?: MarginNotesCheckIdInput
  readonly switches?: MarginNotesCheckIdInput
  readonly tapTargets?: MarginNotesCheckIdInput
  readonly assets?: MarginNotesCheckIdInput
  /** Alias for `assets` (links, stylesheets, scripts, fragments, and published JSON artifacts). */
  readonly links?: MarginNotesCheckIdInput
  /** Check ID(s) bound to {@link assertMarginNotesScrollBehavior} (also enables the scroll step when set). */
  readonly scroll?: MarginNotesCheckIdInput
}

/** Options for {@link verifyMarginNotesDesktopPage}. */
export interface MarginNotesDesktopPageOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Options forwarded to {@link assertMarginNotesDesktopGeometry}. */
  readonly geometry?: Omit<
    MarginNotesDesktopGeometryOptions,
    | 'rootSelector'
    | 'verifyHoverFocus'
    | 'testInfo'
    | 'checkId'
    | 'hoverFocusCheckId'
    | 'emitStdout'
  >
  /** Run {@link assertMarginNotesHoverFocus} (defaults to `true`; pass `false` to skip or options to customize). */
  readonly hoverFocus?:
    | boolean
    | Omit<MarginNotesHoverFocusOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Run {@link assertMarginNotesSwitches} (defaults to `true`; pass `false` to skip or options to customize). */
  readonly switches?:
    | boolean
    | Omit<MarginNotesSwitchesOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Run {@link assertMarginNotesTapTargets} (defaults to `true`; pass `false` to skip or options to customize). */
  readonly tapTargets?:
    | boolean
    | Omit<MarginNotesTapTargetsOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Run {@link assertMarginNotesLinksAndAssets} (defaults to `true`; pass `false` to skip or options to customize). */
  readonly assets?:
    | boolean
    | Omit<MarginNotesLinksAndAssetsOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Run {@link assertMarginNotesScrollBehavior} (runs when truthy or when `checkIds.scroll` is provided). */
  readonly scroll?:
    boolean | Omit<MarginNotesScrollOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Optional Playwright `TestInfo` onto which structured `mol-check` annotations are pushed. */
  readonly testInfo?: MarginNotesTestInfoLike
  /** Explicit CHECK numbers or stable manifest IDs (e.g. `'CHECK 12 [chk-a1b2c3d4]'`) bound per verification step. */
  readonly checkIds?: MarginNotesDesktopPageCheckIds
  /** Override stdout `CHECK ... PASS` emission for bound check IDs. */
  readonly emitStdout?: boolean
  /** Prefix used for fallback `checkId` values when `checkIds` omits a step (defaults to `'margin-notes-desktop'`). */
  readonly checkIdPrefix?: string
}

/** Aggregate result returned by {@link verifyMarginNotesDesktopPage}. */
export interface MarginNotesDesktopPageResult {
  readonly geometry: MarginNotesDesktopGeometryResult
  readonly hoverFocus?: MarginNotesHoverFocusResult
  readonly switches?: MarginNotesSwitchesResult
  readonly tapTargets?: MarginNotesTapTargetsResult
  readonly assets?: MarginNotesLinksAndAssetsResult
  readonly scroll?: MarginNotesScrollResult
  readonly measurements: readonly MarginNotesMeasurementRecord[]
}

/**
 * Composed desktop (`>= 768px`) annotated-page verifier: runs geometry/typography, two-way
 * hover/focus, side switches, `>= 44px` tap targets, links/assets, and optional scroll checks,
 * recording `mol-check` annotations onto `options.testInfo` via `options.checkIds`.
 *
 * @param page - Playwright `Page` (or compatible test page).
 * @param options - Sub-check options, `checkIds`, and `testInfo`.
 * @returns Combined results and {@link MarginNotesMeasurementRecord} list.
 */
export async function verifyMarginNotesDesktopPage(
  page: MarginNotesPageLike,
  options: MarginNotesDesktopPageOptions = {},
): Promise<MarginNotesDesktopPageResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const prefix = options.checkIdPrefix ?? 'margin-notes-desktop'
  const measurements: MarginNotesMeasurementRecord[] = []
  const recordStep = (
    primaryId: MarginNotesCheckIdInput | undefined,
    aliasId: MarginNotesCheckIdInput | undefined,
    fallbackId: string,
    result: MarginNotesAssertionResult,
  ): void => {
    const resolved = resolveMarginNotesCheckIds(primaryId, aliasId, fallbackId)
    const shouldEmit =
      options.emitStdout ??
      (resolved.explicit && resolved.ids.some((id) => isExplicitMarginNotesCheckRef(id)))
    for (const id of resolved.ids) {
      measurements.push(
        recordMarginNotesMeasurement(options.testInfo, id, result, undefined, {
          emitStdout: shouldEmit,
        }),
      )
    }
  }

  const geometry = await assertMarginNotesDesktopGeometry(page, {
    ...options.geometry,
    rootSelector,
    verifyHoverFocus: false,
  })
  recordStep(options.checkIds?.geometry, undefined, `${prefix}-geometry`, geometry)

  let hoverFocus: MarginNotesHoverFocusResult | undefined
  if (options.hoverFocus !== false) {
    hoverFocus = await assertMarginNotesHoverFocus(page, {
      ...(typeof options.hoverFocus === 'object' ? options.hoverFocus : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.hoverFocus, undefined, `${prefix}-hover-focus`, hoverFocus)
  }

  let switches: MarginNotesSwitchesResult | undefined
  if (options.switches !== false) {
    switches = await assertMarginNotesSwitches(page, {
      ...(typeof options.switches === 'object' ? options.switches : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.switches, undefined, `${prefix}-switches`, switches)
  }

  let tapTargets: MarginNotesTapTargetsResult | undefined
  if (options.tapTargets !== false) {
    tapTargets = await assertMarginNotesTapTargets(page, {
      ...(typeof options.tapTargets === 'object' ? options.tapTargets : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.tapTargets, undefined, `${prefix}-tap-targets`, tapTargets)
  }

  let assets: MarginNotesLinksAndAssetsResult | undefined
  if (options.assets !== false) {
    assets = await assertMarginNotesLinksAndAssets(page, {
      ...(typeof options.assets === 'object' ? options.assets : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.assets, options.checkIds?.links, `${prefix}-assets`, assets)
  }

  let scroll: MarginNotesScrollResult | undefined
  if (options.scroll || (options.scroll !== false && options.checkIds?.scroll !== undefined)) {
    scroll = await assertMarginNotesScrollBehavior(page, {
      ...(typeof options.scroll === 'object' ? options.scroll : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.scroll, undefined, `${prefix}-scroll`, scroll)
  }

  return {
    geometry,
    ...(hoverFocus !== undefined ? { hoverFocus } : {}),
    ...(switches !== undefined ? { switches } : {}),
    ...(tapTargets !== undefined ? { tapTargets } : {}),
    ...(assets !== undefined ? { assets } : {}),
    ...(scroll !== undefined ? { scroll } : {}),
    measurements,
  }
}

/** Explicit per-check CHECK numbers or stable manifest IDs for {@link verifyMarginNotesPhonePage}. */
export interface MarginNotesPhonePageCheckIds {
  readonly panel?: MarginNotesCheckIdInput
  /** Alias for `panel` (`assertMarginNotesPhonePanel`). */
  readonly phonePanel?: MarginNotesCheckIdInput
  readonly switches?: MarginNotesCheckIdInput
  readonly tapTargets?: MarginNotesCheckIdInput
  readonly assets?: MarginNotesCheckIdInput
  /** Alias for `assets` (links, stylesheets, scripts, fragments, and published JSON artifacts). */
  readonly links?: MarginNotesCheckIdInput
  /** Check ID(s) bound to {@link assertMarginNotesScrollBehavior} (also enables the scroll step when set). */
  readonly scroll?: MarginNotesCheckIdInput
}

/** Options for {@link verifyMarginNotesPhonePage}. */
export interface MarginNotesPhonePageOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Options forwarded to {@link assertMarginNotesPhonePanel}. */
  readonly panel?: Omit<
    MarginNotesPhonePanelOptions,
    'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'
  >
  /** Run {@link assertMarginNotesSwitches} on the phone bar (defaults to `true`; pass `false` to skip). */
  readonly switches?:
    | boolean
    | Omit<MarginNotesSwitchesOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Run {@link assertMarginNotesTapTargets} (defaults to `true`; pass `false` to skip or customize). */
  readonly tapTargets?:
    | boolean
    | Omit<MarginNotesTapTargetsOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Run {@link assertMarginNotesLinksAndAssets} (defaults to `true`; pass `false` to skip or customize). */
  readonly assets?:
    | boolean
    | Omit<MarginNotesLinksAndAssetsOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Run {@link assertMarginNotesScrollBehavior} (runs when truthy or when `checkIds.scroll` is provided). */
  readonly scroll?:
    boolean | Omit<MarginNotesScrollOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Optional Playwright `TestInfo` onto which structured `mol-check` annotations are pushed. */
  readonly testInfo?: MarginNotesTestInfoLike
  /** Explicit CHECK numbers or stable manifest IDs (e.g. `'CHECK 22 [chk-a1b2c3d4]'`) bound per verification step. */
  readonly checkIds?: MarginNotesPhonePageCheckIds
  /** Override stdout `CHECK ... PASS` emission for bound check IDs. */
  readonly emitStdout?: boolean
  /** Prefix used for fallback `checkId` values when `checkIds` omits a step (defaults to `'margin-notes-phone'`). */
  readonly checkIdPrefix?: string
}

/** Aggregate result returned by {@link verifyMarginNotesPhonePage}. */
export interface MarginNotesPhonePageResult {
  readonly panel: MarginNotesPhonePanelResult
  readonly switches?: MarginNotesSwitchesResult
  readonly tapTargets?: MarginNotesTapTargetsResult
  readonly assets?: MarginNotesLinksAndAssetsResult
  readonly scroll?: MarginNotesScrollResult
  readonly measurements: readonly MarginNotesMeasurementRecord[]
}

/**
 * Composed phone touch (`< 768px`, `hasTouch: true`) verifier: checks fixed bar + `--mn-bar-space`,
 * `30vh` canonical panel relocation, tap reveal + 3 dismiss paths, bar switches, `>= 44px` touch
 * targets, links/assets, and optional scroll, recording results onto `options.testInfo`.
 *
 * @param page - Touch Playwright `Page` (or compatible test page).
 * @param options - Sub-check options, `checkIds`, and `testInfo`.
 * @returns Combined results and {@link MarginNotesMeasurementRecord} list.
 */
export async function verifyMarginNotesPhonePage(
  page: MarginNotesPageLike,
  options: MarginNotesPhonePageOptions = {},
): Promise<MarginNotesPhonePageResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const prefix = options.checkIdPrefix ?? 'margin-notes-phone'
  const measurements: MarginNotesMeasurementRecord[] = []
  const recordStep = (
    primaryId: MarginNotesCheckIdInput | undefined,
    aliasId: MarginNotesCheckIdInput | undefined,
    fallbackId: string,
    result: MarginNotesAssertionResult,
  ): void => {
    const resolved = resolveMarginNotesCheckIds(primaryId, aliasId, fallbackId)
    const shouldEmit =
      options.emitStdout ??
      (resolved.explicit && resolved.ids.some((id) => isExplicitMarginNotesCheckRef(id)))
    for (const id of resolved.ids) {
      measurements.push(
        recordMarginNotesMeasurement(options.testInfo, id, result, undefined, {
          emitStdout: shouldEmit,
        }),
      )
    }
  }

  const panel = await assertMarginNotesPhonePanel(page, {
    ...options.panel,
    rootSelector,
  })
  recordStep(options.checkIds?.panel, options.checkIds?.phonePanel, `${prefix}-panel`, panel)

  let switches: MarginNotesSwitchesResult | undefined
  if (options.switches !== false) {
    switches = await assertMarginNotesSwitches(page, {
      ...(typeof options.switches === 'object' ? options.switches : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.switches, undefined, `${prefix}-switches`, switches)
  }

  let tapTargets: MarginNotesTapTargetsResult | undefined
  if (options.tapTargets !== false) {
    tapTargets = await assertMarginNotesTapTargets(page, {
      ...(typeof options.tapTargets === 'object' ? options.tapTargets : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.tapTargets, undefined, `${prefix}-tap-targets`, tapTargets)
  }

  let assets: MarginNotesLinksAndAssetsResult | undefined
  if (options.assets !== false) {
    assets = await assertMarginNotesLinksAndAssets(page, {
      ...(typeof options.assets === 'object' ? options.assets : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.assets, options.checkIds?.links, `${prefix}-assets`, assets)
  }

  let scroll: MarginNotesScrollResult | undefined
  if (options.scroll || (options.scroll !== false && options.checkIds?.scroll !== undefined)) {
    scroll = await assertMarginNotesScrollBehavior(page, {
      ...(typeof options.scroll === 'object' ? options.scroll : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.scroll, undefined, `${prefix}-scroll`, scroll)
  }

  return {
    panel,
    ...(switches !== undefined ? { switches } : {}),
    ...(tapTargets !== undefined ? { tapTargets } : {}),
    ...(assets !== undefined ? { assets } : {}),
    ...(scroll !== undefined ? { scroll } : {}),
    measurements,
  }
}

/** Explicit per-check CHECK numbers or stable manifest IDs for {@link verifyMarginNotesPlainPage}. */
export interface MarginNotesPlainPageCheckIds {
  readonly plain?: MarginNotesCheckIdInput
  /** Alias for `plain` (`assertMarginNotesPlainDocument`). */
  readonly document?: MarginNotesCheckIdInput
  readonly assets?: MarginNotesCheckIdInput
  /** Alias for `assets` (links, stylesheets, scripts, fragments, and published JSON artifacts). */
  readonly links?: MarginNotesCheckIdInput
}

/** Options for {@link verifyMarginNotesPlainPage}. */
export interface MarginNotesPlainPageOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Options forwarded to {@link assertMarginNotesPlainDocument}. */
  readonly plain?: Omit<
    MarginNotesPlainDocumentOptions,
    'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'
  >
  /** Optional annotated-page prose font size to assert shared typography scale parity against. */
  readonly expectedProseFontSizePx?: number
  /** Allowed tolerance in pixels when comparing `expectedProseFontSizePx` (defaults to `1`). */
  readonly proseFontSizeTolerancePx?: number
  /** Run {@link assertMarginNotesLinksAndAssets} (defaults to `true`; pass `false` to skip or customize). */
  readonly assets?:
    | boolean
    | Omit<MarginNotesLinksAndAssetsOptions, 'rootSelector' | 'testInfo' | 'checkId' | 'emitStdout'>
  /** Optional Playwright `TestInfo` onto which structured `mol-check` annotations are pushed. */
  readonly testInfo?: MarginNotesTestInfoLike
  /** Explicit CHECK numbers or stable manifest IDs (e.g. `'CHECK 18 [chk-a1b2c3d4]'`) bound per verification step. */
  readonly checkIds?: MarginNotesPlainPageCheckIds
  /** Override stdout `CHECK ... PASS` emission for bound check IDs. */
  readonly emitStdout?: boolean
  /** Prefix used for fallback `checkId` values when `checkIds` omits a step (defaults to `'margin-notes-plain'`). */
  readonly checkIdPrefix?: string
}

/** Aggregate result returned by {@link verifyMarginNotesPlainPage}. */
export interface MarginNotesPlainPageResult {
  readonly plain: MarginNotesPlainDocumentResult
  readonly proseScaleMatched: boolean
  readonly assets?: MarginNotesLinksAndAssetsResult
  readonly measurements: readonly MarginNotesMeasurementRecord[]
}

/**
 * Composed plain note-free page verifier: asserts centered `[data-mn-root]` without
 * `data-mn-has-notes`/`data-mn-attached`, zero gutter/bar/switches/notes, optional
 * `expectedProseFontSizePx` parity, and `margin-notes.css` loaded without `margin-notes.js`.
 *
 * @param page - Playwright `Page` (or compatible test page).
 * @param options - Parity, link/asset, `checkIds`, and `testInfo` options.
 * @returns Combined plain results and {@link MarginNotesMeasurementRecord} list.
 */
export async function verifyMarginNotesPlainPage(
  page: MarginNotesPageLike,
  options: MarginNotesPlainPageOptions = {},
): Promise<MarginNotesPlainPageResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const prefix = options.checkIdPrefix ?? 'margin-notes-plain'
  const tolerance = options.proseFontSizeTolerancePx ?? 1
  const measurements: MarginNotesMeasurementRecord[] = []
  const recordStep = (
    primaryId: MarginNotesCheckIdInput | undefined,
    aliasId: MarginNotesCheckIdInput | undefined,
    fallbackId: string,
    result: MarginNotesAssertionResult,
  ): void => {
    const resolved = resolveMarginNotesCheckIds(primaryId, aliasId, fallbackId)
    const shouldEmit =
      options.emitStdout ??
      (resolved.explicit && resolved.ids.some((id) => isExplicitMarginNotesCheckRef(id)))
    for (const id of resolved.ids) {
      measurements.push(
        recordMarginNotesMeasurement(options.testInfo, id, result, undefined, {
          emitStdout: shouldEmit,
        }),
      )
    }
  }

  const plain = await assertMarginNotesPlainDocument(page, {
    ...options.plain,
    rootSelector,
  })

  let proseScaleMatched = true
  if (options.expectedProseFontSizePx !== undefined) {
    const delta = Math.abs(plain.proseFontSizePx - options.expectedProseFontSizePx)
    proseScaleMatched = delta <= tolerance
    assertCondition(
      proseScaleMatched,
      `Plain document prose font size ${plain.proseFontSizePx}px differs from expected ${options.expectedProseFontSizePx}px by ${round1(delta)}px (max ${tolerance}px)`,
    )
  }

  recordStep(options.checkIds?.plain, options.checkIds?.document, `${prefix}-document`, plain)

  let assets: MarginNotesLinksAndAssetsResult | undefined
  if (options.assets !== false) {
    assets = await assertMarginNotesLinksAndAssets(page, {
      ...(typeof options.assets === 'object' ? options.assets : {}),
      rootSelector,
    })
    recordStep(options.checkIds?.assets, options.checkIds?.links, `${prefix}-assets`, assets)
  }

  return {
    plain,
    proseScaleMatched,
    ...(assets !== undefined ? { assets } : {}),
    measurements,
  }
}
