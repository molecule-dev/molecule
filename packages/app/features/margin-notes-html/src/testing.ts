/**
 * Framework-free, dependency-free Playwright-compatible assertions for
 * `@molecule/app-margin-notes-html`.
 *
 * Uses structural `MarginNotesPageLike` / `MarginNotesLocatorLike` interfaces
 * directly assignable from Playwright `Page` and `Locator` without adding a
 * runtime dependency on Playwright. Every assertion returns a structured
 * measurement object (typography, placement, reading-line alignment, two-way
 * hover/focus emphasis and tint, synchronized switches, tap targets, and phone
 * panel/tap dismissal) so Playwright specs verify full desktop and phone
 * behavior concisely without writing custom geometry probe boilerplate.
 *
 * @example
 * ```typescript
 * import { expect, test } from '@playwright/test'
 * import {
 *   assertMarginNotesDesktopGeometry,
 *   assertMarginNotesHoverFocus,
 *   assertMarginNotesPhonePanel,
 *   assertMarginNotesPlainDocument,
 *   assertMarginNotesSwitches,
 *   assertMarginNotesTapTargets,
 * } from '@molecule/app-margin-notes-html/testing'
 *
 * test('verifies annotated desktop, plain page, and phone touch margin-notes behavior', async ({ browser }, testInfo) => {
 *   // 1. Desktop annotated page: geometry, typography, placement, reading line, hover/focus, switches, tap targets
 *   const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } })
 *   await desktop.goto('/posts/annotated/')
 *   await desktop.locator('[data-mn-root][data-mn-attached]').waitFor()
 *
 *   const geom = await assertMarginNotesDesktopGeometry(desktop)
 *   const hover = await assertMarginNotesHoverFocus(desktop)
 *   const switches = await assertMarginNotesSwitches(desktop)
 *   const desktopTargets = await assertMarginNotesTapTargets(desktop)
 *
 *   testInfo.annotations.push({
 *     type: 'mol-check',
 *     description: JSON.stringify({
 *       checkId: 'margin-notes-desktop',
 *       measured:
 *         `prose=${geom.proseWidthPx}px/${geom.typography.proseFontSizePx}px ` +
 *         `gutter=${geom.gutterWidthPx}px note=${geom.typography.noteFontSizePx}px ` +
 *         `drift=${geom.maxAlignmentDriftPx}px readingLine=${geom.readingLineTopPx}px`,
 *       assertion: 'desktop geometry, typography scale, reading-line alignment, hover/focus, switches, and 44px targets pass',
 *     }),
 *   })
 *   expect(geom.typography.notesSmallerThanProse).toBe(true)
 *   expect(hover.cleanedUp).toBe(true)
 *   expect(switches.kindIds.length).toBeGreaterThan(0)
 *   expect(desktopTargets.minHeightPx).toBeGreaterThanOrEqual(44)
 *
 *   // 2. Plain note-free page: never wait for [data-mn-attached]; verifies shared scale and zero chrome
 *   await desktop.goto('/posts/plain/')
 *   const plain = await assertMarginNotesPlainDocument(desktop)
 *   expect(plain.gutterCount).toBe(0)
 *   expect(plain.proseFontSizePx).toBeCloseTo(geom.typography.proseFontSizePx, 1)
 *   await desktop.close()
 *
 *   // 3. Phone touch viewport: bottom bar, 30vh panel, tap reveal, all 3 dismiss paths, tap targets
 *   const phoneCtx = await browser.newContext({
 *     viewport: { width: 390, height: 844 },
 *     hasTouch: true,
 *     isMobile: true,
 *   })
 *   const phone = await phoneCtx.newPage()
 *   await phone.goto('/posts/annotated/')
 *   await phone.locator('[data-mn-root][data-mn-attached]').waitFor()
 *
 *   const panel = await assertMarginNotesPhonePanel(phone, { requireTapKind: true })
 *   const phoneTargets = await assertMarginNotesTapTargets(phone)
 *   expect(panel.canonicalNoteCount).toBeGreaterThan(0)
 *   expect(panel.dismissVerified).toEqual({ secondTap: true, escape: true, dismissButton: true })
 *   expect(phoneTargets.minHeightPx).toBeGreaterThanOrEqual(44)
 *   await phoneCtx.close()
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

/** Options for {@link assertMarginNotesDesktopGeometry}. */
export interface MarginNotesDesktopGeometryOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Maximum allowed vertical drift in pixels between a note and its target (defaults to `4`). */
  readonly maxAlignmentDriftPx?: number
  /** Minimum prose column width in pixels (defaults to `240`). */
  readonly minProseWidthPx?: number
  /** Minimum gutter column width in pixels (defaults to `120`). */
  readonly minGutterWidthPx?: number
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
export interface MarginNotesHoverFocusOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Optional explicit note id whose linked block/target and gutter note to verify. */
  readonly noteId?: string
  /** Optional explicit target selector to hover and focus (auto-detected when omitted). */
  readonly targetSelector?: string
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
export interface MarginNotesSwitchToggleOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Restore the switch to its initial state after verifying toggle ON/OFF (defaults to `true`). */
  readonly restore?: boolean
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
export interface MarginNotesSwitchesOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Explicit kind ids to verify (defaults to every active kind in `data-mn-kinds`). */
  readonly kindIds?: readonly string[]
  /** Restore every switch to its initial state after verifying toggle ON/OFF (defaults to `true`). */
  readonly restore?: boolean
}

/** Aggregate result returned by {@link assertMarginNotesSwitches}. */
export interface MarginNotesSwitchesResult {
  readonly rootId: string
  readonly placement: 'side' | 'bar'
  readonly kindIds: readonly string[]
  readonly results: readonly MarginNotesSwitchToggleResult[]
}

/** Options for {@link assertMarginNotesPhonePanel}. */
export interface MarginNotesPhonePanelOptions {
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
export interface MarginNotesTapTargetsOptions {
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
export interface MarginNotesPlainDocumentOptions {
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

/** Waits for optional transition delay plus two animation frames so DOM geometry settles. */
async function waitForSettle(page: MarginNotesPageLike, delayMs = 0): Promise<void> {
  if (delayMs > 0 && typeof page.waitForTimeout === 'function') {
    await page.waitForTimeout(delayMs)
  }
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
 * Verifies desktop (`>= 768px`) margin-notes geometry, typography, placement,
 * and reading-line alignment: prose and gutter widths, sticky positioning
 * without clipping ancestors, note-to-target alignment, zero overlapping notes,
 * zero prose overlap, prose-vs-note font scale and kind accent distinction,
 * and zero horizontal page overflow.
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional selector, typography, and geometry tolerances.
 * @returns Measured desktop geometry, typography, and placement summary.
 */
export async function assertMarginNotesDesktopGeometry(
  page: MarginNotesPageLike,
  options: MarginNotesDesktopGeometryOptions = {},
): Promise<MarginNotesDesktopGeometryResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const maxAlignmentDriftPx = options.maxAlignmentDriftPx ?? 4
  const minProseWidthPx = options.minProseWidthPx ?? 240
  const minGutterWidthPx = options.minGutterWidthPx ?? 120
  const maxHorizontalOverflowPx = options.maxHorizontalOverflowPx ?? 1
  const minNoteFontSizePx = options.minNoteFontSizePx ?? 11
  const requireNotesSmallerThanProse = options.requireNotesSmallerThanProse ?? true
  const requireDistinctKindAccents = options.requireDistinctKindAccents ?? true
  const requireSameNoteFontFamily = options.requireSameNoteFontFamily ?? false
  const requireDistinctNoteFontFamily = options.requireDistinctNoteFontFamily ?? false

  const data = await page.evaluate(
    (arg: { rootSelector: string }) => {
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

      const unwrapTarget = (el: HTMLElement): HTMLElement => {
        let cur: HTMLElement = el
        const pickFirstChild = (parent: HTMLElement): HTMLElement | null => {
          for (const child of Array.from(parent.children) as HTMLElement[]) {
            if (child.hasAttribute('data-mn-mark') || child.hidden) continue
            const cs = getComputedStyle(child)
            if (cs.display === 'none' || cs.visibility === 'hidden') continue
            return child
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

      for (const row of rows) {
        const prose = row.querySelector<HTMLElement>('[data-mn-prose]')
        const gutter = row.querySelector<HTMLElement>('[data-mn-gutter]')
        const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')
        if (!prose || !gutter || !sticky) continue

        rowDisplayValues.push(getComputedStyle(row).display)
        const proseRect = prose.getBoundingClientRect()
        const gutterRect = gutter.getBoundingClientRect()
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
          const stickyStyle = getComputedStyle(sticky)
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
        const noteBoxes = visibleNotes.map((note) => ({
          id: note.getAttribute('data-mn-note') ?? '',
          kindId: note.getAttribute('data-mn-kind') ?? '',
          note,
          rect: note.getBoundingClientRect(),
        }))

        const seenTargets = new Set<HTMLElement>()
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
            const matched = rowTargets.find((el) =>
              (el.getAttribute('data-mn-notes') ?? '').split(' ').includes(cur.id),
            )
            const rawTarget = matched ?? firstBlock
            if (rawTarget) {
              const target = unwrapTarget(rawTarget)
              if (!seenTargets.has(target)) {
                seenTargets.add(target)
                const drift = Math.abs(cur.rect.top - target.getBoundingClientRect().top)
                alignmentDrifts.push({ noteId: cur.id, drift })
              }
            }
          } else if (alignMode === 'row' && i === 0 && firstBlock) {
            const target = unwrapTarget(firstBlock)
            const drift = Math.abs(cur.rect.top - target.getBoundingClientRect().top)
            alignmentDrifts.push({ noteId: cur.id, drift })
          }
        }
      }

      return {
        found: true as const,
        viewportWidth: window.innerWidth,
        alignMode,
        collisionMode,
        rowCount: rows.length,
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        attached: root.hasAttribute('data-mn-attached'),
        barHidden: !bar || getComputedStyle(bar).display === 'none',
        sideVisible: !side || getComputedStyle(side).display !== 'none',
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
    ? await assertMarginNotesHoverFocus(page, { rootSelector })
    : undefined

  return {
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
}

/**
 * Verifies desktop two-way hover and keyboard focus coupling between a linked
 * prose target (`[data-mn-block]` or `[data-mn-target]`) and its gutter
 * `[data-mn-note]`:
 *
 * 1. Hovering the prose target sets `[data-mn-emphasis]` on the linked note.
 * 2. Focusing the prose target keeps `[data-mn-emphasis]` even when the pointer
 *    moves away onto the note (hover and focus are tracked independently).
 * 3. Hovering the gutter note sets `[data-mn-tint]` and `--mn-tint-color` on
 *    the linked prose target.
 * 4. Focusing the gutter note keeps `[data-mn-tint]` even after the pointer
 *    leaves the note, and blurring both clears all active emphasis/tint states.
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional root selector, note id, or explicit target selector.
 * @returns Structured verification summary for all two-way hover/focus transitions.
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
          (el.getAttribute('data-mn-notes') ?? '').split(' ').includes(id),
        )
        if (!target) continue
        matchedNoteId = id
        matchedKindId = note.getAttribute('data-mn-kind') ?? ''
        if (!resolvedTargetSelector) {
          resolvedTargetSelector = target.id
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
  }

  const readState = (): Promise<HoverFocusState> =>
    page.evaluate(
      (arg: { rootSelector: string; targetSelector: string; noteSelector: string }) => {
        const r = document.querySelector<HTMLElement>(arg.rootSelector)
        const target = r?.querySelector<HTMLElement>(arg.targetSelector)
        const note = r?.querySelector<HTMLElement>(arg.noteSelector)
        const tintProp = target?.style.getPropertyValue('--mn-tint-color').trim() ?? ''
        const tintBg = target ? getComputedStyle(target).backgroundColor.trim() : ''
        return {
          noteEmphasized: Boolean(note?.hasAttribute('data-mn-emphasis')),
          blockTinted: Boolean(target?.hasAttribute('data-mn-tint')),
          tintColor: tintProp || tintBg,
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

  // 1. Target hover emphasizes its linked gutter note.
  await hoverEl(targetLoc, targetSelector)
  await waitForSettle(page)
  const afterBlockHover = await readState()
  assertCondition(
    afterBlockHover.noteEmphasized,
    `Hovering target "${targetSelector}" did not set data-mn-emphasis on note "${noteId}"`,
  )

  // 2. Target keyboard focus keeps note emphasized even when pointer moves onto the gutter note,
  //    while hovering the gutter note independently tints the linked target.
  await focusEl(targetLoc, targetSelector)
  await hoverEl(noteLoc, noteSelector)
  if (!page.mouse) {
    await dispatchMouse(targetSelector, 'mouseleave')
  }
  await waitForSettle(page)
  const afterBlockFocusAndNoteHover = await readState()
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

  // 3. Blurring the target clears note emphasis.
  if (typeof targetLoc.blur === 'function') {
    await targetLoc.blur()
  } else {
    await blurActive(targetSelector)
  }
  await waitForSettle(page)
  const afterBlockBlur = await readState()
  assertCondition(
    !afterBlockBlur.noteEmphasized,
    `Blurring target "${targetSelector}" did not clear data-mn-emphasis on note "${noteId}"`,
  )

  // 4. Focusing the gutter note keeps the prose target tinted after pointer leaves the note.
  await focusEl(noteLoc, noteSelector)
  await movePointerAway(noteSelector)
  await waitForSettle(page)
  const afterNoteFocus = await readState()
  assertCondition(
    afterNoteFocus.blockTinted,
    `Focusing note "${noteId}" did not preserve data-mn-tint on target "${targetSelector}" after pointer left the note`,
  )

  // 5. Blurring the note clears all hover/focus emphasis and tint states cleanly.
  if (typeof noteLoc.blur === 'function') {
    await noteLoc.blur()
  } else {
    await blurActive(noteSelector)
  }
  await waitForSettle(page)
  const afterCleanup = await readState()
  const cleanedUp = !afterCleanup.noteEmphasized && !afterCleanup.blockTinted
  assertCondition(
    cleanedUp,
    `Expected hover/focus states to clear after blur for note "${noteId}" (emphasized=${String(afterCleanup.noteEmphasized)}, tinted=${String(afterCleanup.blockTinted)})`,
  )

  return {
    noteId,
    kindId: located.kindId,
    targetSelector,
    blockHoverEmphasizesNote: afterBlockHover.noteEmphasized,
    blockFocusEmphasizesNote: afterBlockFocusAndNoteHover.noteEmphasized,
    noteHoverTintsBlock: afterBlockFocusAndNoteHover.blockTinted,
    noteFocusTintsBlock: afterNoteFocus.blockTinted,
    tintColor: afterBlockFocusAndNoteHover.tintColor,
    cleanedUp,
  }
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
  }

  const inspect = (): Promise<{ readonly found: false } | SwitchInspection> =>
    page.evaluate(
      (arg: { rootSelector: string; kindId: string }) => {
        const root = document.querySelector<HTMLElement>(arg.rootSelector)
        if (!root) return { found: false as const }
        const rootId = root.id || 'margin-notes'
        const isPhone = window.innerWidth < 768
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

  const verifyNotesForState = (
    snap: Extract<Awaited<ReturnType<typeof inspect>>, { found: true }>,
    expectedOn: boolean,
    phase: string,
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
  }

  verifyNotesForState(before, initialChecked, 'before toggle')

  await activateControl(activeSwitch, before.isPhone)
  await waitForSettle(page, before.isPhone ? 240 : 40)

  const toggled = await inspect()
  assertCondition(toggled.found, `Margin-notes root "${rootSelector}" disappeared after toggle`)
  verifyNotesForState(toggled, !initialChecked, 'after toggle')

  let finalSnap = toggled
  let finalChecked = !initialChecked
  if (restore) {
    await activateControl(activeSwitch, before.isPhone)
    await waitForSettle(page, before.isPhone ? 240 : 40)
    const restored = await inspect()
    assertCondition(restored.found, `Margin-notes root "${rootSelector}" disappeared after restore`)
    verifyNotesForState(restored, initialChecked, 'after restore')
    finalSnap = restored
    finalChecked = initialChecked
  }

  return {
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
      const kinds = (root.getAttribute('data-mn-kinds') ?? '').split(' ').filter(Boolean)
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
      }),
    )
  }

  return {
    rootId: meta.rootId,
    placement: meta.isPhone ? 'bar' : 'side',
    kindIds,
    results,
  }
}

/**
 * Verifies phone (`< 768px`, e.g. `390px`) bottom bar and panel behavior:
 * fixed bottom bar placement and `--mn-bar-space` footer clearance, hidden
 * desktop side switches, zero horizontal overflow, single canonical note DOM
 * nodes, resolved `--mn-sticky-top` reading line, phone prose-vs-panel-note
 * typography, `30vh` panel height bound, scroll-following panel visibility when
 * a tap kind is switched ON, and off-state tap-to-reveal + dismissal (second
 * tap, `Escape`, and Hide notes).
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional selector, typography, and tap-kind options.
 * @returns Phone panel, placement, reading-line, and typography measurements.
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

      const tapKinds = (root.getAttribute('data-mn-tap-kinds') ?? '').split(' ').filter(Boolean)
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
            .split(' ')
            .find((id) => kindByNote.get(id) === chosenTapKind)
          if (noteId) {
            targetNoteId = noteId
            if (!resolvedTargetSelector) {
              resolvedTargetSelector = `[data-mn-block][data-mn-notes~=${JSON.stringify(noteId)}], [data-mn-target][data-mn-notes~=${JSON.stringify(noteId)}]`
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
    return {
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
  }

  const tapKindId = initial.chosenTapKind
  const targetNoteId = initial.targetNoteId
  const targetSelector = initial.resolvedTargetSelector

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
    readonly dismissHidden: boolean
  }

  const measureNoteInPanel = (noteId: string): Promise<PanelNoteMeasure> =>
    page.evaluate(
      (arg: { rootSelector: string; noteId: string; targetSelector: string }) => {
        const r = document.querySelector<HTMLElement>(arg.rootSelector)
        const panel = r?.querySelector<HTMLElement>('[data-mn-panel]')
        const bar = r?.querySelector<HTMLElement>('[data-mn-bar]')
        const note = r?.querySelector<HTMLElement>(`[data-mn-note=${JSON.stringify(arg.noteId)}]`)
        const targetEl = r?.querySelector<HTMLElement>(arg.targetSelector)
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
            dismissHidden: true,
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
        const pinnedTargetAboveBar =
          targetEl && targetEl.hasAttribute('data-mn-pinned') && barRect && targetRect
            ? targetRect.top < barRect.top - 2
            : null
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
          dismissHidden: dismiss ? Boolean(dismiss.hidden) : true,
        }
      },
      { rootSelector, noteId, targetSelector },
    )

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
        const topPad = arg.readingLineTopPx
        const scrollY = window.scrollY || 0
        const elDocTop = scrollY + el.getBoundingClientRect().top
        let desiredY = Math.max(0, elDocTop - topPad - 8)
        if (prevProse) {
          const prevRect = prevProse.getBoundingClientRect()
          if (prevRect.bottom > prevRect.top) {
            const minClearPrevY = Math.ceil(scrollY + prevRect.bottom - topPad) + 2
            desiredY = Math.max(desiredY, minClearPrevY)
          }
        }
        window.scrollTo(0, Math.round(desiredY))
      },
      { rootSelector, targetSelector, readingLineTopPx },
    )
    await waitForSettle(page, 260)
  }

  let currentlyChecked = initial.barSwitchChecked
  const setTapSwitch = async (on: boolean): Promise<void> => {
    if (currentlyChecked === on) return
    await activateControl(barSwitch, true)
    await waitForSettle(page, 260)
    currentlyChecked = on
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
    const whileOn = await measureNoteInPanel(targetNoteId)
    assertCondition(
      whileOn.open && whileOn.inPanel,
      `Phone panel did not render tap note "${targetNoteId}" when "${tapKindId}" switch is ON`,
    )
    assertCondition(
      whileOn.visiblePx >= Math.min(32, Math.max(8, whileOn.noteHeight - 2)),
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
    const whileOff = await measureNoteInPanel(targetNoteId)
    assertCondition(
      !whileOff.inPanel && whileOff.where === 'gutter',
      `Expected note "${targetNoteId}" to return to gutter when "${tapKindId}" switch is OFF`,
    )

    await activateControl(target, true)
    await waitForSettle(page, 280)
    const afterTap = await measureNoteInPanel(targetNoteId)
    assertCondition(
      afterTap.open && afterTap.inPanel && !afterTap.dismissHidden,
      `Tapping target did not reveal note "${targetNoteId}" and Hide notes button`,
    )
    assertCondition(
      afterTap.visiblePx >= Math.min(32, Math.max(8, afterTap.noteHeight - 2)),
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

    // Second tap dismisses.
    await activateControl(target, true)
    await waitForSettle(page, 120)
    const afterSecondTap = await measureNoteInPanel(targetNoteId)
    assertCondition(
      !afterSecondTap.inPanel && afterSecondTap.where === 'gutter' && afterSecondTap.dismissHidden,
      `Second tap did not dismiss revealed note "${targetNoteId}"`,
    )
    secondTapDismissed = true

    // Escape dismisses (when keyboard API is present).
    if (page.keyboard) {
      await activateControl(target, true)
      await waitForSettle(page, 120)
      await page.keyboard.press('Escape')
      await waitForSettle(page, 120)
      const afterEscape = await measureNoteInPanel(targetNoteId)
      assertCondition(
        !afterEscape.inPanel && afterEscape.where === 'gutter',
        `Escape did not dismiss revealed note "${targetNoteId}"`,
      )
      escapeDismissed = true
    }

    // Hide notes button dismisses.
    await activateControl(target, true)
    await waitForSettle(page, 120)
    await activateControl(dismissBtn, true)
    await waitForSettle(page, 120)
    const afterDismissBtn = await measureNoteInPanel(targetNoteId)
    assertCondition(
      !afterDismissBtn.inPanel && afterDismissBtn.where === 'gutter',
      `Clicking [data-mn-dismiss] did not dismiss revealed note "${targetNoteId}"`,
    )
    dismissButtonDismissed = true
  } finally {
    await setTapSwitch(initial.barSwitchChecked)
  }

  return {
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
  return {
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
    (arg: { rootSelector: string }) => {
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

  return {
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
}
