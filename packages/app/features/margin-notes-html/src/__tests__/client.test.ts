import { beforeEach, describe, expect, it, vi } from 'vitest'

import { attachMarginNotes, marginNotesScript } from '../client.js'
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
    $('#b2').click()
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
    $('#b2').dispatchEvent(new Event('focus'))
    $('#b2').dispatchEvent(new MouseEvent('mouseenter'))
    expect($('[data-mn-note="s1"]').hasAttribute('data-mn-emphasis')).toBe(true)
    // Pointer leaving must not clear keyboard focus emphasis.
    $('#b2').dispatchEvent(new MouseEvent('mouseleave'))
    expect($('[data-mn-note="s1"]').hasAttribute('data-mn-emphasis')).toBe(true)
    $('#b2').dispatchEvent(new Event('blur'))
    expect($('[data-mn-note="s1"]').hasAttribute('data-mn-emphasis')).toBe(false)

    const noteS1 = $('[data-mn-note="s1"]')
    noteS1.dispatchEvent(new Event('focus'))
    noteS1.dispatchEvent(new MouseEvent('mouseenter'))
    expect($('#b1').hasAttribute('data-mn-tint')).toBe(true)
    expect($('#b2').hasAttribute('data-mn-tint')).toBe(true)
    expect($('#b0').hasAttribute('data-mn-tint')).toBe(false)
    noteS1.dispatchEvent(new MouseEvent('mouseleave'))
    expect($('#b1').hasAttribute('data-mn-tint')).toBe(true)
    noteS1.dispatchEvent(new Event('blur'))
    expect($('#b1').hasAttribute('data-mn-tint')).toBe(false)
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
    $('#b2').click()
    expect(panelVisible()).toEqual(expect.arrayContaining(['s1', 'p0']))
    expect($<HTMLElement>('[data-mn-dismiss]').hidden).toBe(false)
    $('#b2').click()
    expect(panelVisible()).toEqual(['s0'])
    expect($<HTMLElement>('[data-mn-dismiss]').hidden).toBe(true)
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
    $('#b2').getBoundingClientRect = () => ({ top: 470, height: 60 }) as DOMRect
    const scrollBy = vi.fn()
    vi.stubGlobal('scrollBy', scrollBy)
    $('#b2').click()
    await new Promise((r) => setTimeout(r, 300))
    expect(scrollBy).toHaveBeenCalledWith(0, 470 + 60 - 500 + 16)
    // Already clear of the bar: the page stays where the reader left it.
    $('#b2').click()
    $('#b2').getBoundingClientRect = () => ({ top: 100, height: 60 }) as DOMRect
    scrollBy.mockClear()
    $('#b2').click()
    await new Promise((r) => setTimeout(r, 300))
    expect(scrollBy).not.toHaveBeenCalled()
    // A summary-only block (no tap-kind notes) is not pinned when tap kinds exist.
    $('#b2').click()
    $('#b0').click()
    expect($('#b0').hasAttribute('data-mn-pinned')).toBe(false)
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
    const block = $('#b2')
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

    // Section 1 heading enters the visible reading area below sticky header and above switch strip.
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
    vi.unstubAllGlobals()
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
