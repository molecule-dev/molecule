import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import ts from 'typescript'
import { describe, expect, it, vi } from 'vitest'

import {
  assertMarginNotesDesktopGeometry,
  assertMarginNotesHoverFocus,
  assertMarginNotesLinksAndAssets,
  assertMarginNotesPhonePanel,
  assertMarginNotesPlainDocument,
  assertMarginNotesRelationships,
  assertMarginNotesScrollBehavior,
  assertMarginNotesSwitches,
  assertMarginNotesSwitchToggle,
  assertMarginNotesTapTargets,
  formatMarginNotesCheckLine,
  formatMarginNotesMeasurement,
  type MarginNotesLocatorLike,
  type MarginNotesObservedState,
  type MarginNotesPageLike,
  type MarginNotesScrollResult,
  type MarginNotesTestInfoLike,
  observeMarginNotesState,
  recordMarginNotesMeasurement,
  toMarginNotesAnnotation,
  verifyMarginNotesDesktopPage,
  verifyMarginNotesPhonePage,
  verifyMarginNotesPlainPage,
} from '../testing.js'

function makeStubLocator(handlers?: {
  onClick?: () => void
  onHover?: () => void
  onFocus?: () => void
  onBlur?: () => void
}): MarginNotesLocatorLike {
  const loc: MarginNotesLocatorLike = {
    first: () => loc,
    nth: () => loc,
    locator: () => loc,
    count: async () => 1,
    isVisible: async () => true,
    boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 48 }),
    getAttribute: async () => null,
    click: async () => {
      handlers?.onClick?.()
    },
    ...(handlers?.onHover ? { hover: async () => handlers.onHover!() } : {}),
    ...(handlers?.onFocus ? { focus: async () => handlers.onFocus!() } : {}),
    ...(handlers?.onBlur ? { blur: async () => handlers.onBlur!() } : {}),
  }
  return loc
}

describe('@molecule/app-margin-notes-html/testing structural helpers', () => {
  it('returns structured desktop geometry, typography, placement, and reading-line measurements and fails on broken geometry or typography', async () => {
    const baseData = {
      found: true as const,
      viewportWidth: 1280,
      alignMode: 'first-target',
      collisionMode: 'space-targets',
      rowCount: 2,
      hasNotes: true,
      attached: true,
      barHidden: true,
      sideVisible: true,
      proseWidthPx: 576,
      gutterWidthPx: 288,
      gutterSide: 'right' as const,
      gutterGapPx: 40,
      readingLineTopPx: 16,
      spacedTargetCount: 1,
      minNoteGapPx: 12,
      proseFontSizePx: 20,
      proseLineHeightPx: 32,
      proseFontFamily: 'system-ui, sans-serif',
      visibleNoteStyles: [
        {
          noteId: 's1',
          kindId: 'summary',
          fontSizePx: 15,
          fontFamily: 'system-ui, sans-serif',
          accentColor: 'rgb(37, 99, 235)',
        },
        {
          noteId: 'p1',
          kindId: 'prompt',
          fontSizePx: 15,
          fontFamily: 'system-ui, sans-serif',
          accentColor: 'rgb(180, 83, 9)',
        },
      ],
      rowDisplayValues: ['grid', 'grid'],
      stickyPositions: ['sticky'],
      blockingAncestors: [] as string[],
      noteOverlaps: [] as string[],
      proseOverlaps: [] as string[],
      clippedNotes: [] as string[],
      alignmentDrifts: [
        { noteId: 's1', drift: 1.4 },
        { noteId: 'p1', drift: 2.2 },
      ],
      checkedNoteCount: 2,
      horizontalOverflowPx: 0,
    }

    const makePage = (overrides: Partial<typeof baseData>): MarginNotesPageLike => ({
      evaluate: async <R>(_fn: unknown): Promise<R> => ({ ...baseData, ...overrides }) as R,
      locator: () => makeStubLocator(),
    })

    await expect(assertMarginNotesDesktopGeometry(makePage({}))).resolves.toEqual({
      viewportWidth: 1280,
      proseWidthPx: 576,
      gutterWidthPx: 288,
      rowCount: 2,
      alignMode: 'first-target',
      collisionMode: 'space-targets',
      checkedNoteCount: 2,
      readingLineTopPx: 16,
      maxAlignmentDriftPx: 2,
      alignmentDrifts: [
        { noteId: 's1', driftPx: 1.4 },
        { noteId: 'p1', driftPx: 2.2 },
      ],
      noteOverlapCount: 0,
      proseOverlapCount: 0,
      clippedNoteCount: 0,
      horizontalOverflowPx: 0,
      typography: {
        proseFontSizePx: 20,
        proseLineHeightPx: 32,
        proseFontFamily: 'system-ui, sans-serif',
        noteFontSizePx: 15,
        noteFontFamily: 'system-ui, sans-serif',
        noteScaleRatio: 0.75,
        notesSmallerThanProse: true,
        notesShareProseFontFamily: true,
        uniformKindNoteSize: true,
        distinctKindAccents: true,
        kindStyles: [
          {
            kindId: 'summary',
            count: 1,
            fontSizePx: 15,
            fontFamily: 'system-ui, sans-serif',
            accentColor: 'rgb(37, 99, 235)',
          },
          {
            kindId: 'prompt',
            count: 1,
            fontSizePx: 15,
            fontFamily: 'system-ui, sans-serif',
            accentColor: 'rgb(180, 83, 9)',
          },
        ],
      },
      placement: {
        gutterSide: 'right',
        gutterGapPx: 40,
        stickyTopPx: 16,
        sideSwitchesVisible: true,
        barHidden: true,
        spacedTargetCount: 1,
        minNoteGapPx: 12,
      },
    })

    await expect(
      assertMarginNotesDesktopGeometry(makePage({ noteOverlaps: ['s1/p1(14px)'] })),
    ).rejects.toThrow(/overlap vertically/)

    await expect(
      assertMarginNotesDesktopGeometry(makePage({ proseOverlaps: ['p1(20px)'] })),
    ).rejects.toThrow(/overlap prose column/)

    await expect(
      assertMarginNotesDesktopGeometry(makePage({ clippedNotes: ['p1'] })),
    ).rejects.toThrow(/clip text vertically/)

    await expect(
      assertMarginNotesDesktopGeometry(
        makePage({ blockingAncestors: ['main(overflow-y:hidden)'] }),
      ),
    ).rejects.toThrow(/overflow-y ancestor/)

    await expect(
      assertMarginNotesDesktopGeometry(
        makePage({ alignmentDrifts: [{ noteId: 'p1', drift: 22 }] }),
      ),
    ).rejects.toThrow(/drifted 22px/)

    await expect(
      assertMarginNotesDesktopGeometry(makePage({ horizontalOverflowPx: 18 })),
    ).rejects.toThrow(/horizontal overflow/)

    // Deliberately broken typography: oversized note font, tiny unreadable note font, collapsed kind accents.
    await expect(
      assertMarginNotesDesktopGeometry(
        makePage({
          visibleNoteStyles: [
            {
              noteId: 's1',
              kindId: 'summary',
              fontSizePx: 22,
              fontFamily: 'system-ui, sans-serif',
              accentColor: 'rgb(37, 99, 235)',
            },
          ],
        }),
      ),
    ).rejects.toThrow(/render smaller than prose/)

    await expect(
      assertMarginNotesDesktopGeometry(
        makePage({
          visibleNoteStyles: [
            {
              noteId: 's1',
              kindId: 'summary',
              fontSizePx: 9,
              fontFamily: 'system-ui, sans-serif',
              accentColor: 'rgb(37, 99, 235)',
            },
          ],
        }),
      ),
    ).rejects.toThrow(/below minimum 11px/)

    await expect(
      assertMarginNotesDesktopGeometry(
        makePage({
          visibleNoteStyles: [
            {
              noteId: 's1',
              kindId: 'summary',
              fontSizePx: 15,
              fontFamily: 'system-ui, sans-serif',
              accentColor: 'rgb(37, 99, 235)',
            },
            {
              noteId: 'p1',
              kindId: 'prompt',
              fontSizePx: 15,
              fontFamily: 'system-ui, sans-serif',
              accentColor: 'rgb(37, 99, 235)',
            },
          ],
        }),
      ),
    ).rejects.toThrow(/distinct accent colors/)

    // Opt-in font family policy checks.
    await expect(
      assertMarginNotesDesktopGeometry(
        makePage({
          visibleNoteStyles: [
            {
              noteId: 's1',
              kindId: 'summary',
              fontSizePx: 15,
              fontFamily: 'Georgia, serif',
              accentColor: 'rgb(37, 99, 235)',
            },
          ],
        }),
        { requireSameNoteFontFamily: true },
      ),
    ).rejects.toThrow(/share prose font family/)

    await expect(
      assertMarginNotesDesktopGeometry(makePage({}), { requireDistinctNoteFontFamily: true }),
    ).rejects.toThrow(/distinct font family from prose/)
  })

  it('verifies two-way hover and keyboard focus coupling and fails when emphasis, tint, or cleanup breaks', async () => {
    const createHoverFocusMock = (opts?: {
      breakBlockHover?: boolean
      breakNoteHover?: boolean
      leakOnBlur?: boolean
    }): MarginNotesPageLike => {
      let blockHovered = false
      let blockFocused = false
      let noteHovered = false
      let noteFocused = false

      const makeLoc = (selector: string): MarginNotesLocatorLike => {
        const isNote = selector.includes('data-mn-note=')
        const loc: MarginNotesLocatorLike = {
          first: () => loc,
          nth: () => loc,
          locator: (child) => makeLoc(child),
          count: async () => 1,
          isVisible: async () => true,
          boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 48 }),
          getAttribute: async () => null,
          click: async () => {},
          hover: async () => {
            if (isNote) {
              blockHovered = false
              noteHovered = true
            } else {
              noteHovered = false
              blockHovered = true
            }
          },
          focus: async () => {
            if (isNote) {
              blockFocused = false
              noteFocused = true
            } else {
              noteFocused = false
              blockFocused = true
            }
          },
          blur: async () => {
            if (opts?.leakOnBlur) return
            if (isNote) noteFocused = false
            else blockFocused = false
          },
        }
        return loc
      }

      return {
        mouse: {
          move: async () => {
            blockHovered = false
            noteHovered = false
          },
        },
        locator: (sel) => makeLoc(sel),
        evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
          if (arg === undefined) return undefined as R
          const a = arg as Record<string, unknown>
          if ('type' in a) {
            const isNote = String(a.selector).includes('data-mn-note=')
            if (a.type === 'mouseleave') {
              if (isNote) noteHovered = false
              else blockHovered = false
            }
            return undefined as R
          }
          if ('noteSelector' in a) {
            const noteEmphasized = (!opts?.breakBlockHover && blockHovered) || blockFocused
            const blockTinted = (!opts?.breakNoteHover && noteHovered) || noteFocused
            return {
              noteEmphasized,
              blockTinted,
              tintColor: blockTinted ? 'var(--mn-accent-1)' : '',
            } as R
          }
          return {
            found: true,
            viewportWidth: 1280,
            hasNotes: true,
            attached: true,
            noteId: 's1',
            kindId: 'summary',
            targetSelector: '[id="b1"]',
            neutralPoint: { x: 0, y: 0 },
          } as R
        },
      }
    }

    await expect(assertMarginNotesHoverFocus(createHoverFocusMock())).resolves.toEqual({
      noteId: 's1',
      kindId: 'summary',
      targetSelector: '[id="b1"]',
      blockHoverEmphasizesNote: true,
      blockFocusEmphasizesNote: true,
      noteHoverTintsBlock: true,
      noteFocusTintsBlock: true,
      tintColor: 'var(--mn-accent-1)',
      cleanedUp: true,
    })

    await expect(
      assertMarginNotesHoverFocus(createHoverFocusMock({ breakBlockHover: true })),
    ).rejects.toThrow(/did not set data-mn-emphasis/)

    await expect(
      assertMarginNotesHoverFocus(createHoverFocusMock({ breakNoteHover: true })),
    ).rejects.toThrow(/did not set data-mn-tint/)

    await expect(
      assertMarginNotesHoverFocus(createHoverFocusMock({ leakOnBlur: true })),
    ).rejects.toThrow(/did not clear data-mn-emphasis/)
  })

  it('returns structured switch toggle and multi-kind switches measurements and rejects out-of-sync or broken toggles', async () => {
    const stateByKind: Record<string, boolean> = { summary: true, prompt: false }
    const makeSwitchPage = (): MarginNotesPageLike => {
      const makeLoc = (selector: string): MarginNotesLocatorLike => {
        const match = /data-mn-kind="([^"]+)"/.exec(selector)
        const kind = match?.[1] ?? 'prompt'
        const loc: MarginNotesLocatorLike = {
          first: () => loc,
          nth: () => loc,
          locator: (child) => makeLoc(child),
          count: async () => 1,
          isVisible: async () => true,
          boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 48 }),
          getAttribute: async () => null,
          click: async () => {
            stateByKind[kind] = !stateByKind[kind]
          },
        }
        return loc
      }
      return {
        evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
          if (arg === undefined) return undefined as R
          const a = arg as Record<string, unknown>
          if (!('kindId' in a)) {
            return {
              found: true,
              rootId: 'margin-notes',
              isPhone: false,
              hasNotes: true,
              attached: true,
              kinds: ['summary', 'prompt'],
            } as R
          }
          const kind = String(a.kindId)
          const checked = Boolean(stateByKind[kind])
          const count = kind === 'summary' ? 2 : 3
          return {
            found: true,
            rootId: 'margin-notes',
            isPhone: false,
            hasNotes: true,
            attached: true,
            switchStates: [
              { placement: 'side', role: 'switch', checked: String(checked) },
              { placement: 'bar', role: 'switch', checked: String(checked) },
            ],
            noteCount: count,
            visibleNotes: checked ? count : 0,
            panelNotes: 0,
          } as R
        },
        locator: (sel) => makeLoc(sel),
      }
    }

    await expect(assertMarginNotesSwitchToggle(makeSwitchPage(), 'prompt')).resolves.toEqual({
      kindId: 'prompt',
      placement: 'side',
      initialChecked: false,
      toggledChecked: true,
      finalChecked: false,
      synchronizedSwitchCount: 2,
      noteCount: 3,
      visibleNotesBefore: 0,
      visibleNotesAfterToggle: 3,
      visibleNotesFinal: 0,
    })

    const allSwitches = await assertMarginNotesSwitches(makeSwitchPage())
    expect(allSwitches.rootId).toBe('margin-notes')
    expect(allSwitches.placement).toBe('side')
    expect(allSwitches.kindIds).toEqual(['summary', 'prompt'])
    expect(allSwitches.results).toHaveLength(2)
    expect(allSwitches.results[0]?.initialChecked).toBe(true)
    expect(allSwitches.results[1]?.initialChecked).toBe(false)

    const badRolePage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          rootId: 'margin-notes',
          isPhone: false,
          hasNotes: true,
          attached: true,
          switchStates: [{ placement: 'side', role: 'button', checked: 'false' }],
          noteCount: 1,
          visibleNotes: 0,
          panelNotes: 0,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesSwitchToggle(badRolePage, 'prompt')).rejects.toThrow(
      /role="switch"/,
    )

    const outOfSyncPage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          rootId: 'margin-notes',
          isPhone: false,
          hasNotes: true,
          attached: true,
          switchStates: [
            { placement: 'side', role: 'switch', checked: 'true' },
            { placement: 'bar', role: 'switch', checked: 'false' },
          ],
          noteCount: 1,
          visibleNotes: 1,
          panelNotes: 0,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesSwitchToggle(outOfSyncPage, 'prompt')).rejects.toThrow(
      /out of sync/,
    )

    // Deliberately broken toggle: switch flips aria-checked, but notes stay hidden.
    let brokenChecked = false
    const stuckNotesPage: MarginNotesPageLike = {
      evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
        if (arg === undefined) return undefined as R
        return {
          found: true,
          rootId: 'margin-notes',
          isPhone: false,
          hasNotes: true,
          attached: true,
          switchStates: [{ placement: 'side', role: 'switch', checked: String(brokenChecked) }],
          noteCount: 2,
          visibleNotes: 0,
          panelNotes: 0,
        } as R
      },
      locator: () =>
        makeStubLocator({
          onClick: () => {
            brokenChecked = !brokenChecked
          },
        }),
    }
    await expect(assertMarginNotesSwitchToggle(stuckNotesPage, 'prompt')).rejects.toThrow(
      /Expected all 2 "prompt" notes visible/,
    )
  })

  it('returns structured tap-target and plain-document measurements and rejects broken controls/roots', async () => {
    const goodTargetsPage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 1280,
          hasNotes: true,
          visible: [
            { label: 'margin-notes-switch-side-summary', width: 112, height: 46 },
            { label: 'margin-notes-switch-side-prompt', width: 96, height: 44 },
          ],
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesTapTargets(goodTargetsPage)).resolves.toEqual({
      viewportWidth: 1280,
      placement: 'desktop',
      checkedCount: 2,
      minWidthPx: 96,
      minHeightPx: 44,
      controls: [
        { label: 'margin-notes-switch-side-summary', widthPx: 112, heightPx: 46 },
        { label: 'margin-notes-switch-side-prompt', widthPx: 96, heightPx: 44 },
      ],
    })

    const smallControlPage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 390,
          hasNotes: true,
          visible: [{ label: 'margin-notes-switch-bar-prompt', width: 88, height: 32 }],
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesTapTargets(smallControlPage)).rejects.toThrow(/88x32px/)

    const cleanPlainPage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 1280,
          hasNotes: false,
          attached: false,
          gutterCount: 0,
          barCount: 0,
          noteCount: 0,
          switchCount: 0,
          rootWidthPx: 576,
          centeredOffsetPx: 0,
          measure: '36rem',
          proseFontSizePx: 20,
          proseLineHeightPx: 32,
          proseFontFamily: 'system-ui, sans-serif',
          horizontalOverflowPx: 0,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesPlainDocument(cleanPlainPage)).resolves.toEqual({
      viewportWidth: 1280,
      rootWidthPx: 576,
      centeredOffsetPx: 0,
      measure: '36rem',
      proseFontSizePx: 20,
      proseLineHeightPx: 32,
      proseFontFamily: 'system-ui, sans-serif',
      gutterCount: 0,
      switchCount: 0,
      barCount: 0,
      noteCount: 0,
      horizontalOverflowPx: 0,
    })

    const dirtyPlainPage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 1280,
          hasNotes: false,
          attached: false,
          gutterCount: 0,
          barCount: 0,
          noteCount: 0,
          switchCount: 1,
          rootWidthPx: 576,
          centeredOffsetPx: 0,
          measure: '36rem',
          proseFontSizePx: 20,
          proseLineHeightPx: 32,
          proseFontFamily: 'system-ui, sans-serif',
          horizontalOverflowPx: 0,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesPlainDocument(dirtyPlainPage)).rejects.toThrow(/0 switches/)
  })

  it('returns structured phone-panel measurements and rejects overflow, duplicate nodes, non-fixed bars, oversized panels, and failed dismissal', async () => {
    let switchOn = false
    let revealed = false

    const makeSelectorLocator = (selector: string): MarginNotesLocatorLike => {
      const loc: MarginNotesLocatorLike = {
        first: () => loc,
        nth: () => loc,
        locator: (child) => makeSelectorLocator(child),
        count: async () => 1,
        isVisible: async () => true,
        boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 48 }),
        getAttribute: async () => null,
        click: async () => {
          if (selector.includes('data-mn-switch')) {
            switchOn = !switchOn
            if (!switchOn) revealed = false
          } else if (selector.includes('data-mn-dismiss')) {
            revealed = false
          } else {
            revealed = !revealed
          }
        },
      }
      return loc
    }

    const workingPhonePage: MarginNotesPageLike = {
      evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
        if (arg === undefined) return undefined as R
        const a = arg as Record<string, unknown>
        if ('noteId' in a) {
          const active = switchOn || revealed
          return {
            open: active,
            inPanel: active,
            where: active ? 'panel' : 'gutter',
            visiblePx: active ? 48 : 0,
            noteHeight: 48,
            panelHeightPx: active ? 112 : 0,
            noteFontSizePx: active ? 14.4 : null,
            noteFontFamily: active ? 'system-ui, sans-serif' : null,
            pinnedTargetAboveBar: revealed ? true : null,
            dismissHidden: !revealed,
          } as R
        }
        if ('readingLineTopPx' in a) {
          return undefined as R
        }
        return {
          found: true,
          viewportWidth: 390,
          viewportHeight: 844,
          hasNotes: true,
          attached: true,
          barVisible: true,
          barPosition: 'fixed',
          barHeightPx: 54,
          barBottomGapPx: 0,
          barSpaceReservedPx: 70,
          readingLineTopPx: 80,
          sideHidden: true,
          canonicalNoteCount: 4,
          duplicateIds: [],
          horizontalOverflowPx: 0,
          proseFontSizePx: 18,
          proseFontFamily: 'system-ui, sans-serif',
          initialPanelOpenHeightPx: null,
          initialPanelNoteFontSizePx: null,
          initialPanelNoteFontFamily: null,
          chosenTapKind: 'prompt',
          targetNoteId: 'p1',
          resolvedTargetSelector: '[data-mn-notes~="p1"]',
          barSwitchChecked: false,
        } as R
      },
      locator: (selector) => makeSelectorLocator(selector),
      keyboard: {
        press: async (key) => {
          if (key === 'Escape') revealed = false
        },
      },
    }

    await expect(
      assertMarginNotesPhonePanel(workingPhonePage, { requireTapKind: true }),
    ).resolves.toEqual({
      viewportWidth: 390,
      viewportHeight: 844,
      horizontalOverflowPx: 0,
      canonicalNoteCount: 4,
      readingLineTopPx: 80,
      barHeightPx: 54,
      barBottomGapPx: 0,
      barSpaceReservedPx: 70,
      panelOpenHeightPx: 112,
      pinnedTargetAboveBar: true,
      verifiedTapKindId: 'prompt',
      verifiedNoteId: 'p1',
      onStateVisiblePx: 48,
      tapRevealVisiblePx: 48,
      dismissVerified: {
        secondTap: true,
        escape: true,
        dismissButton: true,
      },
      typography: {
        proseFontSizePx: 18,
        proseFontFamily: 'system-ui, sans-serif',
        panelNoteFontSizePx: 14.4,
        panelNoteFontFamily: 'system-ui, sans-serif',
        panelNoteScaleRatio: 0.8,
        notesSmallerThanProse: true,
      },
    })

    const dupPhonePage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 390,
          viewportHeight: 844,
          hasNotes: true,
          attached: true,
          barVisible: true,
          barPosition: 'fixed',
          barHeightPx: 54,
          barBottomGapPx: 0,
          barSpaceReservedPx: 70,
          readingLineTopPx: 16,
          sideHidden: true,
          canonicalNoteCount: 2,
          duplicateIds: ['p1'],
          horizontalOverflowPx: 0,
          proseFontSizePx: 18,
          proseFontFamily: 'system-ui, sans-serif',
          chosenTapKind: null,
          targetNoteId: null,
          resolvedTargetSelector: null,
          barSwitchChecked: false,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesPhonePanel(dupPhonePage)).rejects.toThrow(/Duplicate canonical/)

    const overflowPhonePage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 390,
          viewportHeight: 844,
          hasNotes: true,
          attached: true,
          barVisible: true,
          barPosition: 'fixed',
          barHeightPx: 54,
          barBottomGapPx: 0,
          barSpaceReservedPx: 70,
          readingLineTopPx: 16,
          sideHidden: true,
          canonicalNoteCount: 2,
          duplicateIds: [],
          horizontalOverflowPx: 24,
          proseFontSizePx: 18,
          proseFontFamily: 'system-ui, sans-serif',
          chosenTapKind: null,
          targetNoteId: null,
          resolvedTargetSelector: null,
          barSwitchChecked: false,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesPhonePanel(overflowPhonePage)).rejects.toThrow(
      /Phone horizontal overflow 24px/,
    )

    const staticBarPage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 390,
          viewportHeight: 844,
          hasNotes: true,
          attached: true,
          barVisible: true,
          barPosition: 'static',
          barHeightPx: 54,
          barBottomGapPx: 0,
          barSpaceReservedPx: 70,
          readingLineTopPx: 16,
          sideHidden: true,
          canonicalNoteCount: 2,
          duplicateIds: [],
          horizontalOverflowPx: 0,
          proseFontSizePx: 18,
          proseFontFamily: 'system-ui, sans-serif',
          chosenTapKind: null,
          targetNoteId: null,
          resolvedTargetSelector: null,
          barSwitchChecked: false,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesPhonePanel(staticBarPage)).rejects.toThrow(/position: fixed/)

    const oversizedPanelPage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 390,
          viewportHeight: 844,
          hasNotes: true,
          attached: true,
          barVisible: true,
          barPosition: 'fixed',
          barHeightPx: 54,
          barBottomGapPx: 0,
          barSpaceReservedPx: 70,
          readingLineTopPx: 16,
          sideHidden: true,
          canonicalNoteCount: 2,
          duplicateIds: [],
          horizontalOverflowPx: 0,
          proseFontSizePx: 18,
          proseFontFamily: 'system-ui, sans-serif',
          initialPanelOpenHeightPx: 420,
          initialPanelNoteFontSizePx: 14.4,
          initialPanelNoteFontFamily: 'system-ui, sans-serif',
          chosenTapKind: null,
          targetNoteId: null,
          resolvedTargetSelector: null,
          barSwitchChecked: false,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesPhonePanel(oversizedPanelPage)).rejects.toThrow(
      /exceeds 30vh cap/,
    )

    // Explicit separate dismissal assertions:
    // 1. Enabled follow note in active row keeps panel open after clearing tapped note.
    let followSwitchOn = false
    let followRevealed = false
    const makeFollowPage = (
      keepOpenAfterDismiss: boolean,
      leakPinnedOnEscape = false,
    ): MarginNotesPageLike => ({
      evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
        if (arg === undefined) return undefined as R
        const a = arg as Record<string, unknown>
        if ('noteId' in a) {
          const active = followSwitchOn || followRevealed
          return {
            open: active || keepOpenAfterDismiss,
            inPanel: active,
            where: active ? 'panel' : 'gutter',
            visiblePx: active ? 48 : 0,
            noteHeight: 48,
            panelHeightPx: active || keepOpenAfterDismiss ? 112 : 0,
            noteFontSizePx: active ? 14.4 : null,
            noteFontFamily: active ? 'system-ui, sans-serif' : null,
            pinnedTargetAboveBar: followRevealed ? true : null,
            targetPinned: followRevealed || leakPinnedOnEscape,
            expectPanelOpenAfterDismiss: true,
            dismissHidden: !followRevealed,
          } as R
        }
        if ('readingLineTopPx' in a) return undefined as R
        return {
          found: true,
          viewportWidth: 390,
          viewportHeight: 844,
          hasNotes: true,
          attached: true,
          barVisible: true,
          barPosition: 'fixed',
          barHeightPx: 54,
          barBottomGapPx: 0,
          barSpaceReservedPx: 70,
          readingLineTopPx: 80,
          sideHidden: true,
          canonicalNoteCount: 4,
          duplicateIds: [],
          horizontalOverflowPx: 0,
          proseFontSizePx: 18,
          proseFontFamily: 'system-ui, sans-serif',
          initialPanelOpenHeightPx: 96,
          initialPanelNoteFontSizePx: 14.4,
          initialPanelNoteFontFamily: 'system-ui, sans-serif',
          chosenTapKind: 'prompt',
          targetNoteId: 'p1',
          resolvedTargetSelector: '[data-mn-block="b2"]',
          barSwitchChecked: false,
        } as R
      },
      locator: (selector) => {
        const makeLoc = (sel: string): MarginNotesLocatorLike => ({
          first: () => makeLoc(sel),
          nth: () => makeLoc(sel),
          locator: (child) => makeLoc(child),
          count: async () => 1,
          isVisible: async () => true,
          boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 48 }),
          getAttribute: async () => null,
          click: async () => {
            if (sel.includes('data-mn-switch')) {
              followSwitchOn = !followSwitchOn
              if (!followSwitchOn) followRevealed = false
            } else if (sel.includes('data-mn-dismiss')) {
              followRevealed = false
            } else {
              followRevealed = !followRevealed
            }
          },
        })
        return makeLoc(selector)
      },
      keyboard: {
        press: async (key) => {
          if (key === 'Escape') followRevealed = false
        },
      },
    })

    await expect(
      assertMarginNotesPhonePanel(makeFollowPage(true), {
        requireTapKind: true,
        transitionTimeoutMs: 120,
      }),
    ).resolves.toMatchObject({
      dismissVerified: { secondTap: true, escape: true, dismissButton: true },
    })

    // Closing the panel when an enabled follow note remains MUST fail.
    followSwitchOn = false
    followRevealed = false
    await expect(
      assertMarginNotesPhonePanel(makeFollowPage(false), {
        requireTapKind: true,
        transitionTimeoutMs: 120,
      }),
    ).rejects.toThrow(/closed phone panel even though an enabled follow note remains/)

    // Leaving targetPinned=true after dismissal MUST fail.
    followSwitchOn = false
    followRevealed = false
    await expect(
      assertMarginNotesPhonePanel(makeFollowPage(true, true), {
        requireTapKind: true,
        transitionTimeoutMs: 120,
      }),
    ).rejects.toThrow(/did not dismiss revealed note "p1".*targetPinned=true/)

    // Leaving the panel open when NO enabled follow notes remain MUST fail.
    let orphanSwitchOn = false
    let orphanRevealed = false
    const stuckOpenPage: MarginNotesPageLike = {
      evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
        if (arg === undefined) return undefined as R
        const a = arg as Record<string, unknown>
        if ('noteId' in a) {
          const active = orphanSwitchOn || orphanRevealed
          return {
            open: true,
            inPanel: active,
            where: active ? 'panel' : 'gutter',
            visiblePx: active ? 48 : 0,
            noteHeight: 48,
            panelHeightPx: 112,
            noteFontSizePx: active ? 14.4 : null,
            noteFontFamily: active ? 'system-ui, sans-serif' : null,
            pinnedTargetAboveBar: orphanRevealed ? true : null,
            targetPinned: orphanRevealed,
            expectPanelOpenAfterDismiss: false,
            dismissHidden: !orphanRevealed,
          } as R
        }
        if ('readingLineTopPx' in a) return undefined as R
        return {
          found: true,
          viewportWidth: 390,
          viewportHeight: 844,
          hasNotes: true,
          attached: true,
          barVisible: true,
          barPosition: 'fixed',
          barHeightPx: 54,
          barBottomGapPx: 0,
          barSpaceReservedPx: 70,
          readingLineTopPx: 80,
          sideHidden: true,
          canonicalNoteCount: 2,
          duplicateIds: [],
          horizontalOverflowPx: 0,
          proseFontSizePx: 18,
          proseFontFamily: 'system-ui, sans-serif',
          initialPanelOpenHeightPx: null,
          initialPanelNoteFontSizePx: null,
          initialPanelNoteFontFamily: null,
          chosenTapKind: 'prompt',
          targetNoteId: 'p1',
          resolvedTargetSelector: '[data-mn-block="b2"]',
          barSwitchChecked: false,
        } as R
      },
      locator: (selector) => {
        const makeLoc = (sel: string): MarginNotesLocatorLike => ({
          first: () => makeLoc(sel),
          nth: () => makeLoc(sel),
          locator: (child) => makeLoc(child),
          count: async () => 1,
          isVisible: async () => true,
          boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 48 }),
          getAttribute: async () => null,
          click: async () => {
            if (sel.includes('data-mn-switch')) {
              orphanSwitchOn = !orphanSwitchOn
              if (!orphanSwitchOn) orphanRevealed = false
            } else if (sel.includes('data-mn-dismiss')) {
              orphanRevealed = false
            } else {
              orphanRevealed = !orphanRevealed
            }
          },
        })
        return makeLoc(selector)
      },
      keyboard: {
        press: async () => {
          orphanRevealed = false
        },
      },
    }
    await expect(
      assertMarginNotesPhonePanel(stuckOpenPage, {
        requireTapKind: true,
        transitionTimeoutMs: 120,
      }),
    ).rejects.toThrow(/left phone panel open even though no enabled follow notes remain/)
  })

  it('verifies browser link/asset integrity, formats all measured results, and fails on broken assets, JSON, fragments, CSP, or missing artifacts', async () => {
    const baseEval = {
      pageUrl: 'http://127.0.0.1:4173/handbook/collector-pipeline/',
      hasRoot: true,
      hasNotes: true,
      attached: true,
      measureDefined: true,
      stylesheetCount: 2,
      scriptCount: 2,
      inlineScriptCount: 0,
      checkedLinkCount: 3,
      jsonLinkCount: 2,
      fragmentLinkCount: 1,
      hasMarginNotesCssRef: true,
      hasMarginNotesJsRef: true,
      resources: [
        {
          kind: 'stylesheet' as const,
          url: 'http://127.0.0.1:4173/margin-notes.css',
          status: 200,
          contentType: 'text/css',
          byteLength: 4200,
        },
        {
          kind: 'stylesheet' as const,
          url: 'http://127.0.0.1:4173/site.css',
          status: 200,
          contentType: 'text/css',
          byteLength: 1800,
        },
        {
          kind: 'script' as const,
          url: 'http://127.0.0.1:4173/margin-notes.js',
          status: 200,
          contentType: 'application/javascript',
          byteLength: 6100,
        },
        {
          kind: 'link' as const,
          url: 'http://127.0.0.1:4173/handbook/collector-pipeline/provenance.json',
          status: 200,
          contentType: 'application/json',
          byteLength: 512,
          validJson: true,
        },
        {
          kind: 'link' as const,
          url: 'http://127.0.0.1:4173/handbook/collector-pipeline/summaries.json',
          status: 200,
          contentType: 'application/json',
          byteLength: 320,
          validJson: true,
        },
      ],
      failures: [] as string[],
    }

    const makeAssetsPage = (overrides: Partial<typeof baseEval>): MarginNotesPageLike => ({
      evaluate: async <R>(): Promise<R> => ({ ...baseEval, ...overrides }) as R,
      locator: () => makeStubLocator(),
    })

    const assetResult = await assertMarginNotesLinksAndAssets(makeAssetsPage({}), {
      requiredResources: ['margin-notes.css', 'margin-notes.js', /provenance\.json$/],
      forbiddenResources: ['leaked-debug.js'],
    })
    expect(assetResult.failedCount).toBe(0)
    expect(assetResult.marginNotesCssLoaded).toBe(true)
    expect(assetResult.marginNotesJsLoaded).toBe(true)
    expect(assetResult.jsonLinkCount).toBe(2)

    // Negative controls: broken stylesheet/link, inline script CSP violation, unattached annotated page,
    // plain page loading margin-notes.js, missing required artifact, present forbidden resource.
    await expect(
      assertMarginNotesLinksAndAssets(
        makeAssetsPage({
          failures: ['Broken stylesheet "http://127.0.0.1/margin-notes.css" (HTTP 404, 0 bytes)'],
        }),
      ),
    ).rejects.toThrow(/HTTP 404/)

    await expect(
      assertMarginNotesLinksAndAssets(makeAssetsPage({ inlineScriptCount: 1 })),
    ).rejects.toThrow(/strict CSP/)

    await expect(
      assertMarginNotesLinksAndAssets(makeAssetsPage({ attached: false })),
    ).rejects.toThrow(/data-mn-attached/)

    await expect(
      assertMarginNotesLinksAndAssets(
        makeAssetsPage({ hasNotes: false, attached: false, hasMarginNotesJsRef: true }),
      ),
    ).rejects.toThrow(/must not load margin-notes\.js/)

    await expect(
      assertMarginNotesLinksAndAssets(makeAssetsPage({}), {
        requiredResources: ['missing-artifact.json'],
      }),
    ).rejects.toThrow(/Missing required page resource/)

    await expect(
      assertMarginNotesLinksAndAssets(makeAssetsPage({}), {
        forbiddenResources: ['margin-notes.js'],
      }),
    ).rejects.toThrow(/Forbidden page resource/)

    // Measurement formatting and Playwright mol-check annotation delivery.
    const testInfo: MarginNotesTestInfoLike = { annotations: [] }
    const rec = recordMarginNotesMeasurement(testInfo, 'handbook-assets', assetResult)
    expect(rec.checkId).toBe('handbook-assets')
    expect(rec.status).toBe('pass')
    expect(rec.measured).toMatch(/stylesheets=2/)
    expect(rec.measured).toMatch(/failed=0/)
    expect(rec.measured).not.toContain('\u2014')
    expect(testInfo.annotations).toHaveLength(1)
    expect(testInfo.annotations[0]).toEqual(toMarginNotesAnnotation(rec))
    const parsedAnn = JSON.parse(testInfo.annotations[0]!.description!) as {
      checkId: string
      measured: string
      metrics: Record<string, unknown>
    }
    expect(parsedAnn.checkId).toBe('handbook-assets')
    expect(parsedAnn.metrics.jsonLinkCount).toBe(2)

    // Plain page verifier enforces prose scale parity and records annotations cleanly.
    const plainEval = {
      found: true as const,
      viewportWidth: 1280,
      hasNotes: false,
      attached: false,
      gutterCount: 0,
      barCount: 0,
      noteCount: 0,
      switchCount: 0,
      rootWidthPx: 576,
      centeredOffsetPx: 0,
      measure: '36rem',
      proseFontSizePx: 20,
      proseLineHeightPx: 32,
      proseFontFamily: 'system-ui, sans-serif',
      horizontalOverflowPx: 0,
    }
    const plainPageMock: MarginNotesPageLike = {
      evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
        const a = (arg ?? {}) as Record<string, unknown>
        if ('checkAssets' in a) {
          return {
            ...baseEval,
            hasNotes: false,
            attached: false,
            scriptCount: 1,
            hasMarginNotesJsRef: false,
            resources: baseEval.resources.filter((r) => !r.url.includes('margin-notes.js')),
          } as R
        }
        return plainEval as R
      },
      locator: () => makeStubLocator(),
    }
    const plainInfo: MarginNotesTestInfoLike = { annotations: [] }
    const plainRes = await verifyMarginNotesPlainPage(plainPageMock, {
      testInfo: plainInfo,
      expectedProseFontSizePx: 20,
    })
    expect(plainRes.proseScaleMatched).toBe(true)
    expect(plainRes.measurements).toHaveLength(2)
    expect(plainInfo.annotations).toHaveLength(2)

    await expect(
      verifyMarginNotesPlainPage(plainPageMock, {
        expectedProseFontSizePx: 14,
      }),
    ).rejects.toThrow(/differs from expected 14px/)

    // Desktop and phone composed verifiers also validate all measurement formatters cleanly.
    const switchFormat = formatMarginNotesMeasurement('sw-single', {
      kindId: 'summary',
      placement: 'side',
      initialChecked: true,
      toggledChecked: false,
      finalChecked: true,
      synchronizedSwitchCount: 2,
      noteCount: 3,
      visibleNotesBefore: 3,
      visibleNotesAfterToggle: 0,
      visibleNotesFinal: 3,
    })
    expect(switchFormat.measured).toContain('visible=3->0->3')
    expect(typeof verifyMarginNotesDesktopPage).toBe('function')
    expect(typeof verifyMarginNotesPhonePage).toBe('function')

    // Zero em-dashes in testing.ts and index.ts, and top-of-file JSDoc surfaces CSS defaults,
    // switchesHtml/data-mn-root, and composed page verifiers within the first 2,000 characters.
    const srcDir = join(dirname(__filename), '..')
    for (const file of ['testing.ts', 'index.ts']) {
      expect(readFileSync(join(srcDir, file), 'utf8')).not.toContain('\u2014')
    }
    const indexHead = readFileSync(join(srcDir, 'index.ts'), 'utf8').slice(0, 2000)
    for (const token of [
      '--mn-measure',
      '--mn-gutter',
      '--mn-prose-size',
      'switchesHtml',
      'data-mn-root',
      'verifyMarginNotesDesktopPage',
      'verifyMarginNotesPlainPage',
      'verifyMarginNotesPhonePage',
    ]) {
      expect(indexHead, token).toContain(token)
    }
    const testingHead = readFileSync(join(srcDir, 'testing.ts'), 'utf8').slice(0, 2000)
    for (const verifier of [
      'verifyMarginNotesDesktopPage',
      'verifyMarginNotesPlainPage',
      'verifyMarginNotesPhonePage',
    ]) {
      expect(testingHead, verifier).toContain(verifier)
    }

    // Condition-polling contract: testing.ts never calls fixed waitForTimeout sleeps.
    const testingSource = readFileSync(join(srcDir, 'testing.ts'), 'utf8')
    expect(testingSource).not.toMatch(/\bwaitForTimeout\s*\(/)
  })

  it('binds explicit checkIds and checkId across composed verifiers and atomic helpers, formats CHECK lines, and polls delayed transitions cleanly', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const desktopGeomEval = {
        found: true as const,
        viewportWidth: 1280,
        alignMode: 'first-target',
        collisionMode: 'space-targets',
        rowCount: 1,
        hasNotes: true,
        attached: true,
        barHidden: true,
        sideVisible: true,
        proseWidthPx: 576,
        gutterWidthPx: 288,
        gutterSide: 'right' as const,
        gutterGapPx: 40,
        readingLineTopPx: 16,
        spacedTargetCount: 0,
        minNoteGapPx: 12,
        proseFontSizePx: 20,
        proseLineHeightPx: 32,
        proseFontFamily: 'system-ui, sans-serif',
        visibleNoteStyles: [
          {
            noteId: 's1',
            kindId: 'summary',
            fontSizePx: 15,
            fontFamily: 'system-ui, sans-serif',
            accentColor: 'rgb(37, 99, 235)',
          },
        ],
        rowDisplayValues: ['grid'],
        stickyPositions: ['sticky'],
        blockingAncestors: [] as string[],
        noteOverlaps: [] as string[],
        proseOverlaps: [] as string[],
        clippedNotes: [] as string[],
        alignmentDrifts: [{ noteId: 's1', drift: 1.0 }],
        checkedNoteCount: 1,
        horizontalOverflowPx: 0,
      }
      const assetsEval = {
        pageUrl: 'http://127.0.0.1:4173/docs/',
        hasRoot: true,
        hasNotes: true,
        attached: true,
        measureDefined: true,
        stylesheetCount: 1,
        scriptCount: 1,
        inlineScriptCount: 0,
        checkedLinkCount: 2,
        jsonLinkCount: 1,
        fragmentLinkCount: 0,
        hasMarginNotesCssRef: true,
        hasMarginNotesJsRef: true,
        resources: [
          {
            kind: 'stylesheet' as const,
            url: 'http://127.0.0.1:4173/margin-notes.css',
            status: 200,
            contentType: 'text/css',
            byteLength: 1000,
          },
          {
            kind: 'script' as const,
            url: 'http://127.0.0.1:4173/margin-notes.js',
            status: 200,
            contentType: 'application/javascript',
            byteLength: 1000,
          },
        ],
        failures: [] as string[],
      }

      // 1. Atomic helper checkId binding (single ID and array of IDs) records mol-check annotations + stdout lines.
      const atomicInfo: MarginNotesTestInfoLike = { annotations: [] }
      const geomPage: MarginNotesPageLike = {
        evaluate: async <R>(): Promise<R> => desktopGeomEval as R,
        locator: () => makeStubLocator(),
      }
      await assertMarginNotesDesktopGeometry(geomPage, {
        testInfo: atomicInfo,
        checkId: ['CHECK 12 [chk-a1b2c3d4]', 'chk-deadbeef'],
      })
      expect(atomicInfo.annotations).toHaveLength(2)
      const firstAnn = JSON.parse(atomicInfo.annotations[0]!.description!) as {
        checkId: string
        summary: string
        status: string
      }
      const secondAnn = JSON.parse(atomicInfo.annotations[1]!.description!) as {
        checkId: string
        summary: string
      }
      expect(firstAnn.checkId).toBe('CHECK 12 [chk-a1b2c3d4]')
      expect(firstAnn.summary).toMatch(/^CHECK 12 \[chk-a1b2c3d4\]: viewport=1280px .* PASS$/)
      expect(secondAnn.checkId).toBe('chk-deadbeef')
      expect(secondAnn.summary).toMatch(/^\[chk-deadbeef\]: viewport=1280px .* PASS$/)
      expect(logSpy).toHaveBeenCalledWith(firstAnn.summary)
      expect(logSpy).toHaveBeenCalledWith(secondAnn.summary)

      // Generic checkId without explicit CHECK ref emits annotation with ZERO stdout noise.
      logSpy.mockClear()
      const genericInfo: MarginNotesTestInfoLike = { annotations: [] }
      await assertMarginNotesDesktopGeometry(geomPage, { testInfo: genericInfo })
      expect(genericInfo.annotations).toHaveLength(1)
      expect(logSpy).not.toHaveBeenCalled()

      // formatMarginNotesCheckLine handles numeric, combined, manifest-ID, and generic IDs cleanly.
      expect(
        formatMarginNotesCheckLine({ checkId: '12', status: 'pass', measured: 'prose=576px' }),
      ).toBe('CHECK 12: prose=576px PASS')
      expect(
        formatMarginNotesCheckLine({
          checkId: 'CHECK 12 [chk-a1b2c3d4]',
          status: 'pass',
          measured: 'prose=576px',
        }),
      ).toBe('CHECK 12 [chk-a1b2c3d4]: prose=576px PASS')
      expect(
        formatMarginNotesCheckLine({
          checkId: 'chk-a1b2c3d4',
          status: 'fail',
          measured: 'prose=200px',
        }),
      ).toBe('[chk-a1b2c3d4]: prose=200px FAIL')

      // 2. Composed desktop verifier accepts explicit checkIds including `links` alias and arrays.
      logSpy.mockClear()
      const desktopComposedInfo: MarginNotesTestInfoLike = { annotations: [] }
      const desktopComposedPage: MarginNotesPageLike = {
        evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
          const a = (arg ?? {}) as Record<string, unknown>
          if ('checkAssets' in a) return assetsEval as R
          return desktopGeomEval as R
        },
        locator: () => makeStubLocator(),
      }
      const desktopOut = await verifyMarginNotesDesktopPage(desktopComposedPage, {
        testInfo: desktopComposedInfo,
        hoverFocus: false,
        switches: false,
        tapTargets: false,
        checkIds: {
          geometry: ['CHECK 1 [chk-11111111]', 'CHECK 2 [chk-22222222]'],
          links: 'CHECK 3 [chk-33333333]',
        },
      })
      expect(desktopOut.measurements.map((m) => m.checkId)).toEqual([
        'CHECK 1 [chk-11111111]',
        'CHECK 2 [chk-22222222]',
        'CHECK 3 [chk-33333333]',
      ])
      expect(desktopComposedInfo.annotations).toHaveLength(3)
      expect(logSpy).toHaveBeenCalledTimes(3)

      // 3. Condition-polling handles a delayed switch transition (flips + settles after 3 polls)
      //    while a stuck knob fails loudly.
      let delayedTogglePolls = 0
      let delayedChecked = false
      let clickedOnce = false
      const delayedSwitchPage: MarginNotesPageLike = {
        evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
          if (arg === undefined) return undefined as R
          if (clickedOnce) {
            delayedTogglePolls += 1
            if (delayedTogglePolls >= 3) {
              delayedChecked = true
            }
          }
          const transitioning = clickedOnce && delayedTogglePolls < 4
          return {
            found: true,
            rootId: 'margin-notes',
            isPhone: false,
            hasNotes: true,
            attached: true,
            switchStates: [{ placement: 'side', role: 'switch', checked: String(delayedChecked) }],
            noteCount: 2,
            visibleNotes: delayedChecked ? 2 : 0,
            panelNotes: 0,
            knobOffsetPx: transitioning ? 9 : delayedChecked ? 20 : 2,
            switchTransitioning: transitioning,
          } as R
        },
        locator: () =>
          makeStubLocator({
            onClick: () => {
              clickedOnce = true
            },
          }),
      }
      const delayedRes = await assertMarginNotesSwitchToggle(delayedSwitchPage, 'prompt', {
        restore: false,
        transitionTimeoutMs: 600,
      })
      expect(delayedRes.toggledChecked).toBe(true)
      expect(delayedRes.visibleNotesAfterToggle).toBe(2)
      expect(delayedTogglePolls).toBeGreaterThanOrEqual(4)

      // Broken switch knob: aria-checked flips and notes appear, but knob offset never moves!
      let frozenKnobChecked = false
      const frozenKnobPage: MarginNotesPageLike = {
        evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
          if (arg === undefined) return undefined as R
          return {
            found: true,
            rootId: 'margin-notes',
            isPhone: false,
            hasNotes: true,
            attached: true,
            switchStates: [
              { placement: 'side', role: 'switch', checked: String(frozenKnobChecked) },
            ],
            noteCount: 2,
            visibleNotes: frozenKnobChecked ? 2 : 0,
            panelNotes: 0,
            knobOffsetPx: 2,
            switchTransitioning: false,
          } as R
        },
        locator: () =>
          makeStubLocator({
            onClick: () => {
              frozenKnobChecked = !frozenKnobChecked
            },
          }),
      }
      await expect(
        assertMarginNotesSwitchToggle(frozenKnobPage, 'prompt', {
          restore: false,
          transitionTimeoutMs: 120,
        }),
      ).rejects.toThrow(/Switch knob for kind "prompt" did not move/)
    } finally {
      logSpy.mockRestore()
    }
  })

  it('Wave 33: formats and asserts multi-ID relationships, hidden notes, and panel relocation state cleanly', async () => {
    const validPhoneState: MarginNotesObservedState = {
      found: true,
      attached: true,
      hasNotes: true,
      panelOpen: true,
      canonicalNoteCount: 2,
      duplicateNoteIds: [],
      notes: [
        {
          id: 's1',
          kind: 'summary',
          where: 'panel',
          inGutter: false,
          inPanel: true,
          hidden: false,
          homeRowId: 'row-1',
        },
        {
          id: 'p1',
          kind: 'provenance',
          where: 'gutter',
          inGutter: true,
          inPanel: false,
          hidden: true,
          homeRowId: 'row-1',
        },
      ],
      gutterNoteIds: ['p1'],
      panelNoteIds: ['s1'],
      visibleNoteIds: ['s1'],
      hiddenNoteIds: ['p1'],
      targets: [
        {
          id: 'b1',
          rowId: 'row-1',
          noteIds: ['s1', 'p1'],
          missingNoteIds: [],
          marked: true,
          pinned: false,
        },
      ],
      multiNoteTargets: [
        {
          id: 'b1',
          rowId: 'row-1',
          noteIds: ['s1', 'p1'],
          missingNoteIds: [],
          marked: true,
          pinned: false,
        },
      ],
      danglingTargetLinks: [],
      misplacedPanelNotes: [],
    }
    const stubPage = (state: MarginNotesObservedState): MarginNotesPageLike => ({
      evaluate: async <R>(): Promise<R> => state as R,
      locator: () => makeStubLocator(),
    })

    const observed = await observeMarginNotesState(stubPage(validPhoneState))
    expect(observed).toEqual(validPhoneState)

    const testInfo: MarginNotesTestInfoLike = { annotations: [] }
    const verified = await assertMarginNotesRelationships(stubPage(validPhoneState), {
      requireMultiNoteTarget: true,
      requireHiddenNotes: true,
      expectPanelOpen: true,
      requirePanelNotes: true,
      testInfo,
      checkId: 'CHECK 42 [chk-1234abcd]',
      emitStdout: false,
    })
    expect(verified.canonicalNoteCount).toBe(2)
    expect(testInfo.annotations).toHaveLength(1)
    const formatted = formatMarginNotesMeasurement('CHECK 42 [chk-1234abcd]', verified)
    expect(formatted.summary).toContain('notes=2 gutter=1 panel=1 panelOpen=true')
    expect(formatted.summary).toContain('multiTargets=1 dangling=0 PASS')

    await expect(
      assertMarginNotesRelationships(
        stubPage({
          ...validPhoneState,
          danglingTargetLinks: [{ targetId: 'b1', rowId: 'row-1', missingNoteId: 'ghost' }],
        }),
      ),
    ).rejects.toThrow(/Dangling data-mn-notes references.*ghost/)

    await expect(
      assertMarginNotesRelationships(
        stubPage({
          ...validPhoneState,
          misplacedPanelNotes: ['s1'],
        }),
      ),
    ).rejects.toThrow(/mismatched data-mn-where.*s1/)
  })

  it('verifies D4 executable first-read contract in index.ts, painted-style checks in hover/focus, and scroll measurement formatting/errors', async () => {
    const srcDir = join(dirname(__filename), '..')
    for (const file of ['index.ts', 'types.ts', 'client.ts', 'testing.ts']) {
      expect(readFileSync(join(srcDir, file), 'utf8'), `${file} has zero em-dashes`).not.toContain(
        '\u2014',
      )
    }

    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    const docEnd = indexSrc.indexOf('*/')
    expect(docEnd).toBeGreaterThan(0)
    const moduleDoc = indexSrc.slice(0, docEnd)

    // D4 required first-read contract topics are promoted directly in module JSDoc.
    for (const phrase of [
      "panel: 'follow'",
      "panel: 'tap'",
      'data-mn-pinned',
      'data-mn-dismiss',
      'getMarginNotesReadingLineTop',
      'scrollMarginNotesSectionIntoView',
      'data-mn-notes',
      'data-mn-where="panel"',
      'data-mn-emphasis',
      'data-mn-tint',
      'marginNotesCss',
      'verifyMarginNotesDesktopPage',
      'verifyMarginNotesPhonePage',
      'verifyMarginNotesPlainPage',
      'observeMarginNotesState',
      'assertMarginNotesRelationships',
      'assertMarginNotesScrollBehavior',
      'minCheckedNoteCount',
      'requireTapKind',
      'checkIds',
    ]) {
      expect(moduleDoc, phrase).toContain(phrase)
    }

    // Extract the Playwright @example from index.ts, prove phonePage navigates BEFORE verifyMarginNotesPhonePage,
    // and type-check it cleanly with strict TypeScript against local testing.ts.
    const examples = [...moduleDoc.matchAll(/@example[\s\S]*?```typescript\n([\s\S]*?)```/g)].map(
      (m) =>
        m[1]!
          .split('\n')
          .map((line) => line.replace(/^\s*\*\s?/, ''))
          .join('\n')
          .trim(),
    )
    const playwrightExample = examples.find((code) => code.includes('verifyMarginNotesPhonePage'))
    expect(playwrightExample).toBeDefined()
    const phoneGotoIdx = playwrightExample!.indexOf('phonePage.goto(')
    const phoneVerifyIdx = playwrightExample!.indexOf('verifyMarginNotesPhonePage(phonePage')
    expect(phoneGotoIdx).toBeGreaterThan(0)
    expect(phoneVerifyIdx).toBeGreaterThan(phoneGotoIdx)
    expect(playwrightExample!).toContain('await phoneCtx.close()')

    const tempDir = mkdtempSync(join(tmpdir(), 'mn-jsdoc-example-'))
    try {
      const testingTsPath = join(srcDir, 'testing.ts').replace(/\.ts$/, '.js')
      const rewritten = playwrightExample!.replace(
        "'@molecule/app-margin-notes-html/testing'",
        JSON.stringify(testingTsPath),
      )
      const exampleFile = join(tempDir, 'browser-example.mts')
      writeFileSync(exampleFile, `${rewritten}\nexport {}\n`, 'utf8')
      const nodeModulesRoot = join(srcDir, '..', '..', '..', '..', '..', 'node_modules')
      const program = ts.createProgram([exampleFile], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        typeRoots: [join(nodeModulesRoot, '@types')],
        baseUrl: nodeModulesRoot,
        paths: { '@playwright/test': [join(nodeModulesRoot, '@playwright/test/index.d.ts')] },
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      })
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file?.fileName === exampleFile)
      expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual(
        [],
      )
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }

    // Painted-style verification in assertMarginNotesHoverFocus: passes on real style transitions,
    // fails loudly when CSS emphasis or tint does not actually paint or fails to restore on blur.
    const createPaintedMock = (opts?: {
      breakPaintedEmphasis?: boolean
      breakPaintedTint?: boolean
      leakPaintedBg?: boolean
    }): MarginNotesPageLike => {
      let blockHovered = false
      let blockFocused = false
      let noteHovered = false
      let noteFocused = false
      let everTinted = false
      const makeLoc = (selector: string): MarginNotesLocatorLike => {
        const isNote = selector.includes('data-mn-note=')
        const loc: MarginNotesLocatorLike = {
          first: () => loc,
          nth: () => loc,
          locator: (child) => makeLoc(child),
          count: async () => 1,
          isVisible: async () => true,
          boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 48 }),
          getAttribute: async () => null,
          click: async () => {},
          hover: async () => {
            if (isNote) {
              blockHovered = false
              noteHovered = true
              everTinted = true
            } else {
              noteHovered = false
              blockHovered = true
            }
          },
          focus: async () => {
            if (isNote) {
              blockFocused = false
              noteFocused = true
              everTinted = true
            } else {
              noteFocused = false
              blockFocused = true
            }
          },
          blur: async () => {
            if (isNote) noteFocused = false
            else blockFocused = false
          },
        }
        return loc
      }
      return {
        mouse: {
          move: async () => {
            blockHovered = false
            noteHovered = false
          },
        },
        locator: (sel) => makeLoc(sel),
        evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
          if (arg === undefined) return undefined as R
          const a = arg as Record<string, unknown>
          if ('type' in a) {
            const isNote = String(a.selector).includes('data-mn-note=')
            if (a.type === 'mouseleave') {
              if (isNote) noteHovered = false
              else blockHovered = false
            }
            return undefined as R
          }
          if ('noteSelector' in a) {
            const noteEmphasized = blockHovered || blockFocused
            const blockTinted = noteHovered || noteFocused
            const paintedEmphasis = noteEmphasized && !opts?.breakPaintedEmphasis
            const paintedTint =
              (blockTinted && !opts?.breakPaintedTint) || Boolean(opts?.leakPaintedBg && everTinted)
            return {
              noteEmphasized,
              blockTinted,
              tintColor: blockTinted ? 'var(--mn-accent-1)' : '',
              noteBackgroundColor: paintedEmphasis
                ? 'rgba(37, 99, 235, 0.16)'
                : 'rgba(37, 99, 235, 0.07)',
              noteBoxShadow: paintedEmphasis ? 'rgba(0, 0, 0, 0.14) 0px 1px 4px 0px' : 'none',
              targetBackgroundColor: paintedTint ? 'rgba(37, 99, 235, 0.1)' : 'rgba(0, 0, 0, 0)',
              noteTransitioning: false,
              targetTransitioning: false,
            } as R
          }
          return {
            found: true,
            viewportWidth: 1280,
            hasNotes: true,
            attached: true,
            noteId: 's1',
            kindId: 'summary',
            targetSelector: '[id="b1"]',
            neutralPoint: { x: 0, y: 0 },
          } as R
        },
      }
    }

    const paintedResult = await assertMarginNotesHoverFocus(createPaintedMock())
    expect(paintedResult.paintedStyles).toEqual({
      noteBackgroundBefore: 'rgba(37, 99, 235, 0.07)',
      noteBackgroundEmphasized: 'rgba(37, 99, 235, 0.16)',
      noteBoxShadowBefore: 'none',
      noteBoxShadowEmphasized: 'rgba(0, 0, 0, 0.14) 0px 1px 4px 0px',
      noteEmphasisChanged: true,
      targetBackgroundBefore: 'rgba(0, 0, 0, 0)',
      targetBackgroundTinted: 'rgba(37, 99, 235, 0.1)',
      targetTintChanged: true,
      restoredToBaseline: true,
    })
    expect(formatMarginNotesMeasurement('CHECK 8', paintedResult).summary).toContain(
      'paintedEmphasis=true paintedTint=true restored=true',
    )

    await expect(
      assertMarginNotesHoverFocus(createPaintedMock({ breakPaintedEmphasis: true }), {
        transitionTimeoutMs: 60,
      }),
    ).rejects.toThrow(/painted style did not change/)

    await expect(
      assertMarginNotesHoverFocus(createPaintedMock({ breakPaintedTint: true }), {
        transitionTimeoutMs: 60,
      }),
    ).rejects.toThrow(/painted backgroundColor did not change/)

    await expect(
      assertMarginNotesHoverFocus(createPaintedMock({ leakPaintedBg: true }), {
        transitionTimeoutMs: 60,
      }),
    ).rejects.toThrow(/restore to baseline/)

    // Scroll result formatting and non-scrollable/blocked scroll failures.
    const sampleScrollResult: MarginNotesScrollResult = {
      placement: 'desktop',
      viewportWidth: 1280,
      viewportHeight: 900,
      scrollHeightPx: 2400,
      scrollable: true,
      maxScrollYPx: 640,
      checkedRowCount: 3,
      stickyRowsVerified: 2,
      maxScrolledAlignmentDriftPx: 1,
      sectionTransitionsVerified: 0,
      bottomSectionActivated: false,
      canonicalNoteCount: 4,
      restoredScrollY: 0,
      desktopSamples: [],
      phoneSamples: [],
    }
    const scrollRec = formatMarginNotesMeasurement('CHECK 19', sampleScrollResult)
    expect(scrollRec.summary).toBe(
      'CHECK 19: placement="desktop" scrollable=true maxScrollY=640px rows=3 stickyRows=2 drift=1px transitions=0 bottomActive=false PASS',
    )

    const nonScrollablePage: MarginNotesPageLike = {
      evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
        if (typeof arg === 'string') {
          return {
            found: true,
            hasNotes: true,
            attached: true,
            initialScrollY: 0,
            viewportWidth: 1280,
            viewportHeight: 900,
            scrollHeightPx: 900,
            maxReachableScrollY: 0,
            readingLineTopPx: 16,
            canonicalNoteCount: 1,
            rowInfos: [],
          } as R
        }
        return 0 as R
      },
      locator: () => makeStubLocator(),
    }
    await expect(
      assertMarginNotesScrollBehavior(nonScrollablePage, { requireScrollable: true }),
    ).rejects.toThrow(/Expected a scrollable page/)

    const blockedScrollPage: MarginNotesPageLike = {
      evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
        if (typeof arg === 'string') {
          return {
            found: true,
            hasNotes: true,
            attached: true,
            initialScrollY: 0,
            viewportWidth: 1280,
            viewportHeight: 900,
            scrollHeightPx: 2200,
            maxReachableScrollY: 1300,
            readingLineTopPx: 16,
            canonicalNoteCount: 1,
            rowInfos: [],
          } as R
        }
        return 0 as R
      },
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesScrollBehavior(blockedScrollPage)).rejects.toThrow(
      /window\.scrollY could not advance/,
    )
  })

  it('W39-04: compiles concrete Observation, Scroll & Measurement Examples in testing.ts and aligns short-section scroll helpers without hardcoded -142 workarounds', () => {
    const srcDir = join(dirname(__filename), '..')
    const testingSrc = readFileSync(join(srcDir, 'testing.ts'), 'utf8')
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')

    expect(testingSrc).not.toContain('\u2014')
    expect(indexSrc).not.toContain('\u2014')

    // Hardcoded `- 142` phone heading-band workaround was replaced with live readingBand geometry.
    expect(testingSrc).not.toContain('- 142')
    expect(testingSrc).toContain('isShortHeadedRow')
    expect(testingSrc).toContain('readingBandPx')

    // Module JSDoc includes concrete Observation, Scroll & Measurement Examples covering all helpers.
    const docEnd = testingSrc.indexOf('*/')
    expect(docEnd).toBeGreaterThan(0)
    const testingDoc = testingSrc.slice(0, docEnd)
    expect(testingDoc).toContain('### Observation, Scroll & Measurement Examples')
    const topicMatch = testingDoc.match(
      /### Observation, Scroll & Measurement Examples[\s\S]*?```typescript\n([\s\S]*?)```/,
    )
    expect(topicMatch).not.toBeNull()
    const rawExample = topicMatch![1]!
      .split('\n')
      .map((line) => line.replace(/^\s*\*\s?/, ''))
      .join('\n')
      .trim()

    for (const sym of [
      'observeMarginNotesState',
      'assertMarginNotesRelationships',
      'assertMarginNotesScrollBehavior',
      'verifyMarginNotesPhonePage',
      'formatMarginNotesMeasurement',
      'formatMarginNotesCheckLine',
      'toMarginNotesAnnotation',
      'recordMarginNotesMeasurement',
    ]) {
      expect(rawExample, sym).toContain(sym)
    }

    // Strict TypeScript compile check of the concrete example against local testing.ts.
    const tempDir = mkdtempSync(join(tmpdir(), 'mn-testing-jsdoc-'))
    try {
      const testingTsPath = join(srcDir, 'testing.ts').replace(/\.ts$/, '.js')
      const rewritten = rawExample.replace(
        "'@molecule/app-margin-notes-html/testing'",
        JSON.stringify(testingTsPath),
      )
      const exampleFile = join(tempDir, 'testing-example.mts')
      writeFileSync(exampleFile, `${rewritten}\nexport {}\n`, 'utf8')
      const nodeModulesRoot = join(srcDir, '..', '..', '..', '..', '..', 'node_modules')
      const program = ts.createProgram([exampleFile], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        typeRoots: [join(nodeModulesRoot, '@types')],
        baseUrl: nodeModulesRoot,
        paths: { '@playwright/test': [join(nodeModulesRoot, '@playwright/test/index.d.ts')] },
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      })
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file?.fileName === exampleFile)
      expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual(
        [],
      )
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('W40-02: enforces compact right-at-import verifier tables, single multi-viewport starter example, caller checkId survival, tap-mode enforcement, and failed-asset rejection', async () => {
    const srcDir = join(dirname(__filename), '..')
    const indexSrc = readFileSync(join(srcDir, 'index.ts'), 'utf8')
    const testingSrc = readFileSync(join(srcDir, 'testing.ts'), 'utf8')
    expect(indexSrc).not.toContain('\u2014')
    expect(testingSrc).not.toContain('\u2014')

    const indexDoc = indexSrc.slice(0, indexSrc.indexOf('*/'))
    const testingDoc = testingSrc.slice(0, testingSrc.indexOf('*/'))

    // Both index.ts and testing.ts expose a compact verifier choice table naming required page state,
    // options, and returned measurements.
    for (const [label, doc] of [
      ['index.ts', indexDoc],
      ['testing.ts', testingDoc],
    ] as const) {
      expect(doc, `${label} required page state column`).toContain('Required page state')
      expect(doc, `${label} desktop verifier row`).toContain('verifyMarginNotesDesktopPage')
      expect(doc, `${label} plain verifier row`).toContain('verifyMarginNotesPlainPage')
      expect(doc, `${label} phone verifier row`).toContain('verifyMarginNotesPhonePage')
      expect(doc, `${label} relative annotated href`).toContain("'./posts/annotated/'")
      expect(doc, `${label} relative plain href`).toContain("'./posts/plain/'")
      expect(doc, `${label} baseURL forwarding`).toContain('baseURL')
      expect(doc, `${label} expectedProseFontSizePx`).toContain('expectedProseFontSizePx')
      expect(doc, `${label} requireTapKind`).toContain('requireTapKind: true')
    }

    // testing.ts replaces redundant long starter examples with one multi-viewport starter example
    // while keeping short atomic helper links and the specialized Observation/Scroll section.
    expect(testingDoc).not.toContain('### Multi-Viewport Desktop, Plain, and Phone Verification')
    expect(testingDoc).toContain('### Observation, Scroll & Measurement Examples')
    const testingExamples = [
      ...testingDoc.matchAll(/@example[\s\S]*?```typescript\n([\s\S]*?)```/g),
    ].map((m) =>
      m[1]!
        .split('\n')
        .map((line) => line.replace(/^\s*\*\s?/, ''))
        .join('\n')
        .trim(),
    )
    expect(testingExamples).toHaveLength(1)
    expect(testingExamples[0]).toContain('verifyMarginNotesDesktopPage')
    expect(testingExamples[0]).toContain('verifyMarginNotesPlainPage')
    expect(testingExamples[0]).toContain('verifyMarginNotesPhonePage')
    expect(testingExamples[0]).toContain('scroll: true')
    expect(testingExamples[0]).toContain('baseURL')

    // Compile the starter multi-viewport example in testing.ts under strict TypeScript.
    const tempDir = mkdtempSync(join(tmpdir(), 'mn-w40-testing-example-'))
    try {
      const testingTsPath = join(srcDir, 'testing.ts').replace(/\.ts$/, '.js')
      const rewritten = testingExamples[0]!.replace(
        "'@molecule/app-margin-notes-html/testing'",
        JSON.stringify(testingTsPath),
      )
      const exampleFile = join(tempDir, 'starter-example.mts')
      writeFileSync(exampleFile, `${rewritten}\nexport {}\n`, 'utf8')
      const nodeModulesRoot = join(srcDir, '..', '..', '..', '..', '..', 'node_modules')
      const program = ts.createProgram([exampleFile], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        moduleResolution: ts.ModuleResolutionKind.NodeNext,
        typeRoots: [join(nodeModulesRoot, '@types')],
        baseUrl: nodeModulesRoot,
        paths: { '@playwright/test': [join(nodeModulesRoot, '@playwright/test/index.d.ts')] },
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      })
      const diagnostics = ts
        .getPreEmitDiagnostics(program)
        .filter((d) => d.file?.fileName === exampleFile)
      expect(diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'))).toEqual(
        [],
      )
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }

    // Caller checkIds survive across phone and plain composed verifiers; failed tap expectations
    // stay red while follow-only passes when requireTapKind is false; failed assets reject loudly.
    const followOnlyPhonePage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 390,
          viewportHeight: 844,
          hasNotes: true,
          attached: true,
          barVisible: true,
          barPosition: 'fixed',
          barHeightPx: 54,
          barBottomGapPx: 0,
          barSpaceReservedPx: 70,
          readingLineTopPx: 16,
          sideHidden: true,
          canonicalNoteCount: 2,
          duplicateIds: [],
          horizontalOverflowPx: 0,
          proseFontSizePx: 18,
          proseFontFamily: 'system-ui, sans-serif',
          initialPanelOpenHeightPx: 96,
          initialPanelNoteFontSizePx: 14.4,
          initialPanelNoteFontFamily: 'system-ui, sans-serif',
          chosenTapKind: null,
          targetNoteId: null,
          resolvedTargetSelector: null,
          barSwitchChecked: false,
        }) as R,
      locator: () => makeStubLocator(),
    }

    await expect(
      verifyMarginNotesPhonePage(followOnlyPhonePage, {
        panel: { requireTapKind: true },
        switches: false,
        tapTargets: false,
        assets: false,
      }),
    ).rejects.toThrow(/tap-kind/i)

    const phoneInfo: MarginNotesTestInfoLike = { annotations: [] }
    const followOnlyPass = await verifyMarginNotesPhonePage(followOnlyPhonePage, {
      testInfo: phoneInfo,
      emitStdout: false,
      panel: { requireTapKind: false },
      switches: false,
      tapTargets: false,
      assets: false,
      checkIds: { phonePanel: 'CHECK 41 [chk-41414141]' },
    })
    expect(followOnlyPass.measurements.map((m) => m.checkId)).toEqual(['CHECK 41 [chk-41414141]'])
    expect(phoneInfo.annotations).toHaveLength(1)
    expect(phoneInfo.annotations[0]?.description).toContain('CHECK 41 [chk-41414141]')

    const failedAssetPlainPage: MarginNotesPageLike = {
      evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
        const a = (arg ?? {}) as Record<string, unknown>
        if ('checkAssets' in a) {
          return {
            pageUrl: 'http://127.0.0.1/posts/plain/',
            hasRoot: true,
            hasNotes: false,
            attached: false,
            measureDefined: true,
            stylesheetCount: 1,
            scriptCount: 1,
            inlineScriptCount: 0,
            checkedLinkCount: 1,
            jsonLinkCount: 0,
            fragmentLinkCount: 0,
            hasMarginNotesCssRef: true,
            hasMarginNotesJsRef: true,
            resources: [
              {
                kind: 'stylesheet',
                url: 'http://127.0.0.1/margin-notes.css',
                status: 404,
                contentType: 'text/plain',
                byteLength: 0,
              },
            ],
            failures: ['stylesheet http://127.0.0.1/margin-notes.css returned HTTP 404'],
          } as R
        }
        return {
          found: true,
          viewportWidth: 1280,
          hasNotes: false,
          attached: false,
          gutterCount: 0,
          barCount: 0,
          noteCount: 0,
          switchCount: 0,
          rootWidthPx: 576,
          centeredOffsetPx: 0,
          measure: '36rem',
          proseFontSizePx: 20,
          proseLineHeightPx: 32,
          proseFontFamily: 'system-ui, sans-serif',
          horizontalOverflowPx: 0,
        } as R
      },
      locator: () => makeStubLocator(),
    }
    await expect(
      verifyMarginNotesPlainPage(failedAssetPlainPage, { expectedProseFontSizePx: 20 }),
    ).rejects.toThrow(/404|margin-notes\.js/i)
  })
})
