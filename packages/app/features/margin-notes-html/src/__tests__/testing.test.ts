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
      hasNotes: true,
      attached: true,
      barHidden: true,
      sideVisible: true,
      proseWidthPx: 576,
      gutterWidthPx: 288,
      rowDisplayValues: ['grid'],
      stickyPositions: ['sticky'],
      blockingAncestors: [] as string[],
      noteOverlaps: [] as string[],
      proseOverlaps: [] as string[],
      clippedNotes: [] as string[],
      alignmentDrifts: [{ noteId: 's1', drift: 1 }],
      checkedNoteCount: 1,
      horizontalOverflowPx: 0,
    }

    const makePage = (overrides: Partial<typeof baseData>): MarginNotesPageLike => ({
      evaluate: async <R>(_fn: unknown): Promise<R> => ({ ...baseData, ...overrides }) as R,
      locator: () => makeStubLocator(),
    })

    await expect(assertMarginNotesDesktopGeometry(makePage({}))).resolves.toMatchObject({
      proseWidthPx: 576,
      gutterWidthPx: 288,
      checkedNoteCount: 1,
    })

    await expect(
      assertMarginNotesDesktopGeometry(makePage({ noteOverlaps: ['s1/p1(14px)'] })),
    ).rejects.toThrow(/overlap vertically/)

    await expect(
      assertMarginNotesDesktopGeometry(makePage({ proseOverlaps: ['p1(20px)'] })),
    ).rejects.toThrow(/overlap prose column/)

    await expect(
      assertMarginNotesDesktopGeometry(
        makePage({ alignmentDrifts: [{ noteId: 'p1', drift: 22 }] }),
      ),
    ).rejects.toThrow(/drifted 22px/)

    await expect(
      assertMarginNotesDesktopGeometry(makePage({ horizontalOverflowPx: 18 })),
    ).rejects.toThrow(/horizontal overflow/)
  })

  it('rejects out-of-sync aria-checked switches and non-switch roles in assertMarginNotesSwitchToggle', async () => {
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
  })

  it('rejects undersized controls in assertMarginNotesTapTargets and non-plain roots in assertMarginNotesPlainDocument', async () => {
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

  it('rejects phone overflow and duplicate canonical notes in assertMarginNotesPhonePanel', async () => {
    const dupPhonePage: MarginNotesPageLike = {
      evaluate: async <R>(): Promise<R> =>
        ({
          found: true,
          viewportWidth: 390,
          hasNotes: true,
          attached: true,
          barVisible: true,
          sideHidden: true,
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
  })
})
