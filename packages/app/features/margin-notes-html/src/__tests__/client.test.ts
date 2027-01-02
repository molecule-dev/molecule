import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  attachMarginNotes,
  getMarginNotesReadingLineTop,
  marginNotesScript,
  scrollMarginNotesSectionIntoView,
} from '../client.js'
import { renderMarginNotes } from '../render.js'

const layout = renderMarginNotes({
  blocks: [
    { id: 'b0', html: '<p>Lead.</p>', noteIds: ['s0'] },
    { id: 'b1', html: '<h2>One</h2>', noteIds: ['s1'] },
    { id: 'b2', html: '<p>AI text.</p>', noteIds: ['s1', 'p0'], marked: true },
    { id: 'b3', html: '<h2>Two</h2><p>Nothing to say.</p>' },
  ],
  notes: [
    { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>The lead.</p>' },
    { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Section one.</p>' },
    { id: 'p0', kind: 'prompt', label: 'Prompt · model-x', html: '<p>write it</p>' },
  ],
  kinds: [
    { id: 'summary', label: 'Summaries', defaultOn: true },
    { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
  ],
})

const $ = <T extends Element = HTMLElement>(sel: string): T =>
  document.querySelector(sel) as unknown as T
const panelVisible = (): string[] =>
  [...document.querySelectorAll('[data-mn-panel] [data-mn-note]:not([hidden])')].map(
    (n) => n.getAttribute('data-mn-note') ?? '',
  )
const flushFrames = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 30))
}

/** Stubs viewport width and `matchMedia` for desktop (>= 768) or phone (< 768). */
function setViewportWidth(width: number): void {
  vi.stubGlobal('innerWidth', width)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width') ? width < 768 : width >= 768,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
}

/** Rows' tops (and their heading/prose anchors) as the page would lay them out, scrolled by `y`. */
function layoutRows(y: number): void {
  const tops: Record<string, number> = { b0: 0, b1: 800, b2: 1000, b3: 1800 }
  for (const row of document.querySelectorAll<HTMLElement>('[data-mn-row]')) {
    const top = tops[row.getAttribute('data-mn-row') ?? ''] - y
    const rect = () => ({ top, height: 40 }) as DOMRect
    row.getBoundingClientRect = rect
    const anchor =
      row.querySelector<HTMLElement>(
        '[data-mn-prose] > [data-mn-block]:first-child > :is(h1,h2,h3,h4,h5,h6)',
      ) ?? row.querySelector<HTMLElement>('[data-mn-prose]')
    if (anchor) anchor.getBoundingClientRect = rect
  }
}

describe('attachMarginNotes', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = `<header>${layout.switchesHtml}</header>${layout.html}`
    vi.stubGlobal('innerHeight', 800)
    setViewportWidth(1280)
    layoutRows(0)
    attachMarginNotes(document)
  })

  it('maintains exactly one DOM element per canonical note and moves it between gutter and panel on resize', () => {
    const s0Before = $<HTMLElement>('[data-mn-note="s0"]')
    const s1Before = $<HTMLElement>('[data-mn-note="s1"]')
    const p0Before = $<HTMLElement>('[data-mn-note="p0"]')
    expect(document.querySelectorAll('[data-mn-note="s0"]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-mn-note="s1"]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-mn-note="p0"]')).toHaveLength(1)
    expect(s0Before.getAttribute('data-mn-where')).toBe('gutter')
    expect(panelVisible()).toEqual([])

    // Resize to phone: s0 moves (same node reference!) into the panel.
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    expect(document.querySelectorAll('[data-mn-note="s0"]')).toHaveLength(1)
    expect($<HTMLElement>('[data-mn-note="s0"]')).toBe(s0Before)
    expect(s0Before.getAttribute('data-mn-where')).toBe('panel')
    expect(s0Before.getAttribute('data-mol-id')).toBe('margin-note-panel-s0')
    expect(panelVisible()).toEqual(['s0'])

    // Pin b2 (moves s1 and p0 into panel, restores s0 to gutter).
    $('[data-mn-block="b2"]').click()
    expect(panelVisible()).toEqual(['s1', 'p0'])
    expect($<HTMLElement>('[data-mn-note="s1"]')).toBe(s1Before)
    expect($<HTMLElement>('[data-mn-note="p0"]')).toBe(p0Before)
    expect(s0Before.getAttribute('data-mn-where')).toBe('gutter')

    // Resize back to desktop: s1 and p0 return to their original sticky slot in exact order.
    setViewportWidth(1280)
    window.dispatchEvent(new Event('resize'))
    expect(panelVisible()).toEqual([])
    const stickyIds = [
      ...$('[data-mn-row="b1"] [data-mn-sticky]').querySelectorAll('[data-mn-note]'),
    ].map((n) => n.getAttribute('data-mn-note'))
    expect(stickyIds).toEqual(['s1', 'p0'])
    expect(s1Before.getAttribute('data-mn-where')).toBe('gutter')
    expect(p0Before.getAttribute('data-mn-where')).toBe('gutter')
    expect(p0Before.hidden).toBe(true)
    expect(document.querySelectorAll('[data-mn-note="s1"]')).toHaveLength(1)
    expect(document.querySelectorAll('[data-mn-note="p0"]')).toHaveLength(1)
  })

  it('a switch shows and hides its kind everywhere and keeps both switch sets in step', () => {
    const sidePrompt = $('[data-mn-switches="side"] [data-mn-kind="prompt"]')
    const barPrompt = $('[data-mn-switches="bar"] [data-mn-kind="prompt"]')
    const gutterPrompt = $<HTMLElement>('[data-mn-where="gutter"][data-mn-note="p0"]')
    expect(gutterPrompt.hidden).toBe(true)
    sidePrompt.click()
    expect(gutterPrompt.hidden).toBe(false)
    expect(sidePrompt.getAttribute('aria-checked')).toBe('true')
    expect(barPrompt.getAttribute('aria-checked')).toBe('true')
    barPrompt.click()
    expect(gutterPrompt.hidden).toBe(true)
    expect(sidePrompt.getAttribute('aria-checked')).toBe('false')
  })

  it('hovering and keyboard-focusing blocks/notes stay independent', () => {
    $('[data-mn-block="b2"]').dispatchEvent(new Event('focus'))
    $('[data-mn-block="b2"]').dispatchEvent(new MouseEvent('mouseenter'))
    expect($('[data-mn-note="s1"]').hasAttribute('data-mn-emphasis')).toBe(true)
    // Pointer leaving must not clear keyboard focus emphasis.
    $('[data-mn-block="b2"]').dispatchEvent(new MouseEvent('mouseleave'))
    expect($('[data-mn-note="s1"]').hasAttribute('data-mn-emphasis')).toBe(true)
    $('[data-mn-block="b2"]').dispatchEvent(new Event('blur'))
    expect($('[data-mn-note="s1"]').hasAttribute('data-mn-emphasis')).toBe(false)

    const noteS1 = $('[data-mn-note="s1"]')
    noteS1.dispatchEvent(new Event('focus'))
    noteS1.dispatchEvent(new MouseEvent('mouseenter'))
    expect($('[data-mn-block="b1"]').hasAttribute('data-mn-tint')).toBe(true)
    expect($('[data-mn-block="b2"]').hasAttribute('data-mn-tint')).toBe(true)
    expect($('[data-mn-block="b0"]').hasAttribute('data-mn-tint')).toBe(false)
    noteS1.dispatchEvent(new MouseEvent('mouseleave'))
    expect($('[data-mn-block="b1"]').hasAttribute('data-mn-tint')).toBe(true)
    noteS1.dispatchEvent(new Event('blur'))
    expect($('[data-mn-block="b1"]').hasAttribute('data-mn-tint')).toBe(false)
  })

  it('the phone panel follows the section being read, and closes in a section with nothing', async () => {
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    expect(panelVisible()).toEqual(['s0'])
    layoutRows(900) // b1's top has passed the reading line
    window.dispatchEvent(new Event('scroll'))
    await flushFrames()
    expect(panelVisible()).toEqual(['s1'])
    layoutRows(1700) // deep in section two, which has no notes
    window.dispatchEvent(new Event('scroll'))
    await flushFrames()
    expect(panelVisible()).toEqual([])
    expect($('[data-mn-panel]').hasAttribute('data-mn-open')).toBe(false)
  })

  it('a tap on an AI paragraph shows its prompt even while prompts are off; a second tap lets go', () => {
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    $('[data-mn-block="b2"]').click()
    expect(panelVisible()).toEqual(expect.arrayContaining(['s1', 'p0']))
    expect($<HTMLElement>('[data-mn-dismiss]').hidden).toBe(false)
    $('[data-mn-block="b2"]').click()
    expect(panelVisible()).toEqual(['s0'])
    expect($<HTMLElement>('[data-mn-dismiss]').hidden).toBe(true)
  })

  it('phone dismissal separates clearing the tapped note from keeping the panel open for enabled follow notes vs closing when none remain', async () => {
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    layoutRows(900)
    window.dispatchEvent(new Event('scroll'))
    await flushFrames()
    const target = $<HTMLElement>('[data-mn-block="b2"]')
    const panel = $<HTMLElement>('[data-mn-panel]')
    const dismissBtn = $<HTMLElement>('[data-mn-dismiss]')
    const p0 = $<HTMLElement>('[data-mn-note="p0"]')

    // 1. With follow switch ON (Summaries ON), dismissing p0 via second tap, Escape, and [data-mn-dismiss]
    //    clears p0 back to gutter while keeping the panel open with s1.
    for (const dismissAction of [
      () => target.click(),
      () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      () => dismissBtn.click(),
    ]) {
      target.click()
      expect(panelVisible()).toEqual(['s1', 'p0'])
      expect(target.hasAttribute('data-mn-pinned')).toBe(true)
      expect(dismissBtn.hidden).toBe(false)
      dismissAction()
      expect(p0.getAttribute('data-mn-where')).toBe('gutter')
      expect(target.hasAttribute('data-mn-pinned')).toBe(false)
      expect(dismissBtn.hidden).toBe(true)
      expect(panel.hasAttribute('data-mn-open')).toBe(true)
      expect(panelVisible()).toEqual(['s1'])
    }

    // 2. With follow switch OFF (Summaries OFF), dismissing p0 closes the panel completely across all 3 triggers.
    $('[data-mn-switches="bar"] [data-mn-kind="summary"]').click()
    expect(panel.hasAttribute('data-mn-open')).toBe(false)
    for (const dismissAction of [
      () => target.click(),
      () => document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })),
      () => dismissBtn.click(),
    ]) {
      target.click()
      expect(panelVisible()).toEqual(['p0'])
      expect(panel.hasAttribute('data-mn-open')).toBe(true)
      expect(target.hasAttribute('data-mn-pinned')).toBe(true)
      expect(dismissBtn.hidden).toBe(false)
      dismissAction()
      expect(p0.getAttribute('data-mn-where')).toBe('gutter')
      expect(target.hasAttribute('data-mn-pinned')).toBe(false)
      expect(dismissBtn.hidden).toBe(true)
      expect(panel.hasAttribute('data-mn-open')).toBe(false)
      expect(panelVisible()).toEqual([])
    }
  })

  it('renders optional barLabel on phone switches and aligns through nested wrapper divs', () => {
    const custom = renderMarginNotes({
      blocks: [
        { id: 'w0', html: '<div><h2>Wrapped heading</h2></div>', noteIds: ['s0'], marked: true },
      ],
      notes: [{ id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Sum.</p>' }],
      kinds: [{ id: 'summary', label: 'Summaries', barLabel: 'Summary', defaultOn: true }],
    })
    document.body.innerHTML = `<header>${custom.switchesHtml}</header>${custom.html}`
    expect($('[data-mol-id="margin-notes-switch-side-summary"]').textContent).toBe('Summaries')
    expect($('[data-mol-id="margin-notes-switch-bar-summary"]').textContent).toBe('Summary')
    const row = $<HTMLElement>('[data-mn-row="w0"]')
    const heading = $<HTMLElement>('h2')
    row.getBoundingClientRect = () => ({ top: 10 }) as DOMRect
    heading.getBoundingClientRect = () => ({ top: 70 }) as DOMRect
    attachMarginNotes(document)
    expect($<HTMLElement>('[data-mn-sticky]').style.getPropertyValue('--mn-offset')).toBe('60px')
  })

  it('a tap that opens the panel over its paragraph scrolls the paragraph clear, so a second tap reaches it', async () => {
    // x426, 2026-09-29: a whole-brief prompt grew the panel over the paragraph
    // just tapped; the second tap landed on the panel and nothing let go.
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    const bar = $('[data-mn-bar]')
    bar.getBoundingClientRect = () => ({ top: 500 }) as DOMRect
    $('[data-mn-block="b2"]').getBoundingClientRect = () => ({ top: 470, height: 60 }) as DOMRect
    const scrollBy = vi.fn()
    vi.stubGlobal('scrollBy', scrollBy)
    $('[data-mn-block="b2"]').click()
    await new Promise((r) => setTimeout(r, 300))
    expect(scrollBy).toHaveBeenCalledWith(0, 470 + 60 - 500 + 16)
    // Already clear of the bar: the page stays where the reader left it.
    $('[data-mn-block="b2"]').click()
    $('[data-mn-block="b2"]').getBoundingClientRect = () => ({ top: 100, height: 60 }) as DOMRect
    scrollBy.mockClear()
    $('[data-mn-block="b2"]').click()
    await new Promise((r) => setTimeout(r, 300))
    expect(scrollBy).not.toHaveBeenCalled()
    // A summary-only block (no tap-kind notes) is not pinned when tap kinds exist.
    $('[data-mn-block="b2"]').click()
    $('[data-mn-block="b0"]').click()
    expect($('[data-mn-block="b0"]').hasAttribute('data-mn-pinned')).toBe(false)
    vi.unstubAllGlobals()
  })

  it('a tap kind switched ON follows the reader on a phone, without a tap', async () => {
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    layoutRows(900) // reading section one, which has an AI paragraph
    window.dispatchEvent(new Event('scroll'))
    await flushFrames()
    expect(panelVisible()).toEqual(['s1'])
    $('[data-mn-switches="bar"] [data-mn-kind="prompt"]').click()
    expect(panelVisible()).toEqual(expect.arrayContaining(['s1', 'p0']))
    $('[data-mn-switches="bar"] [data-mn-kind="prompt"]').click()
    expect(panelVisible()).toEqual(['s1'])
  })

  it('attaching twice does not double-bind', () => {
    attachMarginNotes(document)
    $('[data-mn-switches="side"] [data-mn-kind="prompt"]').click()
    expect($('[data-mn-where="gutter"][data-mn-note="p0"]').hasAttribute('hidden')).toBe(false)
  })

  it('the shipped script string runs on its own', () => {
    document.body.innerHTML = `<header>${layout.switchesHtml}</header>${layout.html}`
    new Function(marginNotesScript)()
    $('[data-mn-switches="side"] [data-mn-kind="prompt"]').click()
    expect($('[data-mn-where="gutter"][data-mn-note="p0"]').hasAttribute('hidden')).toBe(false)
  })

  it('ignores Enter and Space dispatched from interactive descendants inside a block', () => {
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    const block = $('[data-mn-block="b2"]')
    const link = document.createElement('a')
    link.href = 'https://example.com'
    link.textContent = 'reference'
    block.appendChild(link)
    const enterEvent = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    })
    link.dispatchEvent(enterEvent)
    expect(enterEvent.defaultPrevented).toBe(false)
    expect(block.hasAttribute('data-mn-pinned')).toBe(false)
    const spaceEvent = new KeyboardEvent('keydown', {
      key: ' ',
      bubbles: true,
      cancelable: true,
    })
    link.dispatchEvent(spaceEvent)
    expect(spaceEvent.defaultPrevented).toBe(false)
    expect(block.hasAttribute('data-mn-pinned')).toBe(false)
  })

  it('supports targetsInHtml inner targets, keeps row follow-notes when pinning a prompt-only target, supports tap-dismiss when prompt switch is ON, and dismisses on Escape', async () => {
    const composite = renderMarginNotes({
      blocks: [
        { id: 'h0', section: 'sec-0', html: '<h2>Intro</h2>', noteIds: ['s0'] },
        {
          id: 'q1',
          section: 'sec-1',
          targetsInHtml: true,
          noteIds: ['s1', 'p1'],
          html:
            '<blockquote>' +
            '<p>Human quote.</p>' +
            '<p id="ai-piece" data-mn-target data-mn-marked data-mn-notes="p1" tabindex="0">AI quote.</p>' +
            '</blockquote>',
        },
      ],
      notes: [
        { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Intro sum.</p>' },
        { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Quote sum.</p>' },
        { id: 'p1', kind: 'prompt', label: 'Prompt', html: '<p>Write quote.</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
      ],
    })
    document.body.innerHTML = `<header>${composite.switchesHtml}</header>${composite.html}`
    vi.stubGlobal('innerHeight', 800)
    setViewportWidth(1280)
    const rows = [...document.querySelectorAll<HTMLElement>('[data-mn-row]')]
    rows[0]!.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
    rows[1]!.getBoundingClientRect = () => ({ top: 800 }) as DOMRect
    attachMarginNotes(document)

    // Desktop: focusing the prompt-only inner target emphasizes ONLY p1, not s1.
    const aiPiece = $('#ai-piece')
    aiPiece.dispatchEvent(new Event('focus'))
    expect($('[data-mn-note="p1"]').hasAttribute('data-mn-emphasis')).toBe(true)
    expect($('[data-mn-note="s1"]').hasAttribute('data-mn-emphasis')).toBe(false)
    aiPiece.dispatchEvent(new Event('blur'))

    // Phone: tapping prompt-only inner target shows BOTH row summary s1 AND prompt p1.
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    aiPiece.click()
    expect(panelVisible()).toEqual(['s1', 'p1'])
    expect(aiPiece.hasAttribute('data-mn-pinned')).toBe(true)

    // Scrolling into sec-1 (which contains aiPiece) keeps aiPiece pinned.
    rows[0]!.getBoundingClientRect = () => ({ top: -700 }) as DOMRect
    rows[0]!.querySelector<HTMLElement>('h2')!.getBoundingClientRect = () =>
      ({ top: -700 }) as DOMRect
    rows[1]!.getBoundingClientRect = () => ({ top: -10 }) as DOMRect
    rows[1]!.querySelector<HTMLElement>('[data-mn-prose]')!.getBoundingClientRect = () =>
      ({ top: -10 }) as DOMRect
    window.dispatchEvent(new Event('scroll'))
    await flushFrames()
    expect(aiPiece.hasAttribute('data-mn-pinned')).toBe(true)
    expect(panelVisible()).toEqual(['s1', 'p1'])

    // Escape clears pinned state.
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(aiPiece.hasAttribute('data-mn-pinned')).toBe(false)
    expect(panelVisible()).toEqual(['s1'])

    // With Prompts switch ON, tapping once pins and tapping again (or Escape / Hide notes) dismisses p1 in this section.
    $('[data-mn-switches="bar"] [data-mn-kind="prompt"]').click()
    expect(panelVisible()).toEqual(['s1', 'p1'])
    aiPiece.click()
    expect(aiPiece.hasAttribute('data-mn-pinned')).toBe(true)
    aiPiece.click()
    expect(aiPiece.hasAttribute('data-mn-pinned')).toBe(false)
    expect(panelVisible()).toEqual(['s1'])

    // Dismiss via Escape while Prompts switch is ON also suppresses p1 instead of re-opening it.
    aiPiece.click()
    expect(panelVisible()).toEqual(['s1', 'p1'])
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    expect(aiPiece.hasAttribute('data-mn-pinned')).toBe(false)
    expect(panelVisible()).toEqual(['s1'])

    // Scrolling to another section clears dismissed state.
    rows[0]!.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
    rows[0]!.querySelector<HTMLElement>('h2')!.getBoundingClientRect = () => ({ top: 0 }) as DOMRect
    rows[1]!.getBoundingClientRect = () => ({ top: 800 }) as DOMRect
    rows[1]!.querySelector<HTMLElement>('[data-mn-prose]')!.getBoundingClientRect = () =>
      ({ top: 800 }) as DOMRect
    window.dispatchEvent(new Event('scroll'))
    await flushFrames()
    expect(panelVisible()).toEqual(['s0'])
  })
})

describe('the phone bar reserves its space at the end of the page', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    document.documentElement.style.removeProperty('--mn-bar-space')
    document.body.innerHTML = `<main>${layout.html}</main><footer>© footer</footer>`
    vi.stubGlobal('innerHeight', 800)
    setViewportWidth(390)
    layoutRows(0)
  })

  it('sets the space on the document, not the article, so a footer after it clears the bar', () => {
    attachMarginNotes(document)
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toMatch(/px$/)
    expect(document.querySelector('[data-mn-spacer]')).toBeNull()
  })

  it('re-measures whenever the bar changes size (the panel opens with a transition)', () => {
    // x291, 2026-09-28: measured once on the next frame, the half-open panel
    // reserved too little and the footer's last line sat under it.
    // Assigned from the fake ResizeObserver's constructor, so no initializer:
    // `= null` would narrow these to `null` here and `resized?.()` to never.
    let resized: (() => void) | undefined
    let observed: Element | undefined
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(cb: () => void) {
          resized = cb
        }
        observe(el: Element): void {
          observed = el
        }
        disconnect(): void {}
      },
    )
    attachMarginNotes(document)
    expect(observed).toBe(document.querySelector('[data-mn-bar]'))
    Object.defineProperty(observed, 'offsetHeight', { configurable: true, value: 300 })
    resized?.()
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('316px')
    vi.unstubAllGlobals()
  })

  it('tracks visible heading/prose anchors via IntersectionObserver clipped by sticky header and switch strip without panel-height oscillation', async () => {
    const ioInstances: Array<{
      cb: (
        entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>,
      ) => void
      options?: IntersectionObserverInit
      observed: Element[]
      disconnected: boolean
    }> = []
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        entry: (typeof ioInstances)[number]
        constructor(
          cb: (
            entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>,
          ) => void,
          options?: IntersectionObserverInit,
        ) {
          this.entry = { cb, options, observed: [], disconnected: false }
          ioInstances.push(this.entry)
        }
        observe(el: Element): void {
          this.entry.observed.push(el)
        }
        disconnect(): void {
          this.entry.disconnected = true
        }
      },
    )
    vi.stubGlobal('innerHeight', 800)
    const root = document.querySelector('[data-mn-root]') as HTMLElement
    root.style.setProperty('--mn-sticky-top', '68px')
    const bar = document.querySelector('[data-mn-bar]') as HTMLElement
    const strip = document.querySelector('[data-mn-switches="bar"]') as HTMLElement
    strip.getBoundingClientRect = () => new DOMRect(0, 748, 390, 52)
    // Simulate a panel whose height grows dramatically when s1 is selected (top 748 -> 520).
    bar.getBoundingClientRect = () =>
      panelVisible().includes('s1') ? new DOMRect(0, 520, 390, 280) : new DOMRect(0, 748, 390, 52)
    const rows = [...document.querySelectorAll<HTMLElement>('[data-mn-row]')]
    const anchor0 = rows[0]!.querySelector('[data-mn-prose]')!
    const anchor1 = rows[1]!.querySelector('h2')!
    const anchor2 = rows[2]!.querySelector('h2')!
    ;(anchor0 as HTMLElement).getBoundingClientRect = () => new DOMRect(0, 0, 390, 380)
    ;(anchor1 as HTMLElement).getBoundingClientRect = () => new DOMRect(0, 800, 390, 40)
    ;(anchor2 as HTMLElement).getBoundingClientRect = () => new DOMRect(0, 1600, 390, 40)

    attachMarginNotes(document)
    expect(ioInstances).toHaveLength(1)
    expect(ioInstances[0]!.observed).toEqual([anchor0, anchor1, anchor2])
    expect(ioInstances[0]!.options?.rootMargin).toBe('-68px 0px -52px 0px')
    expect(panelVisible()).toEqual(['s0'])

    // Section 1 heading enters the upper reading band below sticky header and above switch strip.
    ;(anchor0 as HTMLElement).getBoundingClientRect = () => new DOMRect(0, -680, 390, 380)
    ;(anchor1 as HTMLElement).getBoundingClientRect = () => new DOMRect(0, 120, 390, 40)
    ;(anchor2 as HTMLElement).getBoundingClientRect = () => new DOMRect(0, 920, 390, 40)
    ioInstances[0]!.cb([
      { target: anchor0, isIntersecting: false, intersectionRatio: 0 },
      { target: anchor1, isIntersecting: true, intersectionRatio: 1 },
    ])
    await flushFrames()
    expect(panelVisible()).toEqual(['s1'])

    // Repeated observer ticks do not oscillate back to s0 when panel grows.
    ioInstances[0]!.cb([{ target: anchor1, isIntersecting: true, intersectionRatio: 1 }])
    await flushFrames()
    expect(panelVisible()).toEqual(['s1'])

    // Deep jump where no anchor is intersecting falls back to last passed anchor (anchor2 -> empty section).
    ;(anchor0 as HTMLElement).getBoundingClientRect = () => new DOMRect(0, -1700, 390, 380)
    ;(anchor1 as HTMLElement).getBoundingClientRect = () => new DOMRect(0, -900, 390, 40)
    ;(anchor2 as HTMLElement).getBoundingClientRect = () => new DOMRect(0, -100, 390, 40)
    ioInstances[0]!.cb([{ target: anchor1, isIntersecting: false, intersectionRatio: 0 }])
    await flushFrames()
    expect(panelVisible()).toEqual([])

    // Changing --mn-sticky-top on viewport resize rebuilds the observer with the new rootMargin.
    root.style.setProperty('--mn-sticky-top', '44px')
    window.dispatchEvent(new Event('resize'))
    expect(ioInstances).toHaveLength(2)
    expect(ioInstances[0]!.disconnected).toBe(true)
    expect(ioInstances[1]!.options?.rootMargin).toBe('-44px 0px -52px 0px')

    // Complex CSS expressions (calc() + nested custom properties) resolve via the hidden fixed
    // probe element and rebuild when the resolved offset changes on resize even if the raw
    // --mn-sticky-top expression stays unchanged.
    root.style.setProperty('--header-height', '3.5rem')
    root.style.setProperty('--mn-sticky-top', 'calc(var(--header-height) + 1.25rem)')
    window.dispatchEvent(new Event('resize'))
    expect(ioInstances).toHaveLength(3)
    expect(ioInstances[2]!.options?.rootMargin).toBe('-76px 0px -52px 0px')

    root.style.setProperty('--header-height', '4.5rem')
    window.dispatchEvent(new Event('resize'))
    expect(ioInstances).toHaveLength(4)
    expect(ioInstances[3]!.options?.rootMargin).toBe('-92px 0px -52px 0px')

    // clamp() and viewport-relative lengths (vh) also resolve cleanly through the layout probe.
    root.style.setProperty('--mn-sticky-top', 'clamp(48px, 10vh, 96px)')
    window.dispatchEvent(new Event('resize'))
    expect(ioInstances).toHaveLength(5)
    expect(ioInstances[4]!.options?.rootMargin).toBe('-77px 0px -52px 0px')

    // Probe element is always cleaned up after measuring.
    expect(root.querySelectorAll('[aria-hidden="true"][style*="position: fixed"]')).toHaveLength(0)
    vi.unstubAllGlobals()
  })

  it('does not pin a block or display Hide notes when zero notes qualify for display', () => {
    const followOnly = renderMarginNotes({
      blocks: [
        { id: 'f0', section: 'sec-0', html: '<p>Lead.</p>', noteIds: ['fs0'] },
        { id: 'f1', section: 'sec-1', html: '<p>Hidden follow only.</p>', noteIds: ['fp1'] },
      ],
      notes: [
        { id: 'fs0', kind: 'summary', label: 'TL;DR', html: '<p>Lead sum.</p>' },
        { id: 'fp1', kind: 'prompt', label: 'Prompt', html: '<p>Off follow prompt.</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
        { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'follow' },
      ],
    })
    document.body.innerHTML = `<header>${followOnly.switchesHtml}</header>${followOnly.html}`
    setViewportWidth(390)
    attachMarginNotes(document)

    // Tapping f1 (whose only kind is OFF and not a tap kind) must not pin f1 or show Hide notes.
    $('[data-mn-block="f1"]').click()
    expect($('[data-mn-block="f1"]').hasAttribute('data-mn-pinned')).toBe(false)
    expect($<HTMLElement>('[data-mn-dismiss]').hidden).toBe(true)
    expect(panelVisible()).toEqual(['fs0'])

    // Turning Summaries OFF and tapping f1 leaves the panel closed and Hide notes hidden.
    $('[data-mn-switches="bar"] [data-mn-kind="summary"]').click()
    $('[data-mn-block="f1"]').click()
    expect($('[data-mn-block="f1"]').hasAttribute('data-mn-pinned')).toBe(false)
    expect($('[data-mn-panel]').hasAttribute('data-mn-open')).toBe(false)
    expect($<HTMLElement>('[data-mn-dismiss]').hidden).toBe(true)
  })

  it('selects a short final section when scrolled to the bottom of the page', async () => {
    vi.stubGlobal('innerHeight', 800)
    vi.stubGlobal('scrollY', 400)
    Object.defineProperty(document.documentElement, 'scrollHeight', {
      configurable: true,
      value: 1200,
    })
    const rows = [...document.querySelectorAll<HTMLElement>('[data-mn-row]')]
    rows[0]!.getBoundingClientRect = () => new DOMRect(0, -400, 390, 500)
    rows[1]!.getBoundingClientRect = () => new DOMRect(0, 100, 390, 450)
    rows[2]!.getBoundingClientRect = () => new DOMRect(0, 550, 390, 180)
    attachMarginNotes(document)
    // Row 2 is below the top of viewport (at 550px), yet visible at page bottom.
    expect(panelVisible()).toEqual([])
    vi.unstubAllGlobals()
  })
})

describe('align: "first-target" desktop alignment mode', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    vi.stubGlobal('innerHeight', 900)
    setViewportWidth(1280)
  })

  it('keeps default align: "row" behavior untouched without per-note offsets', () => {
    const rowLayout = renderMarginNotes({
      blocks: [
        { id: 'r0', section: 's', html: '<div><h2>Heading</h2></div>', noteIds: ['s1'] },
        { id: 'r1', section: 's', html: '<p>Para far down.</p>', noteIds: ['s1', 'p1'] },
      ],
      notes: [
        { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Summary.</p>' },
        { id: 'p1', kind: 'prompt', label: 'Prompt', html: '<p>Prompt.</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: true },
      ],
    })
    document.body.innerHTML = `<header>${rowLayout.switchesHtml}</header>${rowLayout.html}`
    const row = $<HTMLElement>('[data-mn-row="r0"]')
    const heading = $<HTMLElement>('h2')
    const para = $<HTMLElement>('[data-mn-block="r1"] > p')
    row.getBoundingClientRect = () => new DOMRect(0, 100, 900, 600)
    heading.getBoundingClientRect = () => new DOMRect(0, 130, 600, 40)
    para.getBoundingClientRect = () => new DOMRect(0, 400, 600, 50)
    attachMarginNotes(document)

    expect($<HTMLElement>('[data-mn-root]').dataset.mnAlign).toBeUndefined()
    expect($<HTMLElement>('[data-mn-sticky]').style.getPropertyValue('--mn-offset')).toBe('30px')
    expect($<HTMLElement>('[data-mn-note="s1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '',
    )
    expect($<HTMLElement>('[data-mn-note="p1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '',
    )
  })

  it('aligns each visible note beside its first matching block or inner target (unwrapping bare divs)', () => {
    const firstTarget = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'h0', section: 'sec', html: '<div><h2>Heading</h2></div>', noteIds: ['s1'] },
        {
          id: 'q1',
          section: 'sec',
          targetsInHtml: true,
          noteIds: ['s1', 'p1'],
          html:
            '<blockquote>' +
            '<p id="human-line">Human quote.</p>' +
            '<p id="ai-target" data-mn-target data-mn-notes="p1" tabindex="0">AI quote.</p>' +
            '</blockquote>',
        },
        {
          id: 'p2-blk',
          section: 'sec',
          html: '<p id="p2-text">Later AI.</p>',
          noteIds: ['s1', 'p1', 'p2'],
        },
      ],
      notes: [
        { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Summary.</p>' },
        { id: 'p1', kind: 'prompt', label: 'Prompt 1', html: '<p>Prompt 1.</p>' },
        { id: 'p2', kind: 'prompt', label: 'Prompt 2', html: '<p>Prompt 2.</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: true },
      ],
    })
    document.body.innerHTML = `<header>${firstTarget.switchesHtml}</header>${firstTarget.html}`
    const row = $<HTMLElement>('[data-mn-row="h0"]')
    const sticky = $<HTMLElement>('[data-mn-sticky]')
    // Simulate computed flex row-gap of 12px on the sticky container.
    sticky.style.rowGap = '12px'
    row.getBoundingClientRect = () => new DOMRect(0, 100, 900, 800)
    $<HTMLElement>('h2').getBoundingClientRect = () => new DOMRect(0, 124, 600, 40) // desired 24
    $<HTMLElement>('#ai-target').getBoundingClientRect = () => new DOMRect(0, 400, 600, 40) // desired 300
    $<HTMLElement>('#p2-text').getBoundingClientRect = () => new DOMRect(0, 650, 600, 40) // desired 550
    $<HTMLElement>('[data-mn-note="s1"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="p1"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 100)
    $<HTMLElement>('[data-mn-note="p2"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 60)

    attachMarginNotes(document)

    // s1 desired=24, height=80 -> bottom=104, sticky --mn-offset=24px, s1 --mn-note-offset=0px
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('24px')
    expect($<HTMLElement>('[data-mn-note="s1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '0px',
    )
    // p1 targets #ai-target (not #p2-blk): desired=300, naturalTop=104+12=116 -> extra=184px, bottom=400
    expect($<HTMLElement>('[data-mn-note="p1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '184px',
    )
    // p2 targets #p2-blk: desired=550, naturalTop=400+12=412 -> extra=138px
    expect($<HTMLElement>('[data-mn-note="p2"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '138px',
    )
  })

  it('stacks colliding notes downward with at least the sticky gap (and fallback 12px) so notes never overlap', () => {
    const colliding = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'c0', section: 's', html: '<p id="t0">First.</p>', noteIds: ['n0'] },
        { id: 'c1', section: 's', html: '<p id="t1">Close second.</p>', noteIds: ['n0', 'n1'] },
        { id: 'c2', section: 's', html: '<p id="t2">Third far below.</p>', noteIds: ['n0', 'n2'] },
      ],
      notes: [
        { id: 'n0', kind: 'summary', label: 'A', html: '<p>A</p>' },
        { id: 'n1', kind: 'prompt', label: 'B', html: '<p>B</p>' },
        { id: 'n2', kind: 'prompt', label: 'C', html: '<p>C</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: true },
      ],
    })
    document.body.innerHTML = `<header>${colliding.switchesHtml}</header>${colliding.html}`
    const row = $<HTMLElement>('[data-mn-row="c0"]')
    const sticky = $<HTMLElement>('[data-mn-sticky]')
    // No CSS gap set on sticky -> flexGap=0, fallback minGap=12px!
    row.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600)
    $<HTMLElement>('#t0').getBoundingClientRect = () => new DOMRect(0, 10, 600, 20) // desired 10
    $<HTMLElement>('#t1').getBoundingClientRect = () => new DOMRect(0, 40, 600, 20) // desired 40 (collides with n0 bottom 110)
    $<HTMLElement>('#t2').getBoundingClientRect = () => new DOMRect(0, 300, 600, 20) // desired 300
    $<HTMLElement>('[data-mn-note="n0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 100)
    $<HTMLElement>('[data-mn-note="n1"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="n2"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 50)

    attachMarginNotes(document)

    // n0 placed at 10..110. n1 desired=40 < minTop(122) -> pushed to 122 (margin 12px, zero overlap), ends at 202.
    // n2 desired=300 >= minTop(214) -> placed at 300 (margin 300 - 202 = 98px).
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('10px')
    expect($<HTMLElement>('[data-mn-note="n0"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '0px',
    )
    expect($<HTMLElement>('[data-mn-note="n1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '12px',
    )
    expect($<HTMLElement>('[data-mn-note="n2"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '98px',
    )

    // When sticky has computed row-gap: 16px, flex supplies the 16px gap and n2 accounts for it.
    sticky.style.rowGap = '16px'
    window.dispatchEvent(new Event('resize'))
    // n0: 10..110. n1: minTop=126, naturalTop=126 -> extra=0px, ends at 206.
    // n2: naturalTop=206+16=222, desired=300 -> extra=78px.
    expect($<HTMLElement>('[data-mn-note="n1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '0px',
    )
    expect($<HTMLElement>('[data-mn-note="n2"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '78px',
    )
  })

  it('skips hidden notes from collision stacking and recomputes offsets on switch toggle', () => {
    const toggleable = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'b0', section: 's', html: '<p id="p-top">Top.</p>', noteIds: ['s0'] },
        { id: 'b1', section: 's', html: '<p id="p-mid">Middle.</p>', noteIds: ['s0', 'pr0'] },
        { id: 'b2', section: 's', html: '<p id="p-bot">Bottom.</p>', noteIds: ['s0', 'pr1'] },
      ],
      notes: [
        { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Sum</p>' },
        { id: 'pr0', kind: 'prompt', label: 'Prompt 0', html: '<p>P0</p>' },
        { id: 'pr1', kind: 'prompt', label: 'Prompt 1', html: '<p>P1</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
      ],
    })
    document.body.innerHTML = `<header>${toggleable.switchesHtml}</header>${toggleable.html}`
    const row = $<HTMLElement>('[data-mn-row="b0"]')
    const sticky = $<HTMLElement>('[data-mn-sticky]')
    sticky.style.rowGap = '12px'
    row.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600)
    $<HTMLElement>('#p-top').getBoundingClientRect = () => new DOMRect(0, 0, 600, 30)
    $<HTMLElement>('#p-mid').getBoundingClientRect = () => new DOMRect(0, 200, 600, 30)
    $<HTMLElement>('#p-bot').getBoundingClientRect = () => new DOMRect(0, 220, 600, 30)
    $<HTMLElement>('[data-mn-note="s0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="pr0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 90)
    $<HTMLElement>('[data-mn-note="pr1"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 70)

    attachMarginNotes(document)

    // Initially only s0 is visible; hidden prompts have no offset.
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('0px')
    expect($<HTMLElement>('[data-mn-note="pr0"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '',
    )
    expect($<HTMLElement>('[data-mn-note="pr1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '',
    )

    // Turn Prompts ON -> pr0 aligns at 200 (extra = 200 - 92 = 108px), pr1 collides (220 < 302) -> extra 0px.
    $('[data-mn-switches="side"] [data-mn-kind="prompt"]').click()
    expect($<HTMLElement>('[data-mn-note="pr0"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '108px',
    )
    expect($<HTMLElement>('[data-mn-note="pr1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '0px',
    )

    // Turn Summaries OFF -> s0 is hidden and cleared, pr0 becomes first visible so sticky moves to 200px!
    $('[data-mn-switches="side"] [data-mn-kind="summary"]').click()
    expect($<HTMLElement>('[data-mn-note="s0"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '',
    )
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('200px')
    expect($<HTMLElement>('[data-mn-note="pr0"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '0px',
    )
  })

  it('resets per-note and sticky offsets on narrow/mobile viewports and restores them on desktop', () => {
    const responsive = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'm0', section: 's', html: '<p id="mp0">Top.</p>', noteIds: ['ms0'] },
        { id: 'm1', section: 's', html: '<p id="mp1">Lower.</p>', noteIds: ['ms0', 'mp-note'] },
      ],
      notes: [
        { id: 'ms0', kind: 'summary', label: 'TL;DR', html: '<p>Sum</p>' },
        { id: 'mp-note', kind: 'prompt', label: 'Prompt', html: '<p>Pr</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: true },
      ],
    })
    document.body.innerHTML = `<header>${responsive.switchesHtml}</header>${responsive.html}`
    const row = $<HTMLElement>('[data-mn-row="m0"]')
    const sticky = $<HTMLElement>('[data-mn-sticky]')
    sticky.style.rowGap = '12px'
    row.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600)
    $<HTMLElement>('#mp0').getBoundingClientRect = () => new DOMRect(0, 20, 600, 30)
    $<HTMLElement>('#mp1').getBoundingClientRect = () => new DOMRect(0, 300, 600, 30)
    $<HTMLElement>('[data-mn-note="ms0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="mp-note"]').getBoundingClientRect = () =>
      new DOMRect(0, 0, 260, 80)

    attachMarginNotes(document)
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('20px')
    expect(
      $<HTMLElement>('[data-mn-note="mp-note"]').style.getPropertyValue('--mn-note-offset'),
    ).toBe('188px')

    // Switch to phone width (< 768px): all alignment offsets must be cleared.
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('')
    expect($<HTMLElement>('[data-mn-note="ms0"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '',
    )
    expect(
      $<HTMLElement>('[data-mn-note="mp-note"]').style.getPropertyValue('--mn-note-offset'),
    ).toBe('')

    // Switch back to desktop: offsets recompute accurately.
    setViewportWidth(1280)
    window.dispatchEvent(new Event('resize'))
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('20px')
    expect(
      $<HTMLElement>('[data-mn-note="mp-note"]').style.getPropertyValue('--mn-note-offset'),
    ).toBe('188px')
  })

  it('recomputes via ResizeObserver and visibilitychange, and cleans up both on detach', () => {
    const roInstances: Array<{
      cb: () => void
      observed: Element[]
      disconnected: boolean
    }> = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        entry: (typeof roInstances)[number]
        constructor(cb: () => void) {
          this.entry = { cb, observed: [], disconnected: false }
          roInstances.push(this.entry)
        }
        observe(el: Element): void {
          this.entry.observed.push(el)
        }
        disconnect(): void {
          this.entry.disconnected = true
        }
      },
    )

    const removeDocListener = vi.spyOn(document, 'removeEventListener')
    const dynamic = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'd0', section: 's', html: '<p id="dp0">Top.</p>', noteIds: ['ds0'] },
        { id: 'd1', section: 's', html: '<p id="dp1">Lower.</p>', noteIds: ['ds0', 'dp-note'] },
      ],
      notes: [
        { id: 'ds0', kind: 'summary', label: 'TL;DR', html: '<p>Sum</p>' },
        { id: 'dp-note', kind: 'prompt', label: 'Prompt', html: '<p>Pr</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: true },
      ],
    })
    document.body.innerHTML = `<header>${dynamic.switchesHtml}</header>${dynamic.html}`
    const root = $<HTMLElement>('[data-mn-root]')
    const row = $<HTMLElement>('[data-mn-row="d0"]')
    const prose = $<HTMLElement>('[data-mn-prose]')
    const sticky = $<HTMLElement>('[data-mn-sticky]')
    sticky.style.rowGap = '12px'
    row.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600)
    let dp1Top = 250
    $<HTMLElement>('#dp0').getBoundingClientRect = () => new DOMRect(0, 0, 600, 30)
    $<HTMLElement>('#dp1').getBoundingClientRect = () => new DOMRect(0, dp1Top, 600, 30)
    $<HTMLElement>('[data-mn-note="ds0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="dp-note"]').getBoundingClientRect = () =>
      new DOMRect(0, 0, 260, 80)

    attachMarginNotes(document)

    // Both bar observer and layout observer are registered, and layout observer watches prose & row.
    const layoutRo = roInstances.find((r) => r.observed.includes(prose))
    expect(layoutRo).toBeDefined()
    expect(layoutRo!.observed).toContain(row)
    expect(
      $<HTMLElement>('[data-mn-note="dp-note"]').style.getPropertyValue('--mn-note-offset'),
    ).toBe('158px')

    // Layout shift triggers ResizeObserver -> recomputes alignment.
    dp1Top = 340
    layoutRo!.cb()
    expect(
      $<HTMLElement>('[data-mn-note="dp-note"]').style.getPropertyValue('--mn-note-offset'),
    ).toBe('248px')

    // Tab becoming visible triggers visibilitychange -> recomputes alignment.
    dp1Top = 400
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
    expect(
      $<HTMLElement>('[data-mn-note="dp-note"]').style.getPropertyValue('--mn-note-offset'),
    ).toBe('308px')

    // Detach root and trigger visibilitychange -> disconnects observers & removes listener cleanly.
    root.remove()
    document.dispatchEvent(new Event('visibilitychange'))
    expect(roInstances.every((r) => r.disconnected)).toBe(true)
    expect(removeDocListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    removeDocListener.mockRestore()
    vi.unstubAllGlobals()
  })

  it('shipped marginNotesScript works standalone in align: "first-target" mode', () => {
    const standalone = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'x0', section: 's', html: '<p id="xp0">First.</p>', noteIds: ['xs0'] },
        { id: 'x1', section: 's', html: '<p id="xp1">Second.</p>', noteIds: ['xs0', 'xp-note'] },
      ],
      notes: [
        { id: 'xs0', kind: 'summary', label: 'TL;DR', html: '<p>Sum</p>' },
        { id: 'xp-note', kind: 'prompt', label: 'Prompt', html: '<p>Pr</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: true },
      ],
    })
    document.body.innerHTML = `<header>${standalone.switchesHtml}</header>${standalone.html}`
    $<HTMLElement>('[data-mn-row="x0"]').getBoundingClientRect = () => new DOMRect(0, 0, 900, 600)
    $<HTMLElement>('#xp0').getBoundingClientRect = () => new DOMRect(0, 0, 600, 30)
    $<HTMLElement>('#xp1').getBoundingClientRect = () => new DOMRect(0, 300, 600, 30)
    $<HTMLElement>('[data-mn-note="xs0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="xp-note"]').getBoundingClientRect = () =>
      new DOMRect(0, 0, 260, 80)
    new Function(marginNotesScript)()
    expect(
      $<HTMLElement>('[data-mn-note="xp-note"]').style.getPropertyValue('--mn-note-offset'),
    ).toBe('220px')
  })

  it('stably sorts visible notes by measured first-target vertical top before collision stacking and preserves DOM order on ties', () => {
    // Note n1 is declared before n2 in block.noteIds, but n2 targets an earlier inner paragraph (top=100)
    // while n1 targets a later inner paragraph (top=350), and n3 ties with n1 (top=350).
    const reversed = renderMarginNotes({
      align: 'first-target',
      blocks: [
        {
          id: 'rev-blk',
          section: 's',
          targetsInHtml: true,
          noteIds: ['n1', 'n2', 'n3'],
          html:
            '<div>' +
            '<p id="early-p" data-mn-target data-mn-notes="n2" tabindex="0">Earlier passage.</p>' +
            '<p id="late-p" data-mn-target data-mn-notes="n1 n3" tabindex="0">Later passage.</p>' +
            '</div>',
        },
      ],
      notes: [
        { id: 'n1', kind: 'prompt', label: 'Late 1', html: '<p>Late 1</p>' },
        { id: 'n2', kind: 'prompt', label: 'Early', html: '<p>Early</p>' },
        { id: 'n3', kind: 'prompt', label: 'Late 2', html: '<p>Late 2</p>' },
      ],
      kinds: [{ id: 'prompt', label: 'Prompts', defaultOn: true }],
    })
    document.body.innerHTML = `<header>${reversed.switchesHtml}</header>${reversed.html}`
    const row = $<HTMLElement>('[data-mn-row="rev-blk"]')
    const sticky = $<HTMLElement>('[data-mn-sticky]')
    sticky.style.rowGap = '12px'
    row.getBoundingClientRect = () => new DOMRect(0, 0, 900, 700)
    $<HTMLElement>('#early-p').getBoundingClientRect = () => new DOMRect(0, 100, 600, 30)
    $<HTMLElement>('#late-p').getBoundingClientRect = () => new DOMRect(0, 350, 600, 30)
    $<HTMLElement>('[data-mn-note="n1"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="n2"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="n3"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 60)

    attachMarginNotes(document)

    // Visual and DOM order inside sticky must be [n2, n1, n3]: n2 (100) before n1 (350),
    // and n1 before n3 on the tie at 350 (original DOM order preserved).
    const orderDesktop = [...sticky.querySelectorAll('[data-mn-note]')].map((n) =>
      n.getAttribute('data-mn-note'),
    )
    expect(orderDesktop).toEqual(['n2', 'n1', 'n3'])
    // n2 aligns at 100 (bottom=180); naturalTop for n1 is 192 -> extra=350-192=158px (bottom=430).
    // n3 desires 350 but collides with n1 (minTop=442, naturalTop=442) -> extra=0px.
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('100px')
    expect($<HTMLElement>('[data-mn-note="n2"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '0px',
    )
    expect($<HTMLElement>('[data-mn-note="n1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '158px',
    )
    expect($<HTMLElement>('[data-mn-note="n3"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '0px',
    )

    // Resizing to mobile resets offsets and restores original SSR order [n1, n2, n3] in gutter.
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('')
    expect($<HTMLElement>('[data-mn-note="n1"]').style.getPropertyValue('--mn-note-offset')).toBe(
      '',
    )
    // Switch back to desktop and verify target order is re-applied cleanly.
    setViewportWidth(1280)
    window.dispatchEvent(new Event('resize'))
    const orderRestored = [...sticky.querySelectorAll('[data-mn-note]')].map((n) =>
      n.getAttribute('data-mn-note'),
    )
    expect(orderRestored).toEqual(['n2', 'n1', 'n3'])
  })

  it('disposes all listeners (including external switches), observers, rAF and fonts.ready cleanly and supports reattach without duplicate handlers', async () => {
    const roInstances: Array<{ disconnected: boolean }> = []
    const ioInstances: Array<{ disconnected: boolean }> = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        entry = { disconnected: false }
        constructor() {
          roInstances.push(this.entry)
        }
        observe(): void {}
        disconnect(): void {
          this.entry.disconnected = true
        }
      },
    )
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        entry = { disconnected: false }
        constructor() {
          ioInstances.push(this.entry)
        }
        observe(): void {}
        disconnect(): void {
          this.entry.disconnected = true
        }
      },
    )

    let resolveFonts: (() => void) | undefined
    const fontsReady = new Promise<void>((resolve) => {
      resolveFonts = resolve
    })
    Object.defineProperty(document, 'fonts', {
      configurable: true,
      value: { ready: fontsReady },
    })

    const mqListeners = new Set<EventListenerOrEventListenerObject>()
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: (_type: string, fn: EventListenerOrEventListenerObject) => {
        mqListeners.add(fn)
      },
      removeEventListener: (_type: string, fn: EventListenerOrEventListenerObject) => {
        mqListeners.delete(fn)
      },
    }))

    let nextFrameId = 10
    const cancelledFrames: number[] = []
    const queuedFrames = new Map<number, FrameRequestCallback>()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = ++nextFrameId
      queuedFrames.set(id, cb)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      cancelledFrames.push(id)
      queuedFrames.delete(id)
    })

    const cleanLayout = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'c0', section: 's', html: '<p id="cp0">Top.</p>', noteIds: ['cs0'] },
        { id: 'c1', section: 's', html: '<p id="cp1">Bottom.</p>', noteIds: ['cs0', 'cp-note'] },
      ],
      notes: [
        { id: 'cs0', kind: 'summary', label: 'TL;DR', html: '<p>Sum</p>' },
        { id: 'cp-note', kind: 'prompt', label: 'Prompt', html: '<p>Pr</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
      ],
    })
    document.body.innerHTML = `<header>${cleanLayout.switchesHtml}</header><main>${cleanLayout.html}</main>`
    const root = $<HTMLElement>('[data-mn-root]')
    const row = $<HTMLElement>('[data-mn-row="c0"]')
    const sideSwitch = $<HTMLElement>('[data-mn-switches="side"] [data-mn-kind="prompt"]')
    const promptNote = $<HTMLElement>('[data-mn-note="cp-note"]')
    row.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600)
    $<HTMLElement>('#cp0').getBoundingClientRect = () => new DOMRect(0, 0, 600, 30)
    $<HTMLElement>('#cp1').getBoundingClientRect = () => new DOMRect(0, 260, 600, 30)
    $<HTMLElement>('[data-mn-note="cs0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    promptNote.getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)

    const removeSwitchListener = vi.spyOn(sideSwitch, 'removeEventListener')
    const dispose = attachMarginNotes(document)
    expect(root.hasAttribute('data-mn-attached')).toBe(true)
    expect(mqListeners.size).toBe(1)

    // Schedule a pending animation frame before disposing.
    queuedFrames.clear()
    cancelledFrames.length = 0
    window.dispatchEvent(new Event('scroll'))
    expect(queuedFrames.size).toBeGreaterThanOrEqual(1)
    const scheduledIds = [...queuedFrames.keys()]

    // Dispose cleans up everything, including external switch listeners and attachment state.
    dispose()
    expect(root.hasAttribute('data-mn-attached')).toBe(false)
    expect(root.dataset.mnAttached).toBeUndefined()
    expect(removeSwitchListener).toHaveBeenCalledWith('click', expect.any(Function))
    expect(roInstances.every((r) => r.disconnected)).toBe(true)
    expect(ioInstances.every((i) => i.disconnected)).toBe(true)
    expect(mqListeners.size).toBe(0)
    expect(cancelledFrames).toEqual(expect.arrayContaining(scheduledIds))

    // Resolving fonts.ready after disposal must NOT re-apply offsets.
    resolveFonts?.()
    await fontsReady
    expect($<HTMLElement>('[data-mn-sticky]').style.getPropertyValue('--mn-offset')).toBe('')

    // Clicking the external switch after disposal does nothing.
    expect(sideSwitch.getAttribute('aria-checked')).toBe('false')
    sideSwitch.click()
    expect(sideSwitch.getAttribute('aria-checked')).toBe('false')
    expect(promptNote.hidden).toBe(true)

    // Reattaching re-binds cleanly with no duplicate switch handlers.
    const dispose2 = attachMarginNotes(document)
    expect(root.hasAttribute('data-mn-attached')).toBe(true)
    sideSwitch.click()
    expect(sideSwitch.getAttribute('aria-checked')).toBe('true')
    expect(promptNote.hidden).toBe(false)

    // Detaching root from DOM and clicking external switch auto-disposes the detached binding
    // without mutating the switch, and re-inserting + reattaching works cleanly.
    const main = $<HTMLElement>('main')
    root.remove()
    sideSwitch.click()
    expect(root.hasAttribute('data-mn-attached')).toBe(false)
    expect(sideSwitch.getAttribute('aria-checked')).toBe('true')

    main.appendChild(root)
    const dispose3 = attachMarginNotes(document)
    expect(root.hasAttribute('data-mn-attached')).toBe(true)
    sideSwitch.click()
    expect(sideSwitch.getAttribute('aria-checked')).toBe('false')
    expect(promptNote.hidden).toBe(true)

    dispose2()
    dispose3()
    removeSwitchListener.mockRestore()
    delete (document as Omit<Document, 'fonts'> & { fonts?: unknown }).fonts
    vi.unstubAllGlobals()
  })

  it('restores or removes document-level --mn-bar-space on dispose when no other attached layouts remain', () => {
    // Case 1: no prior --mn-bar-space -> removed on dispose.
    document.documentElement.style.removeProperty('--mn-bar-space')
    delete (document as Document & { __mnBarSpace?: unknown }).__mnBarSpace
    const one = renderMarginNotes({
      id: 'mn-one',
      blocks: [{ id: 'o0', html: '<p>One.</p>', noteIds: ['on0'] }],
      notes: [{ id: 'on0', kind: 'summary', label: 'TL;DR', html: '<p>Sum.</p>' }],
      kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
    })
    document.body.innerHTML = one.html
    const disposeOne = attachMarginNotes(document)
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toMatch(/px$/)
    disposeOne()
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('')

    // Case 2: pre-existing --mn-bar-space -> preserved while a second layout stays attached,
    // and restored to the original value once the last layout disposes.
    document.documentElement.style.setProperty('--mn-bar-space', '12rem', 'important')
    const two = renderMarginNotes({
      id: 'mn-two',
      blocks: [{ id: 't0', html: '<p>Two.</p>', noteIds: ['tn0'] }],
      notes: [{ id: 'tn0', kind: 'summary', label: 'TL;DR', html: '<p>Sum 2.</p>' }],
      kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
    })
    document.body.innerHTML = `${one.html}${two.html}`
    const disposeFirst = attachMarginNotes(document)
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toMatch(/px$/)
    disposeFirst()
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('12rem')
    expect(document.documentElement.style.getPropertyPriority('--mn-bar-space')).toBe('important')

    // Mount two layouts independently so each gets its own disposer.
    document.body.innerHTML = one.html
    const d1 = attachMarginNotes(document)
    document.body.insertAdjacentHTML('beforeend', two.html)
    const d2 = attachMarginNotes(document)
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toMatch(/px$/)
    d1()
    // Second layout is still attached, so --mn-bar-space remains active.
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toMatch(/px$/)
    d2()
    // All layouts disposed: original caller value + priority are restored.
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('12rem')
    expect(document.documentElement.style.getPropertyPriority('--mn-bar-space')).toBe('important')

    // Case 3: detach BOTH roots from the DOM BEFORE calling dispose() on each.
    // Disposing the second root must NOT remove or clobber the restored original value!
    document.body.innerHTML = one.html
    const detachedDispose1 = attachMarginNotes(document)
    document.body.insertAdjacentHTML('beforeend', two.html)
    const detachedDispose2 = attachMarginNotes(document)
    const root1 = $<HTMLElement>('#mn-one')
    const root2 = $<HTMLElement>('#mn-two')
    root1.remove()
    root2.remove()
    detachedDispose1()
    // Still one active reservation held by root2, so original value waits until count hits 0.
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toMatch(/px$/)
    detachedDispose2()
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('12rem')
    expect(document.documentElement.style.getPropertyPriority('--mn-bar-space')).toBe('important')
    // Repeated dispose calls stay idempotent.
    detachedDispose1()
    detachedDispose2()
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('12rem')
    expect(document.documentElement.style.getPropertyPriority('--mn-bar-space')).toBe('important')

    // Case 4: two differently sized bars on the same document -> disposing the taller bar
    // immediately recomputes --mn-bar-space for the surviving bar, then restores original on final dispose.
    document.documentElement.style.setProperty('--mn-bar-space', '10rem')
    document.body.innerHTML = one.html
    const tallBar = $<HTMLElement>('#mn-one [data-mn-bar]')
    Object.defineProperty(tallBar, 'offsetHeight', { configurable: true, value: 100 })
    const disposeTall = attachMarginNotes(document)
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('116px')

    document.body.insertAdjacentHTML('beforeend', two.html)
    const shortBar = $<HTMLElement>('#mn-two [data-mn-bar]')
    Object.defineProperty(shortBar, 'offsetHeight', { configurable: true, value: 40 })
    const disposeShort = attachMarginNotes(document)
    // Taller bar still determines the reserved height (max of surviving bars).
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('116px')

    // Disposing the taller bar recomputes immediately to the surviving shorter bar (40 + 16 = 56px).
    disposeTall()
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('56px')

    // Disposing the last bar restores the original caller value.
    disposeShort()
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('10rem')
    document.documentElement.style.removeProperty('--mn-bar-space')
  })

  it('skips hidden children preceding visible prose during first-target alignment', () => {
    const rendered = renderMarginNotes({
      align: 'first-target',
      blocks: [
        {
          id: 'h0',
          section: 's',
          html: '<span id="hid-a" hidden>hidden</span><span id="hid-b" style="display: none">none</span><span id="hid-c" aria-hidden="true">aria</span><p id="vis-p">Visible prose.</p>',
          noteIds: ['hn0'],
        },
      ],
      notes: [{ id: 'hn0', kind: 'summary', label: 'TL;DR', html: '<p>Sum.</p>' }],
      kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
    })
    document.body.innerHTML = rendered.html
    $<HTMLElement>('[data-mn-row="h0"]').getBoundingClientRect = () => new DOMRect(0, 0, 900, 400)
    $<HTMLElement>('[data-mn-block]').getBoundingClientRect = () => new DOMRect(0, 0, 600, 140)
    $<HTMLElement>('#hid-a').getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    $<HTMLElement>('#hid-b').getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    $<HTMLElement>('#hid-c').getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    $<HTMLElement>('#vis-p').getBoundingClientRect = () => new DOMRect(0, 105, 600, 24)
    $<HTMLElement>('[data-mn-note="hn0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 60)

    const dispose = attachMarginNotes(document)
    expect($<HTMLElement>('[data-mn-sticky]').style.getPropertyValue('--mn-offset')).toBe('105px')
    dispose()
  })

  it('skips visibility:hidden children, pin-only wrappers, and targets inside hidden ancestors', () => {
    // Case 1: visibility:hidden child and nested pin-only wrapper before visible prose.
    const pinAndVis = renderMarginNotes({
      align: 'first-target',
      blocks: [
        {
          id: 'pv0',
          section: 's',
          html: '<span id="vis-hid" style="visibility: hidden">ghost</span><div id="pin-wrap"><div><div><div><div><div><div><button data-mn-pin type="button">1</button></div></div></div></div></div></div></div><p id="pv-p">Visible prose.</p>',
          noteIds: ['pvn0'],
        },
      ],
      notes: [{ id: 'pvn0', kind: 'summary', label: 'TL;DR', html: '<p>Sum.</p>' }],
      kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
    })
    document.body.innerHTML = pinAndVis.html
    $<HTMLElement>('[data-mn-row="pv0"]').getBoundingClientRect = () => new DOMRect(0, 0, 900, 400)
    $<HTMLElement>('[data-mn-block]').getBoundingClientRect = () => new DOMRect(0, 0, 600, 140)
    $<HTMLElement>('#vis-hid').getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    $<HTMLElement>('#pin-wrap').getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    $<HTMLElement>('#pv-p').getBoundingClientRect = () => new DOMRect(0, 105, 600, 24)
    $<HTMLElement>('[data-mn-note="pvn0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 60)

    const dispose1 = attachMarginNotes(document)
    expect($<HTMLElement>('[data-mn-sticky]').style.getPropertyValue('--mn-offset')).toBe('105px')
    dispose1()

    // Case 2: [data-mn-target] inside hidden/display:none/visibility:hidden ancestors.
    const hiddenAnc = renderMarginNotes({
      align: 'first-target',
      blocks: [
        {
          id: 'ha0',
          section: 's',
          html: '<div hidden><span id="t-hid" data-mn-target data-mn-notes="han0">Hidden</span></div><div style="display: none"><span id="t-none" data-mn-target data-mn-notes="han0">None</span></div><div style="visibility: hidden"><span id="t-vis" data-mn-target data-mn-notes="han0">Invis</span></div><p id="ha-p">Visible prose.</p>',
          noteIds: ['han0'],
        },
      ],
      notes: [{ id: 'han0', kind: 'summary', label: 'TL;DR', html: '<p>Sum.</p>' }],
      kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
    })
    document.body.innerHTML = hiddenAnc.html
    $<HTMLElement>('[data-mn-row="ha0"]').getBoundingClientRect = () => new DOMRect(0, 0, 900, 400)
    $<HTMLElement>('[data-mn-block]').getBoundingClientRect = () => new DOMRect(0, 0, 600, 140)
    $<HTMLElement>('#t-hid').getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    $<HTMLElement>('#t-none').getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    $<HTMLElement>('#t-vis').getBoundingClientRect = () => new DOMRect(0, 0, 0, 0)
    $<HTMLElement>('#ha-p').getBoundingClientRect = () => new DOMRect(0, 105, 600, 24)
    $<HTMLElement>('[data-mn-note="han0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 60)

    const dispose2 = attachMarginNotes(document)
    expect($<HTMLElement>('[data-mn-sticky]').style.getPropertyValue('--mn-offset')).toBe('105px')
    dispose2()
  })

  it('spaces distinct colliding targets in default space-targets mode, skips shared targets, clears on toggle/mobile/dispose, and respects collision: "stack"', () => {
    const denseOpts = {
      align: 'first-target' as const,
      blocks: [
        {
          id: 'd0',
          section: 's',
          html: '<h2 id="dh0" style="margin:0">Heading</h2>',
          noteIds: ['s0', 'p0'],
        },
        {
          id: 'd1',
          section: 's',
          html: '<p id="dp1" style="margin:0">Close next.</p>',
          noteIds: ['s0', 'p1'],
        },
      ],
      notes: [
        { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Summary</p>' },
        { id: 'p0', kind: 'prompt', label: 'Prompt 0', html: '<p>Shared target prompt</p>' },
        { id: 'p1', kind: 'prompt', label: 'Prompt 1', html: '<p>Next block prompt</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: true },
      ],
    }

    const spaced = renderMarginNotes(denseOpts)
    document.body.innerHTML = `<header>${spaced.switchesHtml}</header>${spaced.html}`
    const row = $<HTMLElement>('[data-mn-row="d0"]')
    const sticky = $<HTMLElement>('[data-mn-sticky]')
    sticky.style.rowGap = '12px'
    row.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600)
    $<HTMLElement>('#dh0').getBoundingClientRect = () => new DOMRect(0, 0, 600, 32)
    $<HTMLElement>('#dp1').getBoundingClientRect = () => new DOMRect(0, 48, 600, 32)
    $<HTMLElement>('[data-mn-note="s0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="p0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 70)
    $<HTMLElement>('[data-mn-note="p1"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 60)

    const dispose = attachMarginNotes(document)
    // p0 shares #dh0 with s0 -> d0 must NOT receive target spacing.
    expect($<HTMLElement>('[data-mn-block="d0"]').hasAttribute('data-mn-target-spaced')).toBe(false)
    // p1 targets distinct d1 (desired=48 < minTop=80+12+70+12=174) -> d1 gets target spacing.
    expect($<HTMLElement>('[data-mn-block="d1"]').hasAttribute('data-mn-target-spaced')).toBe(true)
    expect(
      $<HTMLElement>('[data-mn-block="d1"]').style.getPropertyValue('--mn-target-offset'),
    ).toBe('126px')

    // Turning Prompts OFF clears target spacing immediately.
    $('[data-mn-switches="side"] [data-mn-kind="prompt"]').click()
    expect($<HTMLElement>('[data-mn-block="d1"]').hasAttribute('data-mn-target-spaced')).toBe(false)
    expect(
      $<HTMLElement>('[data-mn-block="d1"]').style.getPropertyValue('--mn-target-offset'),
    ).toBe('')

    // Turning Prompts ON restores target spacing; resizing to mobile clears it; desktop restores it.
    $('[data-mn-switches="side"] [data-mn-kind="prompt"]').click()
    expect($<HTMLElement>('[data-mn-block="d1"]').hasAttribute('data-mn-target-spaced')).toBe(true)
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    expect($<HTMLElement>('[data-mn-block="d1"]').hasAttribute('data-mn-target-spaced')).toBe(false)
    setViewportWidth(1280)
    window.dispatchEvent(new Event('resize'))
    expect($<HTMLElement>('[data-mn-block="d1"]').hasAttribute('data-mn-target-spaced')).toBe(true)

    // Dispose clears all target spacing cleanly.
    dispose()
    expect($<HTMLElement>('[data-mn-block="d1"]').hasAttribute('data-mn-target-spaced')).toBe(false)
    expect(
      $<HTMLElement>('[data-mn-block="d1"]').style.getPropertyValue('--mn-target-offset'),
    ).toBe('')

    // Explicit collision: 'stack' never adds target spacing to prose blocks.
    const stacked = renderMarginNotes({ ...denseOpts, collision: 'stack' })
    document.body.innerHTML = `<header>${stacked.switchesHtml}</header>${stacked.html}`
    const sRow = $<HTMLElement>('[data-mn-row="d0"]')
    const sSticky = $<HTMLElement>('[data-mn-sticky]')
    sSticky.style.rowGap = '12px'
    sRow.getBoundingClientRect = () => new DOMRect(0, 0, 900, 600)
    $<HTMLElement>('#dh0').getBoundingClientRect = () => new DOMRect(0, 0, 600, 32)
    $<HTMLElement>('#dp1').getBoundingClientRect = () => new DOMRect(0, 48, 600, 32)
    $<HTMLElement>('[data-mn-note="s0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 80)
    $<HTMLElement>('[data-mn-note="p0"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 70)
    $<HTMLElement>('[data-mn-note="p1"]').getBoundingClientRect = () => new DOMRect(0, 0, 260, 60)

    const disposeStack = attachMarginNotes(document)
    expect(document.querySelectorAll('[data-mn-target-spaced]')).toHaveLength(0)
    disposeStack()
  })

  it('updates --mn-bar-space on mobile bar resize and transitionend, and restores prior value on dispose', () => {
    setViewportWidth(390)
    document.documentElement.style.setProperty('--mn-bar-space', '4rem')
    const roInstances: Array<{ cb: () => void; observed: Element[] }> = []
    vi.stubGlobal(
      'ResizeObserver',
      class {
        entry: (typeof roInstances)[number]
        constructor(cb: () => void) {
          this.entry = { cb, observed: [] }
          roInstances.push(this.entry)
        }
        observe(el: Element): void {
          this.entry.observed.push(el)
        }
        disconnect(): void {}
      },
    )

    const mobile = renderMarginNotes({
      blocks: [{ id: 'mb0', html: '<p>Mobile prose.</p>', noteIds: ['ms0'] }],
      notes: [{ id: 'ms0', kind: 'summary', label: 'TL;DR', html: '<p>Summary.</p>' }],
      kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
    })
    document.body.innerHTML = mobile.html
    const bar = $<HTMLElement>('[data-mn-bar]')
    let currentHeight = 53
    Object.defineProperty(bar, 'offsetHeight', {
      configurable: true,
      get: () => currentHeight,
    })

    const dispose = attachMarginNotes(document)
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('69px')

    // Panel expands on mobile -> ResizeObserver and transitionend update --mn-bar-space.
    currentHeight = 201
    const barRo = roInstances.find((r) => r.observed.includes(bar))
    expect(barRo).toBeDefined()
    barRo!.cb()
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('217px')

    currentHeight = 120
    bar.dispatchEvent(new Event('transitionend'))
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('136px')

    dispose()
    expect(document.documentElement.style.getPropertyValue('--mn-bar-space')).toBe('4rem')
    document.documentElement.style.removeProperty('--mn-bar-space')
  })

  it('clears --mn-offset on both gutter and sticky when resizing to mobile in default row mode, and restores on desktop', () => {
    const rowMode = renderMarginNotes({
      align: 'row',
      blocks: [
        { id: 'r0', section: 'sec-0', html: '<h2 id="rh0">Heading</h2>', noteIds: ['rs0'] },
        { id: 'r1', section: 'sec-0', html: '<p>Body text.</p>', noteIds: ['rs0'] },
      ],
      notes: [{ id: 'rs0', kind: 'summary', label: 'TL;DR', html: '<p>Row summary.</p>' }],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
      ],
    })
    document.body.innerHTML = `<header>${rowMode.switchesHtml}</header>${rowMode.html}`
    const row = $<HTMLElement>('[data-mn-row="r0"]')
    const gutter = $<HTMLElement>('[data-mn-gutter]')
    const sticky = $<HTMLElement>('[data-mn-sticky]')
    const heading = $<HTMLElement>('#rh0')
    row.getBoundingClientRect = () => new DOMRect(0, 100, 900, 300)
    heading.getBoundingClientRect = () => new DOMRect(0, 144, 600, 32)

    setViewportWidth(1280)
    const dispose = attachMarginNotes(document)
    expect(gutter.style.getPropertyValue('--mn-offset')).toBe('44px')
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('44px')

    // Resize to mobile: default row mode must clear --mn-offset on BOTH gutter and sticky.
    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    expect(gutter.style.getPropertyValue('--mn-offset')).toBe('')
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('')

    // Resize back to desktop: row mode restores --mn-offset on both gutter and sticky.
    setViewportWidth(1280)
    window.dispatchEvent(new Event('resize'))
    expect(gutter.style.getPropertyValue('--mn-offset')).toBe('44px')
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('44px')

    dispose()
    expect(gutter.style.getPropertyValue('--mn-offset')).toBe('')
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('')
  })

  it('keeps setRowOffset and clearRowOffset self-contained inside marginNotesScript', () => {
    expect(marginNotesScript).toContain('setRowOffset')
    expect(marginNotesScript).toContain('clearRowOffset')
    const rowMode = renderMarginNotes({
      align: 'row',
      blocks: [{ id: 'sc0', html: '<h2 id="sch0">Heading</h2>', noteIds: ['scs0'] }],
      notes: [{ id: 'scs0', kind: 'summary', label: 'TL;DR', html: '<p>Summary.</p>' }],
      kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
    })
    document.body.innerHTML = `<header>${rowMode.switchesHtml}</header>${rowMode.html}`
    const row = $<HTMLElement>('[data-mn-row="sc0"]')
    const gutter = $<HTMLElement>('[data-mn-gutter]')
    const sticky = $<HTMLElement>('[data-mn-sticky]')
    row.getBoundingClientRect = () => new DOMRect(0, 50, 900, 200)
    $<HTMLElement>('#sch0').getBoundingClientRect = () => new DOMRect(0, 92, 600, 30)

    setViewportWidth(1280)
    // Execute the serialized script string directly in an isolated Function scope.
    new Function('document', marginNotesScript)(document)
    expect(gutter.style.getPropertyValue('--mn-offset')).toBe('42px')
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('42px')

    setViewportWidth(390)
    window.dispatchEvent(new Event('resize'))
    expect(gutter.style.getPropertyValue('--mn-offset')).toBe('')
    expect(sticky.style.getPropertyValue('--mn-offset')).toBe('')
  })
})

describe('reading-position geometry helpers', () => {
  beforeEach(() => {
    vi.unstubAllGlobals()
    document.body.innerHTML = `<header>${layout.switchesHtml}</header>${layout.html}`
    vi.stubGlobal('innerHeight', 844)
    setViewportWidth(390)
  })

  it('measures --mn-sticky-top in px and rem and clamps to 45% of viewport height', () => {
    const root = $<HTMLElement>('[data-mn-root]')
    root.style.setProperty('--mn-sticky-top', '24px')
    expect(getMarginNotesReadingLineTop(root)).toBe(24)

    root.style.setProperty('--mn-sticky-top', '1.5rem')
    expect(getMarginNotesReadingLineTop(root)).toBe(24)

    root.style.setProperty('--mn-sticky-top', '600px')
    expect(getMarginNotesReadingLineTop(root)).toBeCloseTo(844 * 0.45, 5)
  })

  it('scrolls a section reliably past a heading-free lead under both non-sticky and sticky offsets', () => {
    const root = $<HTMLElement>('[data-mn-root]')
    const rows = [...document.querySelectorAll<HTMLElement>('[data-mn-row]')]
    const leadProse = rows[0]!.querySelector<HTMLElement>('[data-mn-prose]')!
    const sec1Heading = rows[1]!.querySelector<HTMLElement>('h2')!
    const scrollTo = vi.fn()
    vi.stubGlobal('scrollTo', scrollTo)
    vi.stubGlobal('scrollY', 0)

    // Non-sticky header (--mn-sticky-top: 24px): lead ends at 400, heading starts at 440.
    root.style.setProperty('--mn-sticky-top', '24px')
    leadProse.getBoundingClientRect = () => new DOMRect(0, 100, 360, 300) // bottom = 400
    sec1Heading.getBoundingClientRect = () => new DOMRect(0, 440, 360, 32) // top = 440

    const nonStickyY = scrollMarginNotesSectionIntoView(sec1Heading)
    // At nonStickyY, lead bottom (400 - Y) must be strictly < 24, and heading top (440 - Y) >= 24.
    expect(400 - nonStickyY).toBeLessThan(24)
    expect(440 - nonStickyY).toBeGreaterThanOrEqual(24)
    expect(scrollTo).toHaveBeenLastCalledWith({ top: nonStickyY, behavior: 'instant' })

    // Sticky header (--mn-sticky-top: 85px): lead bottom clears < 85 while heading sits >= 85.
    root.style.setProperty('--mn-sticky-top', '85px')
    const stickyY = scrollMarginNotesSectionIntoView(sec1Heading)
    expect(400 - stickyY).toBeLessThan(85)
    expect(440 - stickyY).toBeGreaterThanOrEqual(85)

    // Zero-gap touching boxes (lead bottom === heading top === 400): lead still clears < 24 and heading intersects.
    root.style.setProperty('--mn-sticky-top', '24px')
    sec1Heading.getBoundingClientRect = () => new DOMRect(0, 400, 360, 32)
    const touchingY = scrollMarginNotesSectionIntoView(sec1Heading)
    expect(400 - touchingY).toBeLessThan(24)
    expect(400 + 32 - touchingY).toBeGreaterThan(24)
  })

  it('handles zero, invalid, negative, and unitless --mn-sticky-top values cleanly and treats hasNotes: false as a no-op', () => {
    const root = $<HTMLElement>('[data-mn-root]')
    root.style.setProperty('--mn-sticky-top', '0')
    expect(getMarginNotesReadingLineTop(root)).toBe(0)

    root.style.setProperty('--mn-sticky-top', '-10px')
    expect(getMarginNotesReadingLineTop(root)).toBe(0)

    root.style.fontSize = '20px'
    root.style.setProperty('--mn-sticky-top', '2em')
    expect(getMarginNotesReadingLineTop(root)).toBe(40)

    const disconnected = document.createElement('div')
    disconnected.style.setProperty('--mn-sticky-top', '10vh')
    // When disconnected, falls back to direct vh parsing against window.innerHeight (844) without throwing.
    expect(getMarginNotesReadingLineTop(disconnected)).toBeCloseTo(84.4, 3)

    // Empty notes layout (hasNotes: false) is cleanly ignored by attachMarginNotes.
    const plain = renderMarginNotes({
      blocks: [
        { id: 'h0', html: '<h2>Plain</h2>' },
        { id: 'p0', html: '<p>No notes here.</p>' },
      ],
      notes: [],
      kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true }],
    })
    expect(plain.hasNotes).toBe(false)
    document.body.innerHTML = plain.html
    const dispose = attachMarginNotes(document)
    expect($('[data-mn-root]').hasAttribute('data-mn-attached')).toBe(false)
    expect(() => dispose()).not.toThrow()
  })

  it('synchronizes switch states across desktop and phone bars for repeated paragraphs, lists, and headings', () => {
    setViewportWidth(1280)
    const rich = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'rp-1', section: 's0', html: '<p>Repeated paragraph.</p>', noteIds: ['s0'] },
        {
          id: 'rp-2',
          section: 's0',
          html: '<p>Repeated paragraph.</p>',
          noteIds: ['s0', 'n-rp2'],
          marked: true,
        },
        { id: 'h-list', section: 's1', html: '<h2>Checklist</h2>', noteIds: ['s1'] },
        {
          id: 'ul-1',
          section: 's1',
          targetsInHtml: true,
          noteIds: ['s1', 'n-li2'],
          html: '<ul><li>First item</li><li data-mn-target data-mn-notes="n-li2" tabindex="0" data-mn-marked>First item</li></ul>',
        },
      ],
      notes: [
        { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Lead summary.</p>' },
        { id: 'n-rp2', kind: 'note', label: 'Note', html: '<p>Repeated p2 note.</p>' },
        { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>List summary.</p>' },
        { id: 'n-li2', kind: 'note', label: 'Note', html: '<p>List item 2 note.</p>' },
      ],
      kinds: [
        {
          id: 'summary',
          label: 'Summaries',
          barLabel: 'Summary',
          defaultOn: true,
          panel: 'follow',
        },
        { id: 'note', label: 'Notes', barLabel: 'Note', defaultOn: false, panel: 'tap' },
      ],
    })
    document.body.innerHTML = `<header>${rich.switchesHtml}</header>${rich.html}`
    const dispose = attachMarginNotes(document)
    try {
      const sideSummary = $<HTMLButtonElement>('[data-mol-id="margin-notes-switch-side-summary"]')
      const barSummary = $<HTMLButtonElement>('[data-mol-id="margin-notes-switch-bar-summary"]')
      const sideNote = $<HTMLButtonElement>('[data-mol-id="margin-notes-switch-side-note"]')
      const barNote = $<HTMLButtonElement>('[data-mol-id="margin-notes-switch-bar-note"]')

      expect(sideSummary.getAttribute('aria-checked')).toBe('true')
      expect(barSummary.getAttribute('aria-checked')).toBe('true')
      expect(sideNote.getAttribute('aria-checked')).toBe('false')
      expect(barNote.getAttribute('aria-checked')).toBe('false')
      expect($('[data-mn-note="n-li2"]').hidden).toBe(true)

      // Turn Notes ON via side switch: both switches sync and list/repeated-paragraph notes reveal.
      sideNote.click()
      expect(sideNote.getAttribute('aria-checked')).toBe('true')
      expect(barNote.getAttribute('aria-checked')).toBe('true')
      expect($('[data-mn-note="n-rp2"]').hidden).toBe(false)
      expect($('[data-mn-note="n-li2"]').hidden).toBe(false)

      // Turn Summaries OFF via bar switch: both switches sync and summaries hide while notes stay visible.
      barSummary.click()
      expect(sideSummary.getAttribute('aria-checked')).toBe('false')
      expect(barSummary.getAttribute('aria-checked')).toBe('false')
      expect($('[data-mn-note="s0"]').hidden).toBe(true)
      expect($('[data-mn-note="s1"]').hidden).toBe(true)
      expect($('[data-mn-note="n-li2"]').hidden).toBe(false)
    } finally {
      dispose()
    }
  })

  it('retains a headed section past its heading while prose covers the reading line and scrolls the active tap note into view inside the 30vh phone panel', async () => {
    const docLayout = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'sec1-h', section: 'sec-1', html: '<h2>Section One</h2>', noteIds: ['s1'] },
        {
          id: 'sec1-p1',
          section: 'sec-1',
          html: '<p>First attributed paragraph.</p>',
          noteIds: ['s1', 'p1'],
          marked: true,
        },
        {
          id: 'sec1-p2',
          section: 'sec-1',
          html: '<p>Second attributed paragraph.</p>',
          noteIds: ['s1', 'p2'],
          marked: true,
        },
        { id: 'sec2-h', section: 'sec-2', html: '<h2>Section Two</h2>', noteIds: ['s2'] },
        {
          id: 'sec2-p1',
          section: 'sec-2',
          html: '<p>Second section paragraph.</p>',
          noteIds: ['s2', 'p3'],
          marked: true,
        },
      ],
      notes: [
        { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Tall summary.</p>' },
        { id: 'p1', kind: 'prompt', label: 'Prompt 1', html: '<p>Prompt one.</p>' },
        { id: 'p2', kind: 'prompt', label: 'Prompt 2', html: '<p>Prompt two.</p>' },
        { id: 's2', kind: 'summary', label: 'TL;DR', html: '<p>Section two summary.</p>' },
        { id: 'p3', kind: 'prompt', label: 'Prompt 3', html: '<p>Prompt three.</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
        { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
      ],
    })

    const ioCallbacks: Array<
      (
        entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>,
      ) => void
    > = []
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(
          cb: (
            entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>,
          ) => void,
        ) {
          ioCallbacks.push(cb)
        }
        observe(): void {}
        disconnect(): void {}
      },
    )

    document.body.innerHTML = `<header>${docLayout.switchesHtml}</header>${docLayout.html}`
    vi.stubGlobal('innerHeight', 844)
    setViewportWidth(390)

    const root = $<HTMLElement>('[data-mn-root]')
    root.style.setProperty('--mn-sticky-top', '16px')
    const panel = $<HTMLElement>('[data-mn-panel]')
    const bar = $<HTMLElement>('[data-mn-bar]')
    Object.defineProperty(panel, 'clientHeight', { configurable: true, value: 250 })
    panel.getBoundingClientRect = () => new DOMRect(0, 550, 390, 250)
    bar.getBoundingClientRect = () => new DOMRect(0, 540, 390, 304)

    const s1Note = $<HTMLElement>('[data-mn-note="s1"]')
    const p1Note = $<HTMLElement>('[data-mn-note="p1"]')
    const p2Note = $<HTMLElement>('[data-mn-note="p2"]')
    // Simulate a tall stacked panel (s1: 0..140, p1: 148..288, p2: 296..436 inside 250px viewport).
    s1Note.getBoundingClientRect = () => new DOMRect(0, 550 - panel.scrollTop, 360, 140)
    p1Note.getBoundingClientRect = () => new DOMRect(0, 698 - panel.scrollTop, 360, 140)
    p2Note.getBoundingClientRect = () => new DOMRect(0, 846 - panel.scrollTop, 360, 140)

    const sec1Row = $<HTMLElement>('[data-mn-row="sec1-h"]')
    const sec1Prose = sec1Row.querySelector<HTMLElement>('[data-mn-prose]')!
    const sec1Heading = sec1Row.querySelector<HTMLElement>('h2')!
    const sec1P1 = $<HTMLElement>('[data-mn-block="sec1-p1"]')
    const sec1P2 = $<HTMLElement>('[data-mn-block="sec1-p2"]')
    const sec2Row = $<HTMLElement>('[data-mn-row="sec2-h"]')
    const sec2Prose = sec2Row.querySelector<HTMLElement>('[data-mn-prose]')!
    const sec2Heading = sec2Row.querySelector<HTMLElement>('h2')!

    // Scroll position: sec1 heading passed above topPad (16px), sec1 prose still covers topPad,
    // sec1-p2 sits in upper viewport, AND sec2 heading already entered lower viewport!
    sec1Heading.getBoundingClientRect = () => new DOMRect(0, -360, 360, 36)
    sec1Prose.getBoundingClientRect = () => new DOMRect(0, -360, 360, 760)
    sec1P1.getBoundingClientRect = () => new DOMRect(0, -180, 360, 120)
    sec1P2.getBoundingClientRect = () => new DOMRect(0, 80, 360, 140)
    sec2Heading.getBoundingClientRect = () => new DOMRect(0, 440, 360, 36)
    sec2Prose.getBoundingClientRect = () => new DOMRect(0, 440, 360, 500)

    const dispose = attachMarginNotes(document)
    try {
      // Simulate IO reporting sec1 heading off-screen and sec2 heading intersecting below.
      ioCallbacks[0]!.call(undefined, [
        { target: sec1Heading, isIntersecting: false, intersectionRatio: 0 },
        { target: sec2Heading, isIntersecting: true, intersectionRatio: 1 },
      ])
      await flushFrames()

      // Section 1 MUST stay active while its prose still covers topPad (not jumping to sec2).
      expect(panelVisible()).toEqual(['s1'])

      // Turning Prompts switch ON shows [s1, p1, p2] AND scrolls panel directly to p2 (the visible block)!
      $('[data-mn-switches="bar"] [data-mn-kind="prompt"]').click()
      expect(panelVisible()).toEqual(['s1', 'p1', 'p2'])
      expect(panel.scrollTop).toBeGreaterThanOrEqual(280)

      // Scrolling back up to sec1-p1 inside the SAME section updates panel scroll to p1.
      sec1P1.getBoundingClientRect = () => new DOMRect(0, 60, 360, 140)
      sec1P2.getBoundingClientRect = () => new DOMRect(0, 560, 360, 140)
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panel.scrollTop).toBeLessThan(200)
      expect(panel.scrollTop).toBeGreaterThanOrEqual(130)
    } finally {
      dispose()
      vi.unstubAllGlobals()
    }
  })

  it('compensates downstream --mn-note-offset during desktop sticky scroll, handles whitespace data-mn-notes, and spaces later inner targets inside composite containers', () => {
    const docLayout = renderMarginNotes({
      align: 'first-target',
      blocks: [
        {
          id: 'quote-lead',
          section: 'sec-quote',
          targetsInHtml: true,
          noteIds: ['sum-q', 'prov-q2'],
          html:
            '<blockquote><p id="q-first">Opening quote line.</p>' +
            '<p id="q-second" data-mn-target data-mn-notes="prov-q2\t  prov-q2" tabindex="0">Second quoted line.</p></blockquote>',
        },
        { id: 'tall-h', section: 'sec-tall', html: '<h2>Tall Section</h2>', noteIds: ['sum-t'] },
        {
          id: 'tall-p1',
          section: 'sec-tall',
          html: '<p>Mid-section paragraph.</p>',
          noteIds: ['sum-t', 'prov-t1'],
          marked: true,
        },
        {
          id: 'tall-p2',
          section: 'sec-tall',
          html: '<p>Lower paragraph.</p>',
          noteIds: ['sum-t', 'prov-t2'],
          marked: true,
        },
      ],
      notes: [
        { id: 'sum-q', kind: 'summary', label: 'TL;DR', html: '<p>Quote summary.</p>' },
        { id: 'prov-q2', kind: 'prompt', label: 'Prompt', html: '<p>Second quote prompt.</p>' },
        { id: 'sum-t', kind: 'summary', label: 'TL;DR', html: '<p>Tall summary.</p>' },
        { id: 'prov-t1', kind: 'prompt', label: 'Prompt 1', html: '<p>Mid prompt.</p>' },
        { id: 'prov-t2', kind: 'prompt', label: 'Prompt 2', html: '<p>Lower prompt.</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true },
        { id: 'prompt', label: 'Prompts', defaultOn: true, panel: 'tap' },
      ],
    })

    document.body.innerHTML = `<header>${docLayout.switchesHtml}</header>${docLayout.html}`
    vi.stubGlobal('innerHeight', 900)
    setViewportWidth(1280)

    const root = $<HTMLElement>('[data-mn-root]')
    root.style.setProperty('--mn-sticky-top', '16px')

    // Quote section geometry: blockquote at top 0, q-second at top 32 (< minTop = 80 + 12 = 92).
    const quoteRow = $<HTMLElement>('[data-mn-row="quote-lead"]')
    const quoteGutter = quoteRow.querySelector<HTMLElement>('[data-mn-gutter]')!
    const quoteSticky = quoteRow.querySelector<HTMLElement>('[data-mn-sticky]')!
    const blockquote = quoteRow.querySelector<HTMLElement>('blockquote')!
    const qSecond = $<HTMLElement>('#q-second')
    quoteRow.getBoundingClientRect = () => new DOMRect(0, 100, 900, 200)
    quoteGutter.getBoundingClientRect = () => new DOMRect(600, 100, 280, 200)
    quoteSticky.getBoundingClientRect = () => new DOMRect(600, 100, 280, 180)
    blockquote.getBoundingClientRect = () => new DOMRect(0, 100, 560, 120)
    qSecond.getBoundingClientRect = () => new DOMRect(0, 132, 560, 32)
    $<HTMLElement>('[data-mn-note="sum-q"]').getBoundingClientRect = () =>
      new DOMRect(600, 100, 280, 80)
    $<HTMLElement>('[data-mn-note="prov-q2"]').getBoundingClientRect = () =>
      new DOMRect(600, 192, 280, 70)

    // Tall section geometry: scrollY variable moves row, gutter, and targets together.
    let scrollOffset = 0
    const tallRow = $<HTMLElement>('[data-mn-row="tall-h"]')
    const tallGutter = tallRow.querySelector<HTMLElement>('[data-mn-gutter]')!
    const tallSticky = tallRow.querySelector<HTMLElement>('[data-mn-sticky]')!
    tallSticky.style.top = '16px'
    tallSticky.style.rowGap = '12px'
    const tallH2 = tallRow.querySelector<HTMLElement>('h2')!
    const tallP1 = $<HTMLElement>('[data-mn-block="tall-p1"] p')
    const tallP2 = $<HTMLElement>('[data-mn-block="tall-p2"] p')
    const sumT = $<HTMLElement>('[data-mn-note="sum-t"]')
    const provT1 = $<HTMLElement>('[data-mn-note="prov-t1"]')
    const provT2 = $<HTMLElement>('[data-mn-note="prov-t2"]')

    tallRow.getBoundingClientRect = () => new DOMRect(0, 400 - scrollOffset, 900, 1000)
    tallGutter.getBoundingClientRect = () => new DOMRect(600, 400 - scrollOffset, 280, 1000)
    tallSticky.getBoundingClientRect = () =>
      new DOMRect(600, Math.max(16, 400 - scrollOffset), 280, 880)
    tallH2.getBoundingClientRect = () => new DOMRect(0, 400 - scrollOffset, 560, 36)
    tallP1.getBoundingClientRect = () => new DOMRect(0, 800 - scrollOffset, 560, 40)
    tallP2.getBoundingClientRect = () => new DOMRect(0, 1200 - scrollOffset, 560, 40)
    sumT.getBoundingClientRect = () => new DOMRect(600, 400 - scrollOffset, 280, 80)
    provT1.getBoundingClientRect = () => new DOMRect(600, 800 - scrollOffset, 280, 80)
    provT2.getBoundingClientRect = () => new DOMRect(600, 1200 - scrollOffset, 280, 80)

    const dispose = attachMarginNotes(document)
    try {
      // 1. Nested 2nd <p> inside <blockquote> gets spaced down even though <blockquote>.contains(qSecond).
      expect(qSecond.hasAttribute('data-mn-target-spaced')).toBe(true)
      expect(
        parseInt(qSecond.style.getPropertyValue('--mn-target-offset'), 10),
      ).toBeGreaterThanOrEqual(60)

      // 2. Whitespace-separated tab in data-mn-notes ("sum-q\tprov-q2") triggers hover emphasis on prov-q2.
      qSecond.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }))
      expect($<HTMLElement>('[data-mn-note="prov-q2"]').hasAttribute('data-mn-emphasis')).toBe(true)
      qSecond.dispatchEvent(new MouseEvent('mouseleave', { bubbles: false }))

      // 3. Unstuck baseline offsets in tall row: prov-t1 at 400 - (80 + 12) = 308px, prov-t2 at 800 - (480 + 12) = 308px.
      expect(provT1.style.getPropertyValue('--mn-note-offset')).toBe('308px')
      expect(provT2.style.getPropertyValue('--mn-note-offset')).toBe('308px')

      // 4. Scroll down so gutter.top = -57px vs stickyTop = 16px (exact 73px sticky shift!):
      //    prov-t1 absorbs the 73px shift (308 - 73 = 235px) so it stays aligned beside tallP1!
      scrollOffset = 457
      window.dispatchEvent(new Event('scroll'))
      expect(sumT.style.getPropertyValue('--mn-note-offset')).toBe('0px')
      expect(provT1.style.getPropertyValue('--mn-note-offset')).toBe('235px')
      expect(provT2.style.getPropertyValue('--mn-note-offset')).toBe('308px')

      // 5. Scroll back to top (unstuck): base offsets restore cleanly.
      scrollOffset = 0
      window.dispatchEvent(new Event('scroll'))
      expect(provT1.style.getPropertyValue('--mn-note-offset')).toBe('308px')
      expect(provT2.style.getPropertyValue('--mn-note-offset')).toBe('308px')
    } finally {
      dispose()
      expect(tallGutter.style.getPropertyValue('min-height')).toBe('')
      vi.unstubAllGlobals()
    }
  })
})

describe('W38-06 deterministic phone active-section geometry', () => {
  const multiDoc = renderMarginNotes({
    align: 'first-target',
    blocks: [
      { id: 'lead', section: 'lead', html: '<p>Lead prose before headings.</p>', noteIds: ['s0'] },
      {
        id: 'sec1',
        section: 'sec-1',
        html: '<h2>Section 1</h2><p>Section 1 prose.</p>',
        noteIds: ['s1'],
      },
      {
        id: 'sec2',
        section: 'sec-2',
        html: '<h2>Section 2</h2><p>Section 2 prose.</p>',
        noteIds: ['s2'],
      },
      { id: 'sec3', section: 'sec-3', html: '<h2>Empty Section</h2><p>No annotations here.</p>' },
      {
        id: 'sec4',
        section: 'sec-4',
        html: '<h2>Final Section</h2><p>Closing prose.</p>',
        noteIds: ['s4'],
      },
    ],
    notes: [
      { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Lead summary.</p>' },
      { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Section 1 summary.</p>' },
      { id: 's2', kind: 'summary', label: 'TL;DR', html: '<p>Section 2 summary.</p>' },
      { id: 's4', kind: 'summary', label: 'TL;DR', html: '<p>Final summary.</p>' },
    ],
    kinds: [{ id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' }],
  })

  type SectionRects = {
    row: DOMRect
    prose: DOMRect
    heading?: DOMRect
  }

  function setupPhoneDoc(opts?: {
    stickyTop?: string
    stripHeight?: number
    scrollHeight?: number
  }): {
    root: HTMLElement
    bar: HTMLElement
    strip: HTMLElement
    rows: HTMLElement[]
    setRects: (rects: Record<string, SectionRects>) => void
  } {
    document.body.innerHTML = `<header>${multiDoc.switchesHtml}</header>${multiDoc.html}`
    vi.stubGlobal('innerHeight', 844)
    vi.stubGlobal('scrollY', 0)
    setViewportWidth(390)
    Object.defineProperty(document.documentElement, 'scrollHeight', {
      configurable: true,
      value: opts?.scrollHeight ?? 3200,
    })
    const root = $<HTMLElement>('[data-mn-root]')
    root.style.setProperty('--mn-sticky-top', opts?.stickyTop ?? '16px')
    const bar = $<HTMLElement>('[data-mn-bar]')
    const strip = $<HTMLElement>('[data-mn-switches="bar"]')
    const stripH = opts?.stripHeight ?? 52
    strip.getBoundingClientRect = () => new DOMRect(0, 844 - stripH, 390, stripH)
    bar.getBoundingClientRect = () => new DOMRect(0, 844 - stripH, 390, stripH)
    const rows = [...document.querySelectorAll<HTMLElement>('[data-mn-row]')]
    const setRects = (rects: Record<string, SectionRects>): void => {
      for (const row of rows) {
        const id = row.getAttribute('data-mn-row') ?? ''
        const spec = rects[id]
        if (!spec) continue
        row.getBoundingClientRect = () => spec.row
        const prose = row.querySelector<HTMLElement>('[data-mn-prose]')!
        prose.getBoundingClientRect = () => spec.prose
        const h2 = row.querySelector<HTMLElement>('h2')
        if (h2 && spec.heading) h2.getBoundingClientRect = () => spec.heading!
      }
    }
    return { root, bar, strip, rows, setRects }
  }

  const box = (top: number, bottom: number): DOMRect =>
    new DOMRect(0, top, 360, Math.max(0, bottom - top))

  beforeEach(() => {
    vi.unstubAllGlobals()
  })

  it('selects heading at y=110 over residual lead or section prose and enforces the inclusive y=156 vs y=157 boundary', async () => {
    const { setRects } = setupPhoneDoc({ stickyTop: '16px' })

    // 1. Exact y=110 reproduction over residual lead (lead ends at 95, H2 at 110 -> Section 1).
    setRects({
      lead: { row: box(-200, 95), prose: box(-200, 95) },
      sec1: { row: box(110, 600), prose: box(110, 600), heading: box(110, 146) },
      sec2: { row: box(640, 1200), prose: box(640, 1200), heading: box(640, 676) },
      sec3: { row: box(1240, 1800), prose: box(1240, 1800), heading: box(1240, 1276) },
      sec4: { row: box(1840, 2200), prose: box(1840, 2200), heading: box(1840, 1876) },
    })
    const dispose = attachMarginNotes(document)
    try {
      expect(panelVisible()).toEqual(['s1'])

      // 2. Exact y=110 reproduction over residual Section 1 prose (sec1 prose ends at 95, H2 at 110 -> Section 2).
      setRects({
        lead: { row: box(-800, -500), prose: box(-800, -500) },
        sec1: { row: box(-400, 95), prose: box(-400, 95), heading: box(-400, -364) },
        sec2: { row: box(110, 600), prose: box(110, 600), heading: box(110, 146) },
        sec3: { row: box(640, 1200), prose: box(640, 1200), heading: box(640, 676) },
        sec4: { row: box(1240, 1600), prose: box(1240, 1600), heading: box(1240, 1276) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])

      // 3. Inclusive upper boundary: topPad=16 -> headingLimit=156.
      //    Heading at y=156 qualifies over sec1 prose crossing topPad.
      setRects({
        lead: { row: box(-800, -500), prose: box(-800, -500) },
        sec1: { row: box(-350, 140), prose: box(-350, 140), heading: box(-350, -314) },
        sec2: { row: box(156, 650), prose: box(156, 650), heading: box(156, 192) },
        sec3: { row: box(690, 1250), prose: box(690, 1250), heading: box(690, 726) },
        sec4: { row: box(1290, 1650), prose: box(1290, 1650), heading: box(1290, 1326) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])

      // 4. One pixel past boundary: heading at y=157 does not qualify; sec1 active prose keeps ownership.
      setRects({
        lead: { row: box(-800, -500), prose: box(-800, -500) },
        sec1: { row: box(-350, 140), prose: box(-350, 140), heading: box(-350, -314) },
        sec2: { row: box(157, 650), prose: box(157, 650), heading: box(157, 193) },
        sec3: { row: box(690, 1250), prose: box(690, 1250), heading: box(690, 726) },
        sec4: { row: box(1290, 1650), prose: box(1290, 1650), heading: box(1290, 1326) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])
    } finally {
      dispose()
    }
  })

  it('handles sticky headers, changing sticky offsets, empty sections, bottom expansion hysteresis, deep jumps, upward scroll, multiple short headings, and invalid rects', async () => {
    const { root, bar, setRects } = setupPhoneDoc({ stickyTop: '85px', scrollHeight: 2400 })

    // 1. Sticky header 85 + heading at 110 (inside [85, 225]) selects sec1 over residual lead prose.
    setRects({
      lead: { row: box(-200, 95), prose: box(-200, 95) },
      sec1: { row: box(110, 700), prose: box(110, 700), heading: box(110, 146) },
      sec2: { row: box(740, 1300), prose: box(740, 1300), heading: box(740, 776) },
      sec3: { row: box(1340, 1900), prose: box(1340, 1900), heading: box(1340, 1376) },
      sec4: { row: box(1940, 2300), prose: box(1940, 2300), heading: box(1940, 1976) },
    })
    const dispose = attachMarginNotes(document)
    try {
      expect(panelVisible()).toEqual(['s1'])

      // 2. Changing sticky offset dynamically shifts headingLimit (85 -> 225 vs 16 -> 156):
      //    With sec1 heading at 190 and lead prose ending at 170:
      //    at stickyTop=85 (limit 225) -> s1; after resize with stickyTop=16 (limit 156) -> s0.
      setRects({
        lead: { row: box(-120, 170), prose: box(-120, 170) },
        sec1: { row: box(190, 700), prose: box(190, 700), heading: box(190, 226) },
        sec2: { row: box(740, 1300), prose: box(740, 1300), heading: box(740, 776) },
        sec3: { row: box(1340, 1900), prose: box(1340, 1900), heading: box(1340, 1376) },
        sec4: { row: box(1940, 2300), prose: box(1940, 2300), heading: box(1940, 1976) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      root.style.setProperty('--mn-sticky-top', '16px')
      window.dispatchEvent(new Event('resize'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s0'])

      // 3. Multiple short headings inside [16, 156]: picks first visible real heading in document order,
      //    then advances cleanly once the first heading scrolls above topPad.
      setRects({
        lead: { row: box(-400, -100), prose: box(-400, -100) },
        sec1: { row: box(30, 85), prose: box(30, 85), heading: box(30, 62) },
        sec2: { row: box(95, 145), prose: box(95, 145), heading: box(95, 127) },
        sec3: { row: box(150, 220), prose: box(150, 220), heading: box(150, 182) },
        sec4: { row: box(260, 600), prose: box(260, 600), heading: box(260, 292) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      setRects({
        lead: { row: box(-500, -200), prose: box(-500, -200) },
        sec1: { row: box(-50, 10), prose: box(-50, 10), heading: box(-50, -18) },
        sec2: { row: box(25, 80), prose: box(25, 80), heading: box(25, 57) },
        sec3: { row: box(90, 160), prose: box(90, 160), heading: box(90, 122) },
        sec4: { row: box(200, 600), prose: box(200, 600), heading: box(200, 232) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])

      // 4. No-note empty section entering the upper reading band closes the panel cleanly.
      setRects({
        lead: { row: box(-1200, -900), prose: box(-1200, -900) },
        sec1: { row: box(-800, -400), prose: box(-800, -400), heading: box(-800, -764) },
        sec2: { row: box(-360, 95), prose: box(-360, 95), heading: box(-360, -324) },
        sec3: { row: box(110, 500), prose: box(110, 500), heading: box(110, 146) },
        sec4: { row: box(540, 900), prose: box(540, 900), heading: box(540, 576) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual([])
      expect($('[data-mn-panel]').hasAttribute('data-mn-open')).toBe(false)

      // 5. Deep scroll jump where no heading is visible (gap above topPad): falls back to last passed anchor (sec2).
      setRects({
        lead: { row: box(-1500, -1200), prose: box(-1500, -1200) },
        sec1: { row: box(-1100, -700), prose: box(-1100, -700), heading: box(-1100, -1064) },
        sec2: { row: box(-600, -20), prose: box(-600, -20), heading: box(-600, -564) },
        sec3: { row: box(240, 700), prose: box(240, 700), heading: box(240, 276) },
        sec4: { row: box(740, 1100), prose: box(740, 1100), heading: box(740, 776) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])

      // 6. Upward scroll moves sec2 heading below headingLimit while sec1 prose covers topPad -> returns to s1.
      setRects({
        lead: { row: box(-700, -400), prose: box(-700, -400) },
        sec1: { row: box(-300, 180), prose: box(-300, 180), heading: box(-300, -264) },
        sec2: { row: box(210, 700), prose: box(210, 700), heading: box(210, 246) },
        sec3: { row: box(740, 1200), prose: box(740, 1200), heading: box(740, 776) },
        sec4: { row: box(1240, 1600), prose: box(1240, 1600), heading: box(1240, 1276) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      // 7. Short final row at page bottom selects s4 AND remains stable even when bar/panel expands
      //    and scrollHeight grows (atBottomScrollY hysteresis + strip-only bottom bound).
      vi.stubGlobal('scrollY', 1556) // 1556 + 844 === 2400 (at bottom)
      bar.getBoundingClientRect = () => new DOMRect(0, 520, 390, 324) // expanded panel does NOT shrink reading band
      setRects({
        lead: { row: box(-1800, -1500), prose: box(-1800, -1500) },
        sec1: { row: box(-1400, -1000), prose: box(-1400, -1000), heading: box(-1400, -1364) },
        sec2: { row: box(-900, -300), prose: box(-900, -300), heading: box(-900, -864) },
        sec3: { row: box(-200, 500), prose: box(-200, 500), heading: box(-200, -164) },
        sec4: { row: box(550, 730), prose: box(550, 730), heading: box(550, 586) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s4'])

      // Panel expansion adds --mn-bar-space so scrollHeight grows to 2600 while scrollY stays at 1556:
      // hysteresis preserves s4 until the reader scrolls back up.
      Object.defineProperty(document.documentElement, 'scrollHeight', {
        configurable: true,
        value: 2600,
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s4'])

      // Scrolling up clears atBottomScrollY hysteresis and returns to sec3 (empty).
      vi.stubGlobal('scrollY', 1200)
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual([])

      // 8. Invalid rectangles (NaN, Infinity, 0x0, inverted bottom <= top) never crash or hijack selection.
      const invalidNaN = { top: Number.NaN, bottom: Number.NaN, height: Number.NaN } as DOMRect
      const invalidInf = {
        top: Number.POSITIVE_INFINITY,
        bottom: Number.POSITIVE_INFINITY,
        height: 40,
      } as DOMRect
      const invalidZero = new DOMRect(0, 0, 0, 0)
      const invalidInverted = { top: 80, bottom: 20, height: -60 } as DOMRect
      setRects({
        lead: { row: invalidNaN, prose: invalidNaN },
        sec1: { row: box(-300, 200), prose: box(-300, 200), heading: invalidInverted },
        sec2: { row: invalidZero, prose: invalidZero, heading: invalidZero },
        sec3: { row: invalidInf, prose: invalidInf, heading: invalidInf },
        sec4: { row: box(400, 700), prose: box(400, 700), heading: box(400, 436) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      // When ALL rectangles are invalid, safely falls back to sections[0].
      setRects({
        lead: { row: invalidNaN, prose: invalidNaN },
        sec1: { row: invalidZero, prose: invalidZero, heading: invalidZero },
        sec2: { row: invalidInf, prose: invalidInf, heading: invalidInf },
        sec3: { row: invalidInverted, prose: invalidInverted, heading: invalidInverted },
        sec4: { row: invalidNaN, prose: invalidNaN, heading: invalidNaN },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s0'])
    } finally {
      dispose()
    }
  })

  it('produces identical active-section results across IntersectionObserver available, unavailable, delayed, and stale modes and in standalone marginNotesScript', async () => {
    type IoMode = 'available' | 'unavailable' | 'delayed' | 'stale'

    async function runScenarioMatrix(mode: IoMode): Promise<Record<string, string[]>> {
      vi.unstubAllGlobals()
      const ioCbs: Array<
        (
          entries: Array<{ target: Element; isIntersecting: boolean; intersectionRatio: number }>,
        ) => void
      > = []
      if (mode === 'unavailable') {
        vi.stubGlobal('IntersectionObserver', undefined)
      } else {
        vi.stubGlobal(
          'IntersectionObserver',
          class {
            constructor(
              cb: (
                entries: Array<{
                  target: Element
                  isIntersecting: boolean
                  intersectionRatio: number
                }>,
              ) => void,
            ) {
              ioCbs.push(cb)
            }
            observe(): void {}
            disconnect(): void {}
          },
        )
      }

      const { rows, setRects } = setupPhoneDoc({ stickyTop: '16px', scrollHeight: 2400 })
      const leadAnchor = rows[0]!.querySelector('[data-mn-prose]')!
      const sec1Heading = rows[1]!.querySelector('h2')!
      const sec2Heading = rows[2]!.querySelector('h2')!
      const sec3Heading = rows[3]!.querySelector('h2')!
      const sec4Heading = rows[4]!.querySelector('h2')!

      setRects({
        lead: { row: box(0, 320), prose: box(0, 320) },
        sec1: { row: box(360, 900), prose: box(360, 900), heading: box(360, 396) },
        sec2: { row: box(940, 1500), prose: box(940, 1500), heading: box(940, 976) },
        sec3: { row: box(1540, 2000), prose: box(1540, 2000), heading: box(1540, 1576) },
        sec4: { row: box(2040, 2360), prose: box(2040, 2360), heading: box(2040, 2076) },
      })

      const dispose = attachMarginNotes(document)
      const results: Record<string, string[]> = {}
      const triggerStep = async (
        name: string,
        rects: Record<string, SectionRects>,
        scrollY: number,
        trueVisible: Element[],
        staleTarget: Element,
      ): Promise<void> => {
        vi.stubGlobal('scrollY', scrollY)
        setRects(rects)
        if (mode === 'available' && ioCbs[0]) {
          ioCbs[0](
            [leadAnchor, sec1Heading, sec2Heading, sec3Heading, sec4Heading].map((target) => ({
              target,
              isIntersecting: trueVisible.includes(target),
              intersectionRatio: trueVisible.includes(target) ? 1 : 0,
            })),
          )
        } else if (mode === 'stale' && ioCbs[0]) {
          // Deliberately emit stale/contradictory IO entries claiming the wrong heading is intersecting.
          ioCbs[0]([
            { target: staleTarget, isIntersecting: true, intersectionRatio: 1 },
            ...trueVisible.map((target) => ({
              target,
              isIntersecting: false,
              intersectionRatio: 0,
            })),
          ])
        } else {
          // 'unavailable' or 'delayed' (IO never fires before scroll frame).
          window.dispatchEvent(new Event('scroll'))
        }
        await flushFrames()
        results[name] = panelVisible()
      }

      try {
        results.initial = panelVisible()
        await triggerStep(
          'leadEnd95_h2At110',
          {
            lead: { row: box(-200, 95), prose: box(-200, 95) },
            sec1: { row: box(110, 650), prose: box(110, 650), heading: box(110, 146) },
            sec2: { row: box(690, 1250), prose: box(690, 1250), heading: box(690, 726) },
            sec3: { row: box(1290, 1750), prose: box(1290, 1750), heading: box(1290, 1326) },
            sec4: { row: box(1790, 2110), prose: box(1790, 2110), heading: box(1790, 1826) },
          },
          225,
          [leadAnchor, sec1Heading],
          leadAnchor,
        )
        await triggerStep(
          'boundary156',
          {
            lead: { row: box(-700, -400), prose: box(-700, -400) },
            sec1: { row: box(-340, 130), prose: box(-340, 130), heading: box(-340, -304) },
            sec2: { row: box(156, 700), prose: box(156, 700), heading: box(156, 192) },
            sec3: { row: box(740, 1200), prose: box(740, 1200), heading: box(740, 776) },
            sec4: { row: box(1240, 1560), prose: box(1240, 1560), heading: box(1240, 1276) },
          },
          784,
          [sec2Heading],
          sec1Heading,
        )
        await triggerStep(
          'boundary157',
          {
            lead: { row: box(-700, -400), prose: box(-700, -400) },
            sec1: { row: box(-340, 130), prose: box(-340, 130), heading: box(-340, -304) },
            sec2: { row: box(157, 700), prose: box(157, 700), heading: box(157, 193) },
            sec3: { row: box(740, 1200), prose: box(740, 1200), heading: box(740, 776) },
            sec4: { row: box(1240, 1560), prose: box(1240, 1560), heading: box(1240, 1276) },
          },
          783,
          [sec2Heading],
          sec2Heading,
        )
        await triggerStep(
          'tallSection440',
          {
            lead: { row: box(-720, -400), prose: box(-720, -400) },
            sec1: { row: box(-360, 400), prose: box(-360, 400), heading: box(-360, -324) },
            sec2: { row: box(440, 940), prose: box(440, 940), heading: box(440, 476) },
            sec3: { row: box(980, 1400), prose: box(980, 1400), heading: box(980, 1016) },
            sec4: { row: box(1440, 1800), prose: box(1440, 1800), heading: box(1440, 1476) },
          },
          720,
          [sec2Heading],
          sec2Heading,
        )
        await triggerStep(
          'emptySection',
          {
            lead: { row: box(-1500, -1200), prose: box(-1500, -1200) },
            sec1: { row: box(-1140, -600), prose: box(-1140, -600), heading: box(-1140, -1104) },
            sec2: { row: box(-560, 95), prose: box(-560, 95), heading: box(-560, -524) },
            sec3: { row: box(110, 560), prose: box(110, 560), heading: box(110, 146) },
            sec4: { row: box(600, 920), prose: box(600, 920), heading: box(600, 636) },
          },
          1430,
          [sec3Heading],
          sec2Heading,
        )
        await triggerStep(
          'bottomFinalRow',
          {
            lead: { row: box(-1800, -1500), prose: box(-1800, -1500) },
            sec1: { row: box(-1440, -900), prose: box(-1440, -900), heading: box(-1440, -1404) },
            sec2: { row: box(-860, -300), prose: box(-860, -300), heading: box(-860, -824) },
            sec3: { row: box(-260, 480), prose: box(-260, 480), heading: box(-260, -224) },
            sec4: { row: box(550, 740), prose: box(550, 740), heading: box(550, 586) },
          },
          1556,
          [sec4Heading],
          sec3Heading,
        )
      } finally {
        dispose()
      }
      return results
    }

    const expected = {
      initial: ['s0'],
      leadEnd95_h2At110: ['s1'],
      boundary156: ['s2'],
      boundary157: ['s1'],
      tallSection440: ['s1'],
      emptySection: [],
      bottomFinalRow: ['s4'],
    }
    expect(await runScenarioMatrix('available')).toEqual(expected)
    expect(await runScenarioMatrix('unavailable')).toEqual(expected)
    expect(await runScenarioMatrix('delayed')).toEqual(expected)
    expect(await runScenarioMatrix('stale')).toEqual(expected)

    // Standalone serialized marginNotesScript stays self-contained and matches y=110 selection.
    vi.unstubAllGlobals()
    const { setRects } = setupPhoneDoc({ stickyTop: '16px' })
    setRects({
      lead: { row: box(-200, 95), prose: box(-200, 95) },
      sec1: { row: box(110, 600), prose: box(110, 600), heading: box(110, 146) },
      sec2: { row: box(640, 1200), prose: box(640, 1200), heading: box(640, 676) },
      sec3: { row: box(1240, 1800), prose: box(1240, 1800), heading: box(1240, 1276) },
      sec4: { row: box(1840, 2200), prose: box(1840, 2200), heading: box(1840, 1876) },
    })
    new Function('document', marginNotesScript)(document)
    expect(panelVisible()).toEqual(['s1'])
  })

  it('remeasures viewport-relative --mn-sticky-top (10vh: 80px -> 60px) on resize even when IntersectionObserver is unavailable', async () => {
    const runResizeCheck = async (
      withIo: boolean,
    ): Promise<{
      at800: string[]
      at600: string[]
      backTo800: string[]
    }> => {
      vi.unstubAllGlobals()
      if (withIo) {
        vi.stubGlobal(
          'IntersectionObserver',
          class {
            observe(): void {}
            disconnect(): void {}
          },
        )
      } else {
        vi.stubGlobal('IntersectionObserver', undefined)
      }

      const { strip, bar, setRects } = setupPhoneDoc({ stickyTop: '10vh', scrollHeight: 2400 })
      // jsdom evaluates CSS vh against a fixed 768px internal viewport rather than window.innerHeight;
      // resolve the hidden layout probe's `top: var(--mn-sticky-top,0px)` against live window.innerHeight
      // just as real browsers do on viewport resize.
      const nativeGetComputedStyle = window.getComputedStyle.bind(window)
      const gcsSpy = vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
        const style = nativeGetComputedStyle(el, pseudo)
        if (
          el instanceof HTMLElement &&
          el.getAttribute('aria-hidden') === 'true' &&
          el.style.position === 'fixed' &&
          el.style.top === 'var(--mn-sticky-top,0px)'
        ) {
          return new Proxy(style, {
            get(target, prop, receiver) {
              if (prop === 'top') return `${(10 * window.innerHeight) / 100}px`
              const val = Reflect.get(target, prop, receiver)
              return typeof val === 'function' ? val.bind(target) : val
            },
          })
        }
        return style
      })
      const setHeight = (height: number): void => {
        vi.stubGlobal('innerHeight', height)
        strip.getBoundingClientRect = () => new DOMRect(0, height - 52, 390, 52)
        bar.getBoundingClientRect = () => new DOMRect(0, height - 52, 390, 52)
      }
      setHeight(800)

      // At innerHeight=800, 10vh=80px -> headingLimit=220px, so heading at y=210 selects sec1.
      // At innerHeight=600, 10vh=60px -> headingLimit=200px, so heading at y=210 falls outside
      // the upper heading band and active lead prose crossing top=60px selects lead (s0).
      setRects({
        lead: { row: box(-200, 180), prose: box(-200, 180) },
        sec1: { row: box(210, 700), prose: box(210, 700), heading: box(210, 246) },
        sec2: { row: box(740, 1250), prose: box(740, 1250), heading: box(740, 776) },
        sec3: { row: box(1290, 1750), prose: box(1290, 1750), heading: box(1290, 1326) },
        sec4: { row: box(1790, 2110), prose: box(1790, 2110), heading: box(1790, 1826) },
      })

      const dispose = attachMarginNotes(document)
      try {
        const at800 = panelVisible()

        setHeight(600)
        window.dispatchEvent(new Event('resize'))
        await flushFrames()
        const at600 = panelVisible()

        setHeight(800)
        window.dispatchEvent(new Event('resize'))
        await flushFrames()
        const backTo800 = panelVisible()

        return { at800, at600, backTo800 }
      } finally {
        dispose()
        gcsSpy.mockRestore()
      }
    }

    const expected = { at800: ['s1'], at600: ['s0'], backTo800: ['s1'] }
    expect(await runResizeCheck(true)).toEqual(expected)
    expect(await runResizeCheck(false)).toEqual(expected)
  })

  it('W39-04: preserves short headed section ownership across all 11 reading-line regressions, resize, tap selection, switch toggles, and standalone script', async () => {
    const richDoc = renderMarginNotes({
      align: 'first-target',
      blocks: [
        { id: 'lead', section: 'lead', html: '<p>Lead prose.</p>', noteIds: ['s0'] },
        {
          id: 'sec1',
          section: 'sec-1',
          html: '<h2>Short Annotated Section</h2><p>Short annotated body.</p>',
          noteIds: ['s1', 'p1'],
          marked: true,
        },
        {
          id: 'sec2',
          section: 'sec-2',
          html: '<h2>Second Section</h2><p>Second section prose.</p>',
          noteIds: ['s2'],
        },
        {
          id: 'sec3',
          section: 'sec-3',
          html: '<h2>Short Empty Section</h2><p>No notes here.</p>',
        },
        {
          id: 'sec4',
          section: 'sec-4',
          html: '<h2>Final Section</h2><p>Final prose.</p>',
          noteIds: ['s4'],
        },
      ],
      notes: [
        { id: 's0', kind: 'summary', label: 'TL;DR', html: '<p>Lead summary.</p>' },
        { id: 's1', kind: 'summary', label: 'TL;DR', html: '<p>Section 1 summary.</p>' },
        { id: 'p1', kind: 'prompt', label: 'Prompt', html: '<p>Section 1 prompt.</p>' },
        { id: 's2', kind: 'summary', label: 'TL;DR', html: '<p>Section 2 summary.</p>' },
        { id: 's4', kind: 'summary', label: 'TL;DR', html: '<p>Final summary.</p>' },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
        { id: 'prompt', label: 'Prompts', defaultOn: false, panel: 'tap' },
      ],
    })

    const mountRichPhone = (stickyTop = '16px', scrollHeight = 2400) => {
      document.body.innerHTML = `<header>${richDoc.switchesHtml}</header>${richDoc.html}`
      vi.stubGlobal('innerHeight', 844)
      vi.stubGlobal('scrollY', 0)
      setViewportWidth(390)
      Object.defineProperty(document.documentElement, 'scrollHeight', {
        configurable: true,
        value: scrollHeight,
      })
      const root = $<HTMLElement>('[data-mn-root]')
      root.style.setProperty('--mn-sticky-top', stickyTop)
      const bar = $<HTMLElement>('[data-mn-bar]')
      const strip = $<HTMLElement>('[data-mn-switches="bar"]')
      strip.getBoundingClientRect = () => new DOMRect(0, 792, 390, 52)
      bar.getBoundingClientRect = () => new DOMRect(0, 792, 390, 52)
      const rows = [...document.querySelectorAll<HTMLElement>('[data-mn-row]')]
      const setRects = (rects: Record<string, SectionRects>): void => {
        for (const row of rows) {
          const id = row.getAttribute('data-mn-row') ?? ''
          const spec = rects[id]
          if (!spec) continue
          row.getBoundingClientRect = () => spec.row
          const prose = row.querySelector<HTMLElement>('[data-mn-prose]')!
          prose.getBoundingClientRect = () => spec.prose
          const h2 = row.querySelector<HTMLElement>('h2')
          if (h2 && spec.heading) h2.getBoundingClientRect = () => spec.heading!
        }
      }
      return { root, bar, strip, rows, setRects }
    }

    const { root, bar, setRects } = mountRichPhone('16px', 2400)
    const dispose = attachMarginNotes(document)
    try {
      // Case 1 & 4: Prose -40..88 (height 128 <= band 140), heading -40..-10, next heading 124 -> keeps short section s1.
      setRects({
        lead: { row: box(-400, -100), prose: box(-400, -100) },
        sec1: { row: box(-40, 88), prose: box(-40, 88), heading: box(-40, -10) },
        sec2: { row: box(124, 520), prose: box(124, 520), heading: box(124, 185) },
        sec3: { row: box(560, 688), prose: box(560, 688), heading: box(560, 590) },
        sec4: { row: box(724, 1100), prose: box(724, 1100), heading: box(724, 756) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])
      expect($('[data-mn-panel]').hasAttribute('data-mn-open')).toBe(true)

      // Tap selection & switch toggle while short section owns reading line:
      $('[data-mn-block="sec1"]').click()
      expect(panelVisible()).toEqual(['s1', 'p1'])
      $('[data-mn-block="sec1"]').click()
      expect(panelVisible()).toEqual(['s1'])
      $('[data-mn-switches="bar"] [data-mn-kind="prompt"]').click()
      expect(panelVisible()).toEqual(['s1', 'p1'])
      $('[data-mn-switches="bar"] [data-mn-kind="prompt"]').click()
      expect(panelVisible()).toEqual(['s1'])

      // Case 2: Prose -20..109 (height 129 <= band 140), heading -20..10, next heading 145 -> keeps short section s1.
      setRects({
        lead: { row: box(-380, -80), prose: box(-380, -80) },
        sec1: { row: box(-20, 109), prose: box(-20, 109), heading: box(-20, 10) },
        sec2: { row: box(145, 540), prose: box(145, 540), heading: box(145, 181) },
        sec3: { row: box(580, 708), prose: box(580, 708), heading: box(580, 610) },
        sec4: { row: box(744, 1100), prose: box(744, 1100), heading: box(744, 776) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      // Case 3: Short section with NO notes (sec3 prose -40..88, heading -40..-10, next annotated sec4 at 124) -> panel closes!
      setRects({
        lead: { row: box(-1200, -900), prose: box(-1200, -900) },
        sec1: { row: box(-860, -500), prose: box(-860, -500), heading: box(-860, -824) },
        sec2: { row: box(-460, -80), prose: box(-460, -80), heading: box(-460, -424) },
        sec3: { row: box(-40, 88), prose: box(-40, 88), heading: box(-40, -10) },
        sec4: { row: box(124, 520), prose: box(124, 520), heading: box(124, 185) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual([])
      expect($('[data-mn-panel]').hasAttribute('data-mn-open')).toBe(false)

      // Case 5: Tall prose -400..95 (height 495 > band 140), heading 110, top 16 -> following heading s2 wins!
      setRects({
        lead: { row: box(-800, -450), prose: box(-800, -450) },
        sec1: { row: box(-400, 95), prose: box(-400, 95), heading: box(-400, -364) },
        sec2: { row: box(110, 600), prose: box(110, 600), heading: box(110, 146) },
        sec3: { row: box(640, 800), prose: box(640, 800), heading: box(640, 676) },
        sec4: { row: box(840, 1200), prose: box(840, 1200), heading: box(840, 876) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])

      // Case 6: Heading 156 versus 157 at top=16 preserves inclusive boundary over tall section prose.
      setRects({
        lead: { row: box(-800, -450), prose: box(-800, -450) },
        sec1: { row: box(-350, 140), prose: box(-350, 140), heading: box(-350, -314) },
        sec2: { row: box(156, 650), prose: box(156, 650), heading: box(156, 192) },
        sec3: { row: box(690, 900), prose: box(690, 900), heading: box(690, 726) },
        sec4: { row: box(940, 1300), prose: box(940, 1300), heading: box(940, 976) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])

      setRects({
        lead: { row: box(-800, -450), prose: box(-800, -450) },
        sec1: { row: box(-350, 140), prose: box(-350, 140), heading: box(-350, -314) },
        sec2: { row: box(157, 650), prose: box(157, 650), heading: box(157, 193) },
        sec3: { row: box(690, 900), prose: box(690, 900), heading: box(690, 726) },
        sec4: { row: box(940, 1300), prose: box(940, 1300), heading: box(940, 976) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      // Case 7: Sticky offsets 0, 16, and 85 recompute ownership cleanly.
      // Short sec1 prose -40..80 (height 120 <= 140), next heading sec2 at 110:
      // - At stickyTop=0: 80 > 0 -> keeps s1.
      // - At stickyTop=16: 80 > 16 -> keeps s1.
      // - At stickyTop=85: 80 <= 85 (sec1 prose ended above reading line!) -> advances to s2!
      setRects({
        lead: { row: box(-400, -100), prose: box(-400, -100) },
        sec1: { row: box(-40, 80), prose: box(-40, 80), heading: box(-40, -10) },
        sec2: { row: box(110, 520), prose: box(110, 520), heading: box(110, 146) },
        sec3: { row: box(560, 700), prose: box(560, 700), heading: box(560, 596) },
        sec4: { row: box(740, 1100), prose: box(740, 1100), heading: box(740, 776) },
      })
      root.style.setProperty('--mn-sticky-top', '0px')
      window.dispatchEvent(new Event('resize'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      root.style.setProperty('--mn-sticky-top', '16px')
      window.dispatchEvent(new Event('resize'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      root.style.setProperty('--mn-sticky-top', '85px')
      window.dispatchEvent(new Event('resize'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])

      root.style.setProperty('--mn-sticky-top', '16px')
      window.dispatchEvent(new Event('resize'))
      await flushFrames()

      // Case 8: Prose bottom exactly at reading line (bottom === top === 16) -> ownership advances to s2.
      setRects({
        lead: { row: box(-400, -150), prose: box(-400, -150) },
        sec1: { row: box(-112, 16), prose: box(-112, 16), heading: box(-112, -82) },
        sec2: { row: box(52, 520), prose: box(52, 520), heading: box(52, 88) },
        sec3: { row: box(560, 700), prose: box(560, 700), heading: box(560, 596) },
        sec4: { row: box(740, 1100), prose: box(740, 1100), heading: box(740, 776) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])

      // Also advances as soon as next heading reaches top + 1 (17 when top=16), even if short prose slightly overlaps.
      setRects({
        lead: { row: box(-400, -150), prose: box(-400, -150) },
        sec1: { row: box(-90, 20), prose: box(-90, 20), heading: box(-90, -60) },
        sec2: { row: box(17, 520), prose: box(17, 520), heading: box(17, 53) },
        sec3: { row: box(560, 700), prose: box(560, 700), heading: box(560, 596) },
        sec4: { row: box(740, 1100), prose: box(740, 1100), heading: box(740, 776) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])

      // Case 9: Multiple short headings visible inside [16, 156] -> first qualifying heading wins (s1).
      setRects({
        lead: { row: box(-300, -20), prose: box(-300, -20) },
        sec1: { row: box(24, 78), prose: box(24, 78), heading: box(24, 54) },
        sec2: { row: box(88, 140), prose: box(88, 140), heading: box(88, 118) },
        sec3: { row: box(150, 210), prose: box(150, 210), heading: box(150, 180) },
        sec4: { row: box(250, 600), prose: box(250, 600), heading: box(250, 286) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      // Case 10: Bottom expansion and upward scroll preserve 2px hysteresis even above a short headed row.
      vi.stubGlobal('scrollY', 1556) // 1556 + 844 === 2400 (at bottom)
      bar.getBoundingClientRect = () => new DOMRect(0, 520, 390, 324) // expanded panel
      setRects({
        lead: { row: box(-1800, -1500), prose: box(-1800, -1500) },
        sec1: { row: box(-1400, -900), prose: box(-1400, -900), heading: box(-1400, -1364) },
        sec2: { row: box(-860, -200), prose: box(-860, -200), heading: box(-860, -824) },
        sec3: { row: box(-40, 88), prose: box(-40, 88), heading: box(-40, -10) },
        sec4: { row: box(124, 520), prose: box(124, 520), heading: box(124, 185) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s4'])

      // Panel expansion grows scrollHeight while scrollY stays pinned -> hysteresis keeps s4.
      Object.defineProperty(document.documentElement, 'scrollHeight', {
        configurable: true,
        value: 2620,
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s4'])

      // Upward scroll clears hysteresis -> short empty sec3 (-40..88) now closes panel!
      vi.stubGlobal('scrollY', 1400)
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual([])

      // Case 11: Invalid rectangles and strip-only layouts (expanded bar height does not shrink band).
      const invalidNaN = { top: Number.NaN, bottom: Number.NaN, height: Number.NaN } as DOMRect
      const invalidInverted = { top: 40, bottom: -10, height: -50 } as DOMRect
      // Bar is tall (expanded panel), strip is still 52px, so band remains 140px and sec1 (-40..88) stays active.
      setRects({
        lead: { row: invalidNaN, prose: invalidNaN },
        sec1: { row: box(-40, 88), prose: box(-40, 88), heading: box(-40, -10) },
        sec2: { row: box(124, 520), prose: box(124, 520), heading: box(124, 185) },
        sec3: { row: invalidInverted, prose: invalidInverted, heading: invalidInverted },
        sec4: { row: box(560, 900), prose: box(560, 900), heading: box(560, 596) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s1'])

      // Invalid heading rect on activeProse disables keepShortSection safely -> yields to valid upperHeading s2.
      setRects({
        lead: { row: invalidNaN, prose: invalidNaN },
        sec1: { row: box(-40, 88), prose: box(-40, 88), heading: invalidInverted },
        sec2: { row: box(124, 520), prose: box(124, 520), heading: box(124, 185) },
        sec3: { row: invalidNaN, prose: invalidNaN, heading: invalidNaN },
        sec4: { row: box(560, 900), prose: box(560, 900), heading: box(560, 596) },
      })
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['s2'])
    } finally {
      dispose()
    }

    // Standalone serialized marginNotesScript matches short-section prose -40..88 / next heading 124.
    vi.unstubAllGlobals()
    const standalone = mountRichPhone('16px', 2400)
    standalone.setRects({
      lead: { row: box(-400, -100), prose: box(-400, -100) },
      sec1: { row: box(-40, 88), prose: box(-40, 88), heading: box(-40, -10) },
      sec2: { row: box(124, 520), prose: box(124, 520), heading: box(124, 185) },
      sec3: { row: box(560, 688), prose: box(560, 688), heading: box(560, 590) },
      sec4: { row: box(724, 1100), prose: box(724, 1100), heading: box(724, 756) },
    })
    new Function('document', marginNotesScript)(document)
    expect(panelVisible()).toEqual(['s1'])
  })

  it('W40-02: activates a short final row after long prior prose on bottom scroll, restores prior row on upward scroll, and separates follow-only vs tap-reveal dismissal', async () => {
    vi.unstubAllGlobals()
    const box = (top: number, bottom: number): DOMRect =>
      ({
        top,
        bottom,
        left: 0,
        right: 390,
        width: 390,
        height: bottom - top,
      }) as DOMRect

    const twoMode = renderMarginNotes({
      align: 'first-target',
      blocks: [
        {
          id: 'long-prior',
          section: 'long-prior',
          html: '<h2>Long Prior</h2><p>Tall prose block spanning well past one phone screen.</p>',
          noteIds: ['sum-prior'],
        },
        {
          id: 'short-final',
          section: 'short-final',
          html: '<h2>Short Final</h2><p>Closing paragraph with both follow-only and tap notes.</p>',
          noteIds: ['sum-final', 'follow-off', 'tap-off'],
          marked: true,
        },
      ],
      notes: [
        { id: 'sum-prior', kind: 'summary', label: 'TL;DR', html: '<p>Prior summary.</p>' },
        { id: 'sum-final', kind: 'summary', label: 'TL;DR', html: '<p>Final summary.</p>' },
        {
          id: 'follow-off',
          kind: 'extra-follow',
          label: 'Follow Note',
          html: '<p>Hidden follow-only note.</p>',
        },
        {
          id: 'tap-off',
          kind: 'provenance',
          label: 'Origin',
          html: '<p>Tap-reveal provenance note.</p>',
        },
      ],
      kinds: [
        { id: 'summary', label: 'Summaries', defaultOn: true, panel: 'follow' },
        { id: 'extra-follow', label: 'Extra', defaultOn: false, panel: 'follow' },
        { id: 'provenance', label: 'Provenance', defaultOn: false, panel: 'tap' },
      ],
    })

    document.body.innerHTML = `<header>${twoMode.switchesHtml}</header><main>${twoMode.html}</main>`
    vi.stubGlobal('innerHeight', 844)
    setViewportWidth(390)
    Object.defineProperty(document.documentElement, 'scrollHeight', {
      configurable: true,
      value: 1644,
    })

    const strip = $<HTMLElement>('[data-mn-switches="bar"]')
    strip.getBoundingClientRect = () => box(792, 844)
    const rows = [...document.querySelectorAll<HTMLElement>('[data-mn-row]')]
    const setScrollLayout = (y: number): void => {
      vi.stubGlobal('scrollY', y)
      const priorTop = 40 - y
      const priorBottom = 1440 - y
      const finalTop = 1480 - y
      const finalBottom = 1570 - y
      rows[0]!.getBoundingClientRect = () => box(priorTop, priorBottom)
      rows[0]!.querySelector<HTMLElement>('[data-mn-prose]')!.getBoundingClientRect = () =>
        box(priorTop, priorBottom)
      rows[0]!.querySelector<HTMLElement>('h2')!.getBoundingClientRect = () =>
        box(priorTop, priorTop + 36)
      rows[1]!.getBoundingClientRect = () => box(finalTop, finalBottom)
      rows[1]!.querySelector<HTMLElement>('[data-mn-prose]')!.getBoundingClientRect = () =>
        box(finalTop, finalBottom)
      rows[1]!.querySelector<HTMLElement>('h2')!.getBoundingClientRect = () =>
        box(finalTop, finalTop + 36)
    }

    setScrollLayout(0)
    const dispose = attachMarginNotes(document)
    try {
      expect(panelVisible()).toEqual(['sum-prior'])

      // Scroll to bottom (scrollY = 800 -> 800 + 844 === 1644): short final row activates even
      // though long-prior still occupies the upper viewport down to y = 640.
      setScrollLayout(800)
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['sum-final'])

      // Tapping short-final reveals ONLY tap-off (panel: 'tap'), NOT follow-off (panel: 'follow' OFF).
      const target = $<HTMLElement>('[data-mn-block="short-final"]')
      const dismissBtn = $<HTMLElement>('[data-mn-dismiss]')
      target.click()
      expect(target.hasAttribute('data-mn-pinned')).toBe(true)
      expect(dismissBtn.hidden).toBe(false)
      expect(panelVisible()).toEqual(['sum-final', 'tap-off'])
      expect($<HTMLElement>('[data-mn-note="follow-off"]').getAttribute('data-mn-where')).toBe(
        'gutter',
      )

      // Dismiss restores tap-off cleanly to gutter while keeping canonical note count = 1.
      dismissBtn.click()
      expect(target.hasAttribute('data-mn-pinned')).toBe(false)
      expect(dismissBtn.hidden).toBe(true)
      expect($<HTMLElement>('[data-mn-note="tap-off"]').getAttribute('data-mn-where')).toBe(
        'gutter',
      )
      expect(document.querySelectorAll('[data-mn-note="tap-off"]')).toHaveLength(1)
      expect(panelVisible()).toEqual(['sum-final'])

      // Scrolling back up restores the long prior row cleanly.
      setScrollLayout(200)
      window.dispatchEvent(new Event('scroll'))
      await flushFrames()
      expect(panelVisible()).toEqual(['sum-prior'])
    } finally {
      dispose()
      vi.unstubAllGlobals()
    }
  })
})
