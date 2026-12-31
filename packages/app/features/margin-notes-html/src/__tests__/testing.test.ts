import { describe, expect, it } from 'vitest'

import {
  assertMarginNotesDesktopGeometry,
  assertMarginNotesHoverFocus,
  assertMarginNotesPhonePanel,
  assertMarginNotesPlainDocument,
  assertMarginNotesSwitches,
  assertMarginNotesSwitchToggle,
  assertMarginNotesTapTargets,
  type MarginNotesLocatorLike,
  type MarginNotesPageLike,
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
  })
})
