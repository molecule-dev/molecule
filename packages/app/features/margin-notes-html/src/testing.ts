/**
 * Framework-free, dependency-free Playwright-compatible assertions for
 * `@molecule/app-margin-notes-html`.
 *
 * Uses structural `MarginNotesPageLike` / `MarginNotesLocatorLike` interfaces
 * directly assignable from Playwright `Page` and `Locator` without adding a
 * runtime dependency on Playwright. Every assertion returns a structured
 * measurement object so Playwright tests and reporters can inspect or record
 * actual measured values directly without custom DOM probe scripts.
 *
 * @example
 * ```typescript
 * import { expect, test } from '@playwright/test'
 * import {
 *   assertMarginNotesDesktopGeometry,
 *   assertMarginNotesPhonePanel,
 *   assertMarginNotesPlainDocument,
 *   assertMarginNotesSwitchToggle,
 *   assertMarginNotesTapTargets,
 * } from '@molecule/app-margin-notes-html/testing'
 *
 * test('verifies desktop, phone, and plain margin-notes layouts', async ({ browser }, testInfo) => {
 *   const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } })
 *   await desktop.goto('/posts/annotated/')
 *
 *   const geom = await assertMarginNotesDesktopGeometry(desktop)
 *   const toggle = await assertMarginNotesSwitchToggle(desktop, 'provenance')
 *   const desktopTargets = await assertMarginNotesTapTargets(desktop)
 *
 *   testInfo.annotations.push({
 *     type: 'mol-check',
 *     description: JSON.stringify({
 *       checkId: 'desktop-geometry',
 *       measured: `${geom.proseWidthPx}px/${geom.gutterWidthPx}px drift=${geom.maxAlignmentDriftPx}px`,
 *       assertion: 'desktop prose >= 240px, gutter >= 120px, zero overlap, drift <= 4px',
 *     }),
 *   })
 *   expect(toggle.synchronizedSwitchCount).toBeGreaterThan(0)
 *   expect(desktopTargets.minHeightPx).toBeGreaterThanOrEqual(44)
 *
 *   await desktop.goto('/posts/plain/')
 *   const plain = await assertMarginNotesPlainDocument(desktop)
 *   expect(plain.gutterCount).toBe(0)
 *   await desktop.close()
 *
 *   const phoneCtx = await browser.newContext({
 *     viewport: { width: 390, height: 844 },
 *     hasTouch: true,
 *     isMobile: true,
 *   })
 *   const phone = await phoneCtx.newPage()
 *   await phone.goto('/posts/annotated/')
 *   const panel = await assertMarginNotesPhonePanel(phone, { requireTapKind: true })
 *   const phoneTargets = await assertMarginNotesTapTargets(phone)
 *   expect(panel.canonicalNoteCount).toBeGreaterThan(0)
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
}

/** Minimal structural keyboard interface compatible with Playwright `Keyboard`. */
export interface MarginNotesKeyboardLike {
  press(key: string): Promise<void>
}

/** Minimal structural page interface compatible with Playwright `Page`. */
export interface MarginNotesPageLike {
  evaluate<R, Arg>(pageFunction: (arg: Arg) => R | Promise<R>, arg: Arg): Promise<R>
  evaluate<R>(pageFunction: () => R | Promise<R>): Promise<R>
  locator(selector: string): MarginNotesLocatorLike
  viewportSize?(): { width: number; height: number } | null
  keyboard?: MarginNotesKeyboardLike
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
}

/** Per-note alignment drift measurement recorded by {@link assertMarginNotesDesktopGeometry}. */
export interface MarginNotesAlignmentDriftMeasurement {
  readonly noteId: string
  readonly driftPx: number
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
  readonly maxAlignmentDriftPx: number
  readonly alignmentDrifts: readonly MarginNotesAlignmentDriftMeasurement[]
  readonly noteOverlapCount: number
  readonly proseOverlapCount: number
  readonly clippedNoteCount: number
  readonly horizontalOverflowPx: number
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
}

/** Dismissal paths verified during {@link assertMarginNotesPhonePanel}. */
export interface MarginNotesPhoneDismissVerification {
  readonly secondTap: boolean
  readonly escape: boolean
  readonly dismissButton: boolean
}

/** Result returned by {@link assertMarginNotesPhonePanel}. */
export interface MarginNotesPhonePanelResult {
  readonly viewportWidth: number
  readonly horizontalOverflowPx: number
  readonly canonicalNoteCount: number
  readonly verifiedTapKindId: string | null
  readonly verifiedNoteId: string | null
  readonly onStateVisiblePx: number | null
  readonly tapRevealVisiblePx: number | null
  readonly dismissVerified: MarginNotesPhoneDismissVerification
}

/** Options for {@link assertMarginNotesTapTargets}. */
export interface MarginNotesTapTargetsOptions {
  /** CSS selector for the layout root (defaults to `'[data-mn-root]'`). */
  readonly rootSelector?: string
  /** Minimum accessible touch target width and height in pixels (defaults to `44`). */
  readonly minSizePx?: number
}

/** Measured touch target dimensions for one visible control. */
export interface MarginNotesTapTargetMeasurement {
  readonly label: string
  readonly widthPx: number
  readonly heightPx: number
}

/** Measurements returned by {@link assertMarginNotesTapTargets}. */
export interface MarginNotesTapTargetsResult {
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
  readonly rootWidthPx: number
  readonly measure: string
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
 * Verifies desktop (`>= 768px`) margin-notes geometry: prose column width,
 * gutter width, sticky positioning without clipping ancestors, note-to-target
 * vertical alignment, zero overlapping sticky notes, zero prose-column overlap,
 * and zero horizontal page overflow.
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional selector and geometry tolerances.
 * @returns Measured desktop geometry summary.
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

  const data = await page.evaluate(
    (arg: { rootSelector: string }) => {
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      if (!root) return { found: false as const }

      const rootId = root.id || 'margin-notes'
      const bar = root.querySelector<HTMLElement>('[data-mn-bar]')
      const side = document.querySelector<HTMLElement>(
        `[data-mn-switches="side"][data-mn-for=${JSON.stringify(rootId)}]`,
      )
      const alignMode = root.getAttribute('data-mn-align') ?? 'row'
      const collisionMode = root.getAttribute('data-mn-collision') ?? 'space-targets'
      const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-mn-row]'))

      let proseWidthPx = 0
      let gutterWidthPx = 0
      let stickyChecked = false
      const blockingAncestors: string[] = []
      const rowDisplayValues: string[] = []
      const stickyPositions: string[] = []
      const noteOverlaps: string[] = []
      const proseOverlaps: string[] = []
      const clippedNotes: string[] = []
      const alignmentDrifts: Array<{ noteId: string; drift: number }> = []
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
          note,
          rect: note.getBoundingClientRect(),
        }))

        const seenTargets = new Set<HTMLElement>()
        for (let i = 0; i < noteBoxes.length; i += 1) {
          const cur = noteBoxes[i]!
          checkedNoteCount += 1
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

  return {
    viewportWidth: data.viewportWidth,
    proseWidthPx: data.proseWidthPx,
    gutterWidthPx: data.gutterWidthPx,
    rowCount: data.rowCount,
    alignMode: data.alignMode,
    collisionMode: data.collisionMode,
    checkedNoteCount: data.checkedNoteCount,
    maxAlignmentDriftPx: Math.round(worstDrift),
    alignmentDrifts: data.alignmentDrifts.map((item) => ({
      noteId: item.noteId,
      driftPx: Math.round(item.drift * 10) / 10,
    })),
    noteOverlapCount: data.noteOverlaps.length,
    proseOverlapCount: data.proseOverlaps.length,
    clippedNoteCount: data.clippedNotes.length,
    horizontalOverflowPx: data.horizontalOverflowPx,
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
 * Verifies phone (`< 768px`, e.g. `390px`) bottom bar and panel behavior:
 * bottom bar visible, side switches hidden, zero horizontal overflow, single
 * canonical note DOM nodes, scroll-following panel visibility when a tap kind
 * is switched ON, and off-state tap-to-reveal + dismissal (second tap, Escape,
 * and Hide notes).
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional selector and tap-kind options.
 * @returns Phone panel verification summary.
 */
export async function assertMarginNotesPhonePanel(
  page: MarginNotesPageLike,
  options: MarginNotesPhonePanelOptions = {},
): Promise<MarginNotesPhonePanelResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const maxHorizontalOverflowPx = options.maxHorizontalOverflowPx ?? 1

  const initial = await page.evaluate(
    (arg: { rootSelector: string; tapKindId?: string; targetSelector?: string }) => {
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      if (!root) return { found: false as const }
      const rootId = root.id || 'margin-notes'
      const bar = root.querySelector<HTMLElement>('[data-mn-bar]')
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
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        attached: root.hasAttribute('data-mn-attached'),
        barVisible: Boolean(bar && getComputedStyle(bar).display !== 'none'),
        sideHidden: !side || getComputedStyle(side).display === 'none',
        canonicalNoteCount: allNotes.length,
        duplicateIds,
        horizontalOverflowPx: Math.round(document.documentElement.scrollWidth - window.innerWidth),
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

  if (!initial.chosenTapKind || !initial.targetNoteId || !initial.resolvedTargetSelector) {
    assertCondition(
      !options.requireTapKind,
      'Expected a tap-kind note target on the page, but none was found',
    )
    return {
      viewportWidth: initial.viewportWidth,
      horizontalOverflowPx: initial.horizontalOverflowPx,
      canonicalNoteCount: initial.canonicalNoteCount,
      verifiedTapKindId: null,
      verifiedNoteId: null,
      onStateVisiblePx: null,
      tapRevealVisiblePx: null,
      dismissVerified: {
        secondTap: false,
        escape: false,
        dismissButton: false,
      },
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
    readonly dismissHidden: boolean
  }

  const measureNoteInPanel = (noteId: string): Promise<PanelNoteMeasure> =>
    page.evaluate(
      (arg: { rootSelector: string; noteId: string }) => {
        const r = document.querySelector<HTMLElement>(arg.rootSelector)
        const panel = r?.querySelector<HTMLElement>('[data-mn-panel]')
        const note = r?.querySelector<HTMLElement>(`[data-mn-note=${JSON.stringify(arg.noteId)}]`)
        if (!panel || !note) {
          return {
            open: false,
            inPanel: false,
            where: '',
            visiblePx: 0,
            noteHeight: 0,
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
        return {
          open: panel.hasAttribute('data-mn-open'),
          inPanel,
          where: note.getAttribute('data-mn-where') ?? '',
          visiblePx,
          noteHeight: noteRect.height,
          dismissHidden: dismiss ? Boolean(dismiss.hidden) : true,
        }
      },
      { rootSelector, noteId },
    )

  const scrollTargetIntoView = async (): Promise<void> => {
    await page.evaluate(
      (arg: { rootSelector: string; targetSelector: string }) => {
        const r = document.querySelector<HTMLElement>(arg.rootSelector)
        const el = r?.querySelector<HTMLElement>(arg.targetSelector)
        el?.scrollIntoView({ block: 'start' })
      },
      { rootSelector, targetSelector },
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
    await waitForSettle(page, 260)
    const afterTap = await measureNoteInPanel(targetNoteId)
    assertCondition(
      afterTap.open && afterTap.inPanel && !afterTap.dismissHidden,
      `Tapping target did not reveal note "${targetNoteId}" and Hide notes button`,
    )
    assertCondition(
      afterTap.visiblePx >= Math.min(32, Math.max(8, afterTap.noteHeight - 2)),
      `Tapped note "${targetNoteId}" is scrolled out of view inside the phone panel (${Math.round(afterTap.visiblePx)}px visible)`,
    )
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
    horizontalOverflowPx: initial.horizontalOverflowPx,
    canonicalNoteCount: initial.canonicalNoteCount,
    verifiedTapKindId: tapKindId,
    verifiedNoteId: targetNoteId,
    onStateVisiblePx,
    tapRevealVisiblePx,
    dismissVerified: {
      secondTap: secondTapDismissed,
      escape: escapeDismissed,
      dismissButton: dismissButtonDismissed,
    },
  }
}

/**
 * Verifies every visible margin-notes switch and dismiss control meets the
 * minimum touch-target size (`>= 44px` by default).
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional root selector and minimum touch target size.
 * @returns Minimum measured width and height across checked controls.
 */
export async function assertMarginNotesTapTargets(
  page: MarginNotesPageLike,
  options: MarginNotesTapTargetsOptions = {},
): Promise<MarginNotesTapTargetsResult> {
  const rootSelector = options.rootSelector ?? '[data-mn-root]'
  const minSizePx = options.minSizePx ?? 44

  const data = await page.evaluate(
    (arg: { rootSelector: string }) => {
      const root = document.querySelector<HTMLElement>(arg.rootSelector)
      if (!root) return { found: false as const }
      const rootId = root.id || 'margin-notes'
      const controls = [
        ...Array.from(
          document.querySelectorAll<HTMLElement>(
            `[data-mn-switch][data-mn-for=${JSON.stringify(rootId)}]`,
          ),
        ),
        ...Array.from(root.querySelectorAll<HTMLElement>('[data-mn-dismiss]')),
      ]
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
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        visible,
      }
    },
    { rootSelector },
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

  return {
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
 * zero switches, zero phone bar, loaded `--mn-measure` scale, and zero
 * horizontal overflow.
 *
 * @param page - Playwright `Page` (or structurally compatible test page).
 * @param options - Optional root selector and horizontal overflow tolerance.
 * @returns Plain document measurements.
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
      return {
        found: true as const,
        hasNotes: root.hasAttribute('data-mn-has-notes'),
        attached: root.hasAttribute('data-mn-attached'),
        gutterCount: root.querySelectorAll('[data-mn-gutter]').length,
        barCount: root.querySelectorAll('[data-mn-bar]').length,
        noteCount: root.querySelectorAll('[data-mn-note]').length,
        switchCount: document.querySelectorAll(
          `[data-mn-switch][data-mn-for=${JSON.stringify(rootId)}]`,
        ).length,
        rootWidthPx: Math.round(root.getBoundingClientRect().width),
        measure: getComputedStyle(root).getPropertyValue('--mn-measure').trim(),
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
    rootWidthPx: data.rootWidthPx,
    measure: data.measure,
    gutterCount: data.gutterCount,
    switchCount: data.switchCount,
    barCount: data.barCount,
    noteCount: data.noteCount,
    horizontalOverflowPx: data.horizontalOverflowPx,
  }
}
