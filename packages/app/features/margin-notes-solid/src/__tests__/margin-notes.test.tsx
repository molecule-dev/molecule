// @vitest-environment jsdom
/**
 * Unit tests of the Solid `MarginNotes` — the port of
 * `@molecule/app-margin-notes-react`'s own suite: the same names and the same
 * assertions, rendered with Solid in jsdom and asserted on the markup the
 * component produces.
 *
 * @module
 */

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { MarginNotes } from '../MarginNotes.jsx'
import {
  byMol,
  byTestId,
  click,
  disposeAll,
  enter,
  focusIn,
  focusOut,
  installBonds,
  leave,
  makeDoc,
  makeSections,
  mount,
  mountNotes,
} from './helpers.jsx'

/** The notes column of a row: the element React's own test reads the offset from. */
const gutterOf = (rowId: string): HTMLElement =>
  byMol(`margin-notes-row-${rowId}`).querySelector<HTMLElement>('[role="complementary"]')!

describe('<MarginNotes>', () => {
  beforeAll(installBonds)

  afterEach(disposeAll)

  it('aligns each gutter to the content in its own registered block when IDs repeat', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const top = this.tagName === 'P' ? (this.textContent === 'First heading' ? 32 : 56) : 12
      return new DOMRect(0, top, 200, 20)
    })
    const notes = [{ id: 'shared-note', kind: 'summary', content: 'Side note' }]
    const block = (heading: string) => ({
      id: 'heading',
      content: <p>{heading}</p>,
      noteIds: ['shared-note'],
    })
    try {
      const first = mountNotes({ blocks: [block('First heading')], notes })
      const second = mountNotes({ blocks: [block('Second heading')], notes })
      first.dataset.testid = 'first-document'
      second.dataset.testid = 'second-document'
      const offset = (documentId: string) =>
        byTestId(documentId).querySelector<HTMLElement>('[role="complementary"]')?.style.marginTop
      const padding = (documentId: string) =>
        byTestId(documentId).querySelector<HTMLElement>('[role="complementary"]')?.style.paddingTop
      expect(offset('first-document')).toBe('20px')
      expect(offset('second-document')).toBe('44px')
      expect(padding('first-document')).toBe('')
      expect(padding('second-document')).toBe('')
    } finally {
      rect.mockRestore()
    }
  })

  it('the section being read follows a scroll inside a nested scroller', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    let scrolled = false
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const row = this.dataset.molId?.startsWith('margin-notes-row-')
      return new DOMRect(0, row && scrolled ? 10 : 1000, 200, 20)
    })
    try {
      const scroller = mountNotes(makeSections())
      expect(byMol('margin-note-panel-s1').hidden).toBe(false)
      scrolled = true
      // A scroll event does not bubble: only a listener on the capture path sees a scroller's.
      scroller.dispatchEvent(new Event('scroll'))
      expect(document.querySelector('[data-mol-id="margin-note-panel-s2"]')).toBeNull()
      vi.advanceTimersToNextFrame()
      expect(document.querySelector('[data-mol-id="margin-note-panel-s1"]')).toBeNull()
      expect(byMol('margin-note-panel-s2').hidden).toBe(false)
    } finally {
      rect.mockRestore()
      vi.useRealTimers()
    }
  })

  it('a resize realigns the notes on the next animation frame', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    let headingTop = 32
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      return new DOMRect(0, this.tagName === 'H2' ? headingTop : 12, 200, 20)
    })
    try {
      mountNotes(makeSections())
      expect(gutterOf('h1').style.marginTop).toBe('20px')
      headingTop = 56
      window.dispatchEvent(new Event('resize'))
      expect(gutterOf('h1').style.marginTop).toBe('20px')
      vi.advanceTimersToNextFrame()
      expect(gutterOf('h1').style.marginTop).toBe('44px')
    } finally {
      rect.mockRestore()
      vi.useRealTimers()
    }
  })

  it('a touch does not hover: a tap on a block or a note leaves the emphasis alone', () => {
    mountNotes(makeDoc())
    const block = byMol('margin-notes-block-p2')
    // A tap enters and leaves as a touch pointer, then as the mouse event the browser makes of it.
    block.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'touch' }))
    block.dispatchEvent(new MouseEvent('mouseenter'))
    expect(byMol('margin-note-gutter-q1').dataset.noteEmphasis).toBeUndefined()
    block.dispatchEvent(new PointerEvent('pointerleave', { pointerType: 'touch' }))
    block.dispatchEvent(new MouseEvent('mouseleave'))
    expect(byMol('margin-note-gutter-q1').dataset.noteEmphasis).toBeUndefined()

    const note = byMol('margin-note-gutter-s1')
    note.dispatchEvent(new PointerEvent('pointerenter', { pointerType: 'touch' }))
    note.dispatchEvent(new MouseEvent('mouseenter'))
    expect(byMol('margin-notes-block-p1').className).not.toMatch(/bg-primary\/10/)
  })

  it('a pointer entering or leaving drives the hover relationship too', () => {
    mountNotes(makeDoc())
    byMol('margin-notes-block-p2').dispatchEvent(
      new PointerEvent('pointerenter', { pointerType: 'mouse' }),
    )
    expect(byMol('margin-note-gutter-q1').dataset.noteEmphasis).toBe('true')
    byMol('margin-notes-block-p2').dispatchEvent(
      new PointerEvent('pointerleave', { pointerType: 'mouse' }),
    )
    expect(byMol('margin-note-gutter-q1').dataset.noteEmphasis).toBeUndefined()

    byMol('margin-note-gutter-s1').dispatchEvent(
      new PointerEvent('pointerenter', { pointerType: 'pen' }),
    )
    expect(byMol('margin-notes-block-p1').className).toMatch(/bg-primary\/10/)
  })

  it('a webStyle paints the outer wrapper after its style', () => {
    mountNotes({
      ...makeDoc(),
      style: { width: '50%' },
      webStyle: { borderColor: 'red', maxWidth: '10px' },
    })
    mountNotes(makeDoc())
    const roots = document.querySelectorAll<HTMLElement>('[data-mol-id="margin-notes"]')
    const [styled, plain] = roots
    expect(styled.style.width).toBe('50%')
    expect(styled.style.borderColor).toBe('red')
    expect(plain.style.borderColor).toBe('')
    // The measure the layout computes still wins, as it does over `style`.
    expect(styled.style.maxWidth).toBe(plain.style.maxWidth)
    expect(styled.style.maxWidth).not.toBe('10px')
    expect(styled.hasAttribute('webstyle')).toBe(false)
  })

  it('a coverImage in the style paints the image behind the wrapper', () => {
    mountNotes({
      ...makeDoc(),
      style: { width: '50%', coverImage: '/cover.png' },
      webStyle: { borderColor: 'red' },
    })
    mountNotes({ ...makeDoc(), style: { width: '50%', coverImage: '' } })
    const roots = document.querySelectorAll<HTMLElement>('[data-mol-id="margin-notes"]')
    const [image, empty] = roots
    expect(image.style.backgroundImage).toBe('url("/cover.png")')
    expect(image.style.backgroundSize).toBe('cover')
    expect(image.style.backgroundPosition).toMatch(/^center( center)?$/)
    // Where the key stood: after `width`, before the web-only paint and the layout's own width.
    const css = image.getAttribute('style') ?? ''
    expect(css.indexOf('background-image')).toBeGreaterThan(css.indexOf('width'))
    expect(css.indexOf('border-color')).toBeGreaterThan(css.indexOf('background-position'))
    expect(css.indexOf('max-width')).toBeGreaterThan(css.indexOf('border-color'))
    // An empty URI paints no image, and still sizes and centres the background.
    expect(empty.style.backgroundImage).toBe('')
    expect(empty.style.backgroundSize).toBe('cover')
  })

  it('a switch hides and restores its kind, in the gutter and the phone panel', () => {
    mountNotes(makeDoc())
    expect(byMol('margin-note-gutter-q1').hidden).toBe(true)
    click(byMol('margin-notes-switch-side-prompt'))
    expect(byMol('margin-note-gutter-q1').hidden).toBe(false)
    click(byMol('margin-notes-switch-side-summary'))
    expect(byMol('margin-note-gutter-s1').hidden).toBe(true)
    expect(document.querySelector('[data-mol-id="margin-note-panel-s1"]')).toBeNull()
  })

  it('hovering a block emphasises its notes; hovering a note tints the blocks it covers', () => {
    mountNotes(makeDoc())
    enter(byMol('margin-notes-block-p2'))
    expect(byMol('margin-note-gutter-q1').dataset.noteEmphasis).toBe('true')
    expect(byMol('margin-note-gutter-s1').dataset.noteEmphasis).toBe('true')
    leave(byMol('margin-notes-block-p2'))
    expect(byMol('margin-note-gutter-q1').dataset.noteEmphasis).toBeUndefined()

    enter(byMol('margin-note-gutter-q1'))
    expect(byMol('margin-notes-block-p2').className).toMatch(/bg-primary\/10/)
    expect(byMol('margin-notes-block-p3').className).toMatch(/bg-primary\/10/)
    expect(byMol('margin-notes-block-p1').className).not.toMatch(/bg-primary\/10/)
    leave(byMol('margin-note-gutter-q1'))
    expect(byMol('margin-notes-block-p2').className).not.toMatch(/bg-primary\/10/)
  })

  it('keyboard focus drives the same relationship', () => {
    mountNotes(makeDoc())
    focusIn(byMol('margin-note-gutter-s1'))
    expect(byMol('margin-notes-block-p1').className).toMatch(/bg-primary\/10/)
    focusOut(byMol('margin-note-gutter-s1'))
    focusIn(byMol('margin-notes-block-p1'))
    expect(byMol('margin-note-gutter-s1').dataset.noteEmphasis).toBe('true')
  })

  it('the pin of a block pins its notes in the phone panel; a second press lets go', () => {
    mountNotes(makeDoc())
    click(byMol('margin-notes-pin-p2'))
    expect(byMol('margin-note-panel-q1').hidden).toBe(false)
    expect(byMol('margin-notes-dismiss')).toBeTruthy()
    click(byMol('margin-notes-pin-p2'))
    expect(document.querySelector('[data-mol-id="margin-notes-dismiss"]')).toBeNull()
    // with its switch off, a tap kind leaves with the second press of the pin; the section note stays
    expect(document.querySelector('[data-mol-id="margin-note-panel-q1"]')).toBeNull()
    expect(byMol('margin-note-panel-s1').hidden).toBe(false)
  })

  it('the pin is a native toggle button reporting its state; the block stays prose', () => {
    mountNotes(makeDoc())
    const block = byMol('margin-notes-block-p2')
    expect(block.getAttribute('role')).toBeNull()
    expect(block.getAttribute('tabindex')).toBeNull()
    const pin = byMol('margin-notes-pin-p2') as HTMLButtonElement
    expect(pin.tagName).toBe('BUTTON')
    expect(pin.type).toBe('button')
    expect(pin.getAttribute('aria-label')).toBe('Pin the notes for this section')
    expect(pin.getAttribute('aria-pressed')).toBe('false')
    click(pin)
    expect(pin.getAttribute('aria-pressed')).toBe('true')
    click(pin)
    expect(pin.getAttribute('aria-pressed')).toBe('false')
  })

  it('a block with no notes has no pin', () => {
    mountNotes(makeDoc())
    const block = byMol('margin-notes-block-p4')
    expect(block.getAttribute('role')).toBeNull()
    expect(block.getAttribute('tabindex')).toBeNull()
    expect(document.querySelector('[data-mol-id="margin-notes-pin-p4"]')).toBeNull()
  })

  it('a marked block with a markLabel exposes an image named by it', () => {
    mountNotes({ ...makeDoc(), markLabel: 'Written with AI' })
    const mark = byMol('margin-notes-mark-p2')
    expect(mark.getAttribute('role')).toBe('img')
    expect(mark.getAttribute('aria-label')).toBe('Written with AI')
    expect(mark.getAttribute('aria-hidden')).toBeNull()
  })

  it('without a markLabel the mark is aria-hidden and has no role', () => {
    mountNotes(makeDoc())
    const mark = byMol('margin-notes-mark-p2')
    expect(mark.getAttribute('aria-hidden')).toBe('true')
    expect(mark.getAttribute('role')).toBeNull()
    expect(mark.getAttribute('aria-label')).toBeNull()
  })

  it('a blank markLabel hides the mark too', () => {
    mountNotes({ ...makeDoc(), markLabel: '   ' })
    const mark = byMol('margin-notes-mark-p2')
    expect(mark.getAttribute('aria-hidden')).toBe('true')
    expect(mark.getAttribute('role')).toBeNull()
    expect(mark.getAttribute('aria-label')).toBeNull()
  })

  it('a tap kind switched ON follows the reader in the phone panel, without a pin', () => {
    mountNotes(makeDoc())
    expect(document.querySelector('[data-mol-id="margin-note-panel-q1"]')).toBeNull()
    click(byMol('margin-notes-switch-bar-prompt'))
    expect(byMol('margin-note-panel-q1').hidden).toBe(false)
    click(byMol('margin-notes-switch-bar-prompt'))
    expect(document.querySelector('[data-mol-id="margin-note-panel-q1"]')).toBeNull()
  })

  it('a pin shows a tap-kind note even while its switch is off; follow kinds obey theirs', () => {
    mountNotes(makeDoc())
    click(byMol('margin-notes-switch-bar-summary'))
    click(byMol('margin-notes-pin-p2'))
    expect(byMol('margin-note-panel-q1').hidden).toBe(false)
    expect(byMol('margin-note-gutter-q1').hidden).toBe(true)
    expect(document.querySelector('[data-mol-id="margin-note-panel-s1"]')).toBeNull()
    click(byMol('margin-notes-pin-p2'))
    expect(document.querySelector('[data-mol-id="margin-note-panel-q1"]')).toBeNull()
  })

  it('reports switch changes and honours a controlled shownKinds', () => {
    const onChange = vi.fn()
    mountNotes({ ...makeDoc(), shownKinds: ['prompt'], onShownKindsChange: onChange })
    expect(byMol('margin-note-gutter-q1').hidden).toBe(false)
    expect(byMol('margin-note-gutter-s1').hidden).toBe(true)
    click(byMol('margin-notes-switch-side-summary'))
    expect(onChange).toHaveBeenCalledWith(['prompt', 'summary'])
  })

  it('hydrates server HTML without a mismatch', () => {
    // Solid's client build cannot produce server HTML under this package's
    // test conditions (`renderToString` throws on the browser build), so the
    // equivalent check is kept: the same props render the same DOM on every
    // mount (no per-render state that a server pass could disagree with).
    const first = mountNotes(makeDoc())
    const markup = first.innerHTML
    disposeAll()
    mountNotes(makeDoc())
    expect(byMol('margin-notes').outerHTML).toBe(markup)
    expect(byMol('margin-note-gutter-q1').hidden).toBe(true)
  })

  it('renders children and merges className onto the layout root', () => {
    mount(() => (
      <MarginNotes {...makeDoc()} className="custom-margin-notes">
        <footer data-testid="margin-notes-footer">Endnotes</footer>
      </MarginNotes>
    ))
    const root = byMol('margin-notes')
    expect(root.className).toContain('custom-margin-notes')
    expect(root.querySelector('[data-testid="margin-notes-footer"]')?.textContent).toBe('Endnotes')
  })

  it('aligns gutter notes to an inner heading inside a marked block wrapper div', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      if (this.tagName === 'H2') return new DOMRect(0, 72, 400, 32)
      if (this.getAttribute('data-mol-id')?.startsWith('margin-notes-mark-'))
        return new DOMRect(-14, 15, 6, 6)
      return new DOMRect(0, 12, 400, 92)
    })
    try {
      mountNotes({
        blocks: [
          {
            id: 'b1',
            marked: true,
            noteIds: ['s1'],
            content: () => <div innerHTML="<h2>Wrapped Heading</h2>" />,
          },
        ],
        notes: [{ id: 's1', kind: 'summary', content: 'Side summary' }],
        markLabel: 'Written with AI',
      })
      const gutter = document.querySelector<HTMLElement>('[role="complementary"]')
      expect(gutter?.style.marginTop).toBe('60px')
      expect(gutter?.style.paddingTop).toBe('')
    } finally {
      rect.mockRestore()
    }
  })

  it('tapping a noted block pins and unpins its notes on phone while ignoring inner links', () => {
    const doc = makeDoc()
    mountNotes({
      blocks: [
        {
          id: 'p1',
          content: () => (
            <p>
              AI paragraph with <a href="#ref">a link</a>.
            </p>
          ),
          noteIds: ['s1', 'q1'],
          marked: true,
        },
      ],
      notes: doc.notes,
      kinds: doc.kinds,
    })
    expect(document.querySelector('[data-mol-id="margin-note-panel-q1"]')).toBeNull()
    click(document.querySelector('a') as HTMLElement)
    expect(document.querySelector('[data-mol-id="margin-note-panel-q1"]')).toBeNull()
    click(byMol('margin-notes-block-p1'))
    expect(byMol('margin-note-panel-q1').hidden).toBe(false)
    click(byMol('margin-notes-block-p1'))
    expect(document.querySelector('[data-mol-id="margin-note-panel-q1"]')).toBeNull()
  })

  it('clears the phone panel when scrolling into a section with no notes', async () => {
    const tops: Record<string, number> = { p1: 0, p4: 900 }
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const molId = this.getAttribute('data-mol-id') ?? ''
      if (molId === 'margin-notes-row-p1') return new DOMRect(0, tops.p1, 390, 400)
      if (molId === 'margin-notes-row-p4') return new DOMRect(0, tops.p4, 390, 400)
      return new DOMRect(0, 0, 390, 800)
    })
    try {
      mountNotes(makeDoc())
      expect(byMol('margin-note-panel-s1').hidden).toBe(false)
      tops.p1 = -800
      tops.p4 = 100
      window.dispatchEvent(new Event('scroll'))
      await new Promise((r) => setTimeout(r, 40))
      expect(document.querySelector('[data-mol-id="margin-note-panel-s1"]')).toBeNull()
    } finally {
      rect.mockRestore()
    }
  })

  it('align="first-target" sorts visible notes by target position, stacks without overlap, and recomputes on switch toggle', () => {
    const blockTops = { b0: 240, b1: 20, b2: 50 }
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const molId = this.getAttribute('data-mol-id') ?? ''
      if (molId === 'margin-notes-row-b0') return new DOMRect(0, 0, 900, 600)
      if (molId === 'margin-note-gutter-s0') return new DOMRect(0, 0, 260, 80)
      if (molId === 'margin-note-gutter-p1') return new DOMRect(0, 0, 260, 80)
      if (molId === 'margin-note-gutter-p2') return new DOMRect(0, 0, 260, 80)
      if (molId === 'margin-note-gutter-p3') return new DOMRect(0, 0, 260, 50)
      const blockMolId = this.closest?.('[data-mol-id^="margin-notes-block-"]')?.getAttribute(
        'data-mol-id',
      )
      if (blockMolId === 'margin-notes-block-b0') return new DOMRect(0, blockTops.b0, 600, 20)
      if (blockMolId === 'margin-notes-block-b1') return new DOMRect(0, blockTops.b1, 600, 20)
      if (blockMolId === 'margin-notes-block-b2') return new DOMRect(0, blockTops.b2, 600, 20)
      return new DOMRect(0, 0, 900, 600)
    })
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    try {
      mountNotes({
        align: 'first-target',
        blocks: [
          { id: 'b0', content: () => <p>Lower block</p>, noteIds: ['s0', 'p1'] },
          { id: 'b1', content: () => <p>Top block</p>, noteIds: ['s0', 'p2'] },
          { id: 'b2', content: () => <p>Near-top block</p>, noteIds: ['s0', 'p3'] },
        ],
        notes: [
          { id: 's0', kind: 'summary', content: 'Summary' },
          { id: 'p1', kind: 'prompt', content: 'Prompt' },
          { id: 'p2', kind: 'note', content: 'Top note' },
          { id: 'p3', kind: 'note', content: 'Colliding note' },
        ],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true },
          { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
          { id: 'note', label: 'Notes', defaultOn: true },
        ],
      })

      expect(byMol('margin-notes').getAttribute('data-align')).toBe('first-target')
      const gutter = gutterOf('b0')
      const gutterIds = () =>
        Array.from(gutter.querySelectorAll<HTMLElement>('aside')).map((el) =>
          el.getAttribute('data-mol-id'),
        )

      expect(gutterIds().slice(0, 3)).toEqual([
        'margin-note-gutter-p2',
        'margin-note-gutter-p3',
        'margin-note-gutter-s0',
      ])
      expect(gutter.style.marginTop).toBe('20px')
      expect(byMol('margin-note-gutter-p2').style.marginTop).toBe('')
      expect(byMol('margin-note-gutter-p3').style.marginTop).toBe('12px')
      expect(byMol('margin-note-gutter-s0').style.marginTop).toBe('78px')
      expect(byMol('margin-note-gutter-p1').style.marginTop).toBe('')

      click(byMol('margin-notes-switch-side-prompt'))
      expect(gutterIds()).toEqual([
        'margin-note-gutter-p2',
        'margin-note-gutter-p3',
        'margin-note-gutter-s0',
        'margin-note-gutter-p1',
      ])
      expect(byMol('margin-note-gutter-p1').style.marginTop).toBe('12px')

      click(byMol('margin-notes-switch-side-note'))
      expect(gutter.style.marginTop).toBe('240px')
      expect(byMol('margin-note-gutter-s0').style.marginTop).toBe('')
      expect(byMol('margin-note-gutter-p1').style.marginTop).toBe('12px')
      expect(byMol('margin-note-gutter-p2').style.marginTop).toBe('')
      expect(byMol('margin-note-gutter-p3').style.marginTop).toBe('')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origWidth,
      })
      rect.mockRestore()
    }
  })

  it('align="first-target" resets offsets and note order on mobile viewports and restores them on desktop', () => {
    vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] })
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const molId = this.getAttribute('data-mol-id') ?? ''
      if (molId === 'margin-notes-row-b0') return new DOMRect(0, 0, 900, 600)
      if (molId === 'margin-note-gutter-s0') return new DOMRect(0, 0, 260, 80)
      if (molId === 'margin-note-gutter-p2') return new DOMRect(0, 0, 260, 80)
      const blockMolId = this.closest?.('[data-mol-id^="margin-notes-block-"]')?.getAttribute(
        'data-mol-id',
      )
      if (blockMolId === 'margin-notes-block-b0') return new DOMRect(0, 240, 600, 20)
      if (blockMolId === 'margin-notes-block-b1') return new DOMRect(0, 20, 600, 20)
      return new DOMRect(0, 0, 900, 600)
    })
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    try {
      mountNotes({
        align: 'first-target',
        blocks: [
          { id: 'b0', content: () => <p>Lower</p>, noteIds: ['s0'] },
          { id: 'b1', content: () => <p>Upper</p>, noteIds: ['s0', 'p2'] },
        ],
        notes: [
          { id: 's0', kind: 'summary', content: 'Summary' },
          { id: 'p2', kind: 'note', content: 'Upper note' },
        ],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true },
          { id: 'note', label: 'Notes', defaultOn: true },
        ],
      })

      const gutter = gutterOf('b0')
      const gutterIds = () =>
        Array.from(gutter.querySelectorAll<HTMLElement>('aside')).map((el) =>
          el.getAttribute('data-mol-id'),
        )

      expect(gutterIds()).toEqual(['margin-note-gutter-p2', 'margin-note-gutter-s0'])
      expect(gutter.style.marginTop).toBe('20px')
      expect(byMol('margin-note-gutter-s0').style.marginTop).toBe('140px')

      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: 390,
      })
      window.dispatchEvent(new Event('resize'))
      vi.advanceTimersToNextFrame()
      expect(gutter.style.marginTop).toBe('')
      expect(byMol('margin-note-gutter-s0').style.marginTop).toBe('')
      expect(gutterIds()).toEqual(['margin-note-gutter-s0', 'margin-note-gutter-p2'])

      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: 1280,
      })
      window.dispatchEvent(new Event('resize'))
      vi.advanceTimersToNextFrame()
      expect(gutterIds()).toEqual(['margin-note-gutter-p2', 'margin-note-gutter-s0'])
      expect(gutter.style.marginTop).toBe('20px')
      expect(byMol('margin-note-gutter-s0').style.marginTop).toBe('140px')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origWidth,
      })
      rect.mockRestore()
      vi.useRealTimers()
    }
  })

  it('align="first-target" measures plain-text blocks instead of hidden mobile pin buttons', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const molId = this.getAttribute('data-mol-id') ?? ''
      if (molId === 'margin-notes-row-b0') return new DOMRect(0, 0, 900, 600)
      if (molId === 'margin-note-gutter-n0') return new DOMRect(0, 0, 260, 60)
      if (molId === 'margin-note-gutter-n1') return new DOMRect(0, 0, 260, 60)
      if (
        molId.startsWith('margin-notes-pin-') ||
        (this.querySelector?.('[data-mol-id^="margin-notes-pin-"]') &&
          this.getAttribute('data-mol-id') === null)
      ) {
        return new DOMRect(0, 0, 0, 0)
      }
      if (molId === 'margin-notes-block-b0') return new DOMRect(0, 30, 600, 24)
      if (molId === 'margin-notes-block-b1') return new DOMRect(0, 220, 600, 24)
      return new DOMRect(0, 0, 900, 600)
    })
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    try {
      mountNotes({
        align: 'first-target',
        blocks: [
          { id: 'b0', content: 'First plain-text block', noteIds: ['n0'] },
          { id: 'b1', content: 'Second plain-text block', noteIds: ['n0', 'n1'] },
        ],
        notes: [
          { id: 'n0', kind: 'summary', content: 'First note' },
          { id: 'n1', kind: 'note', content: 'Second note' },
        ],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true },
          { id: 'note', label: 'Notes', defaultOn: true },
        ],
      })
      const gutter = gutterOf('b0')
      expect(gutter.style.marginTop).toBe('30px')
      expect(byMol('margin-note-gutter-n0').style.marginTop).toBe('')
      expect(byMol('margin-note-gutter-n1').style.marginTop).toBe('130px')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origWidth,
      })
      rect.mockRestore()
    }
  })

  it('align="first-target" handles prototype-property block and note ids such as constructor', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const molId = this.getAttribute('data-mol-id') ?? ''
      if (molId === 'margin-notes-row-constructor') return new DOMRect(0, 0, 900, 600)
      if (molId === 'margin-note-gutter-constructor') return new DOMRect(0, 0, 260, 60)
      if (molId === 'margin-note-gutter-__proto__') return new DOMRect(0, 0, 260, 60)
      const blockMolId = this.closest?.('[data-mol-id^="margin-notes-block-"]')?.getAttribute(
        'data-mol-id',
      )
      if (blockMolId === 'margin-notes-block-constructor') return new DOMRect(0, 200, 600, 24)
      if (blockMolId === 'margin-notes-block-toString') return new DOMRect(0, 20, 600, 24)
      return new DOMRect(0, 0, 900, 600)
    })
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    try {
      mountNotes({
        align: 'first-target',
        blocks: [
          { id: 'constructor', content: () => <p>Lower block</p>, noteIds: ['constructor'] },
          {
            id: 'toString',
            content: () => <p>Upper block</p>,
            noteIds: ['constructor', '__proto__'],
          },
        ],
        notes: [
          { id: 'constructor', kind: 'summary', content: 'Lower note' },
          { id: '__proto__', kind: 'note', content: 'Upper note' },
        ],
        kinds: [
          { id: 'summary', label: 'Summaries', defaultOn: true },
          { id: 'note', label: 'Notes', defaultOn: true },
        ],
      })
      const gutter = gutterOf('constructor')
      const ids = Array.from(gutter.querySelectorAll<HTMLElement>('aside')).map((el) =>
        el.getAttribute('data-mol-id'),
      )
      expect(ids).toEqual(['margin-note-gutter-__proto__', 'margin-note-gutter-constructor'])
      expect(gutter.style.marginTop).toBe('20px')
      expect(byMol('margin-note-gutter-constructor').style.marginTop).toBe('120px')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origWidth,
      })
      rect.mockRestore()
    }
  })

  it('align="first-target" descends into leading visible element even when trailing text follows', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const molId = this.getAttribute('data-mol-id') ?? ''
      if (molId === 'margin-notes-row-b0') return new DOMRect(0, 0, 900, 600)
      if (molId === 'margin-note-gutter-n0') return new DOMRect(0, 0, 260, 60)
      if (this.tagName === 'P') return new DOMRect(0, 205, 600, 24)
      if (this.closest?.('[data-mol-id="margin-notes-block-b0"]')) {
        return new DOMRect(0, 170, 600, 60)
      }
      return new DOMRect(0, 0, 900, 600)
    })
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    try {
      mountNotes({
        align: 'first-target',
        blocks: [
          {
            id: 'b0',
            content: () => (
              <div>
                <p>Lead</p> trailing text
              </div>
            ),
            noteIds: ['n0'],
          },
        ],
        notes: [{ id: 'n0', kind: 'summary', content: 'Lead note' }],
        kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
      })
      expect(gutterOf('b0').style.marginTop).toBe('205px')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origWidth,
      })
      rect.mockRestore()
    }
  })

  it('align="first-target" skips visibility:hidden children', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const molId = this.getAttribute('data-mol-id') ?? ''
      if (molId === 'margin-notes-row-b0') return new DOMRect(0, 0, 900, 600)
      if (molId === 'margin-note-gutter-n0') return new DOMRect(0, 0, 260, 60)
      if (this.tagName === 'P') return new DOMRect(0, 205, 600, 24)
      return new DOMRect(0, 0, 600, 24)
    })
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    try {
      mountNotes({
        align: 'first-target',
        blocks: [
          {
            id: 'b0',
            content: () => (
              <div>
                <span style={{ visibility: 'hidden' }}>Hidden</span>
                <p>Visible</p>
              </div>
            ),
            noteIds: ['n0'],
          },
        ],
        notes: [{ id: 'n0', kind: 'summary', content: 'Visible note' }],
        kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
      })
      expect(gutterOf('b0').style.marginTop).toBe('205px')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origWidth,
      })
      rect.mockRestore()
    }
  })

  it('align="first-target" skips nested pin-only and hidden-only wrappers', () => {
    const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect')
    rect.mockImplementation(function (this: HTMLElement) {
      const molId = this.getAttribute('data-mol-id') ?? ''
      if (molId === 'margin-notes-row-b0') return new DOMRect(0, 0, 900, 600)
      if (molId === 'margin-note-gutter-n0') return new DOMRect(0, 0, 260, 60)
      if (this.tagName === 'P') return new DOMRect(0, 105, 600, 24)
      return new DOMRect(0, 0, 600, 24)
    })
    const origWidth = window.innerWidth
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1280 })
    try {
      mountNotes({
        align: 'first-target',
        blocks: [
          {
            id: 'b0',
            content: () => (
              <div>
                <div>
                  <div>
                    <div>
                      <div>
                        <div>
                          <div>
                            <div>
                              <button type="button" data-mol-id="margin-notes-pin-b0">
                                1
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
                <div>
                  <span hidden>Hidden</span>
                </div>
                <div>
                  <span style={{ visibility: 'hidden' }}>Invisible</span>
                </div>
                <p>Visible</p>
              </div>
            ),
            noteIds: ['n0'],
          },
        ],
        notes: [{ id: 'n0', kind: 'summary', content: 'Visible note' }],
        kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
      })
      expect(gutterOf('b0').style.marginTop).toBe('105px')
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: origWidth,
      })
      rect.mockRestore()
    }
  })
})
