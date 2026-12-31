import { describe, expect, it } from 'vitest'

import {
  assertMarginNotesDesktopGeometry,
  assertMarginNotesPhonePanel,
  assertMarginNotesPlainDocument,
  assertMarginNotesSwitchToggle,
  assertMarginNotesTapTargets,
  type MarginNotesLocatorLike,
  type MarginNotesPageLike,
} from '../testing.js'

function makeStubLocator(onClick?: () => void): MarginNotesLocatorLike {
  const loc: MarginNotesLocatorLike = {
    first: () => loc,
    nth: () => loc,
    locator: () => loc,
    count: async () => 1,
    isVisible: async () => true,
    boundingBox: async () => ({ x: 0, y: 0, width: 100, height: 48 }),
    getAttribute: async () => null,
    click: async () => {
      onClick?.()
    },
  }
  return loc
}

describe('@molecule/app-margin-notes-html/testing structural helpers', () => {
  it('fails loudly when desktop geometry reports overlapping notes, prose overlap, or overflow', async () => {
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
      maxAlignmentDriftPx: 2,
      alignmentDrifts: [
        { noteId: 's1', driftPx: 1.4 },
        { noteId: 'p1', driftPx: 2.2 },
      ],
      noteOverlapCount: 0,
      proseOverlapCount: 0,
      clippedNoteCount: 0,
      horizontalOverflowPx: 0,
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
  })

  it('returns structured switch toggle measurements and rejects out-of-sync or broken toggles', async () => {
    let checked = false
    const workingTogglePage: MarginNotesPageLike = {
      evaluate: async <R>(_fn: unknown, arg?: unknown): Promise<R> => {
        if (arg === undefined) return undefined as R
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
          noteCount: 3,
          visibleNotes: checked ? 3 : 0,
          panelNotes: 0,
        } as R
      },
      locator: () =>
        makeStubLocator(() => {
          checked = !checked
        }),
    }

    await expect(assertMarginNotesSwitchToggle(workingTogglePage, 'prompt')).resolves.toEqual({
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
        makeStubLocator(() => {
          brokenChecked = !brokenChecked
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
          hasNotes: true,
          visible: [
            { label: 'margin-notes-switch-side-summary', width: 112, height: 46 },
            { label: 'margin-notes-switch-side-prompt', width: 96, height: 44 },
          ],
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesTapTargets(goodTargetsPage)).resolves.toEqual({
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
          hasNotes: false,
          attached: false,
          gutterCount: 0,
          barCount: 0,
          noteCount: 0,
          switchCount: 0,
          rootWidthPx: 576,
          measure: '36rem',
          horizontalOverflowPx: 0,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesPlainDocument(cleanPlainPage)).resolves.toEqual({
      rootWidthPx: 576,
      measure: '36rem',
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
          hasNotes: false,
          attached: false,
          gutterCount: 0,
          barCount: 0,
          noteCount: 0,
          switchCount: 1,
          rootWidthPx: 576,
          measure: '36rem',
          horizontalOverflowPx: 0,
        }) as R,
      locator: () => makeStubLocator(),
    }
    await expect(assertMarginNotesPlainDocument(dirtyPlainPage)).rejects.toThrow(/0 switches/)
  })

  it('returns structured phone-panel measurements and rejects overflow, duplicate nodes, and failed dismissal', async () => {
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
            dismissHidden: !revealed,
          } as R
        }
        if ('targetSelector' in a && !('tapKindId' in a)) {
          return undefined as R
        }
        return {
          found: true,
          viewportWidth: 390,
          hasNotes: true,
          attached: true,
          barVisible: true,
          sideHidden: true,
          canonicalNoteCount: 4,
          duplicateIds: [],
          horizontalOverflowPx: 0,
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
      horizontalOverflowPx: 0,
      canonicalNoteCount: 4,
      verifiedTapKindId: 'prompt',
      verifiedNoteId: 'p1',
      onStateVisiblePx: 48,
      tapRevealVisiblePx: 48,
      dismissVerified: {
        secondTap: true,
        escape: true,
        dismissButton: true,
      },
    })

    const dupPhonePage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 390,
          hasNotes: true,
          attached: true,
          barVisible: true,
          sideHidden: true,
          canonicalNoteCount: 2,
          duplicateIds: ['p1'],
          horizontalOverflowPx: 0,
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
          hasNotes: true,
          attached: true,
          barVisible: true,
          sideHidden: true,
          canonicalNoteCount: 2,
          duplicateIds: [],
          horizontalOverflowPx: 24,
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
  })
})
