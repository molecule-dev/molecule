// @vitest-environment jsdom

import { fireEvent, render } from '@testing-library/react'
import type { ReactNode } from 'react'
import React from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createSimpleI18nProvider } from '@molecule/app-i18n'
import { I18nProvider } from '@molecule/app-react'
import { setClassMap, type UIClassMap } from '@molecule/app-ui'

import {
  beatsToPixels,
  isBlackKey,
  type MidiNote,
  PianoRoll,
  pitchLabel,
  pitchToY,
  pixelsToBeats,
  snapBeat,
  snapBeatRound,
  snapToBeats,
  yToPitch,
} from '../PianoRoll.js'

/**
 * Build a UIClassMap stub via Proxy: `cn(...)` joins truthy strings,
 * every other property/method access returns its key as a string token.
 *
 * @returns A stub UIClassMap suitable for tests.
 */
function buildStubClassMap(): UIClassMap {
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(_target, prop): unknown {
      if (prop === 'cn') {
        return (...classes: unknown[]) =>
          classes.filter((c) => typeof c === 'string' && c.length > 0).join(' ')
      }
      const token = String(prop)
      // `srOnly` is read as a property (a class string), never called — the
      // grid's description element and the cursor announcer carry it.
      if (prop === 'srOnly') return token
      const fn = (..._args: unknown[]): string => token
      return new Proxy(fn, {
        get(_t, key) {
          if (key === Symbol.toPrimitive || key === 'toString') return () => token
          return undefined
        },
      })
    },
  }
  return new Proxy({}, handler) as unknown as UIClassMap
}

/**
 * Wrap children in `I18nProvider` so `useTranslation()` works.
 *
 * @param props - Wrapper props.
 * @param props.children - Children to wrap.
 * @returns The wrapped element tree.
 */
function Wrap({ children }: { children: ReactNode }): React.ReactElement {
  return <I18nProvider provider={createSimpleI18nProvider('en')}>{children}</I18nProvider>
}

/**
 * Stub `getBoundingClientRect` on a node so jsdom returns a real-looking
 * box. jsdom's default returns all zeros, which makes click-to-add
 * impossible to exercise.
 *
 * @param node - The DOM node to stub.
 * @param width - Box width in pixels.
 * @param height - Box height in pixels.
 */
function stubRect(node: HTMLElement, width: number, height: number): void {
  node.getBoundingClientRect = () =>
    ({
      left: 0,
      top: 0,
      right: width,
      bottom: height,
      width,
      height,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    }) as DOMRect
}

beforeEach(() => {
  setClassMap(buildStubClassMap())
})

describe('snapToBeats', () => {
  it('maps each snap value to its beat width', () => {
    expect(snapToBeats('1/16')).toBe(0.25)
    expect(snapToBeats('1/8')).toBe(0.5)
    expect(snapToBeats('1/4')).toBe(1)
    expect(snapToBeats('1/2')).toBe(2)
    expect(snapToBeats('1')).toBe(4)
  })
})

describe('snapBeat', () => {
  it('floors to the nearest snap step', () => {
    expect(snapBeat(0.7, '1/4')).toBe(0)
    expect(snapBeat(1.2, '1/4')).toBe(1)
    expect(snapBeat(0.4, '1/16')).toBe(0.25)
  })
  it('clamps to non-negative', () => {
    expect(snapBeat(-1, '1/4')).toBe(0)
  })
  it('returns 0 for non-finite input', () => {
    expect(snapBeat(NaN, '1/4')).toBe(0)
    expect(snapBeat(Infinity, '1/4')).toBe(0)
  })
})

describe('snapBeatRound', () => {
  it('rounds to the nearest snap step', () => {
    expect(snapBeatRound(0.74, '1/4')).toBe(1)
    expect(snapBeatRound(0.49, '1/4')).toBe(0)
    expect(snapBeatRound(0.4, '1/16')).toBe(0.5)
    expect(snapBeatRound(0.1, '1/16')).toBe(0)
  })
  it('clamps to non-negative', () => {
    expect(snapBeatRound(-1, '1/4')).toBe(0)
  })
})

describe('pixelsToBeats / beatsToPixels', () => {
  it('round-trips through the same scale', () => {
    expect(pixelsToBeats(160, 80)).toBe(2)
    expect(beatsToPixels(2, 80)).toBe(160)
  })
  it('handles non-positive scale defensively', () => {
    expect(pixelsToBeats(80, 0)).toBe(80)
    expect(beatsToPixels(2, 0)).toBe(2)
  })
})

describe('yToPitch / pitchToY', () => {
  it('places the highest pitch at y = 0', () => {
    expect(yToPitch(0, 20, 108, 21)).toBe(108)
    expect(pitchToY(108, 20, 108)).toBe(0)
  })
  it('decreases pitch as y grows', () => {
    expect(yToPitch(20, 20, 108, 21)).toBe(107)
    expect(yToPitch(40, 20, 108, 21)).toBe(106)
    expect(pitchToY(60, 20, 108)).toBe((108 - 60) * 20)
  })
  it('clamps pitches into the visible range', () => {
    expect(yToPitch(-100, 20, 108, 21)).toBe(108)
    expect(yToPitch(100000, 20, 108, 21)).toBe(21)
  })
})

describe('isBlackKey / pitchLabel', () => {
  it('identifies sharps as black keys', () => {
    expect(isBlackKey(60)).toBe(false) // C4
    expect(isBlackKey(61)).toBe(true) // C#4
    expect(isBlackKey(63)).toBe(true) // D#4
    expect(isBlackKey(65)).toBe(false) // F4
    expect(isBlackKey(66)).toBe(true) // F#4
  })
  it('formats pitches as scientific-pitch-notation labels', () => {
    expect(pitchLabel(60)).toBe('C4')
    expect(pitchLabel(69)).toBe('A4')
    expect(pitchLabel(0)).toBe('C-1')
    expect(pitchLabel(127)).toBe('G9')
  })
})

describe('<PianoRoll>', () => {
  const sampleNotes: MidiNote[] = [
    { id: 'n1', pitch: 60, startBeat: 0, durationBeats: 1, velocity: 100 },
    { id: 'n2', pitch: 62, startBeat: 2, durationBeats: 0.5 },
  ]

  it('renders the piano keys column with one entry per pitch row', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]} lowestPitch={60} highestPitch={71} />
      </Wrap>,
    )
    const keys = container.querySelectorAll('[data-mol-id="piano-roll-key"]')
    expect(keys.length).toBe(12)
    // Highest pitch (71 = B4) at the top.
    expect(keys[0].getAttribute('data-pitch')).toBe('71')
    expect(keys[keys.length - 1].getAttribute('data-pitch')).toBe('60')
  })

  it('renders pitch labels only on C notes', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]} lowestPitch={60} highestPitch={72} />
      </Wrap>,
    )
    const labels = container.querySelectorAll('[data-mol-id="piano-roll-key-label"]')
    // Visible range 60..72 has C4 (60) and C5 (72) → two labels.
    expect(labels.length).toBe(2)
    expect(
      Array.from(labels)
        .map((l) => l.textContent)
        .sort(),
    ).toEqual(['C4', 'C5'])
  })

  it('marks black-key rows with data-key-color="black"', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]} lowestPitch={60} highestPitch={72} />
      </Wrap>,
    )
    const black = container.querySelectorAll(
      '[data-mol-id="piano-roll-key"][data-key-color="black"]',
    )
    // C#, D#, F#, G#, A# in one octave → 5.
    expect(black.length).toBe(5)
  })

  it('renders one note element per supplied note', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll notes={sampleNotes} />
      </Wrap>,
    )
    const drawn = container.querySelectorAll('[data-mol-id="piano-roll-note"]')
    expect(drawn.length).toBe(2)
    expect(drawn[0].getAttribute('data-note-id')).toBe('n1')
    expect(drawn[1].getAttribute('data-note-id')).toBe('n2')
  })

  it('positions notes via the pixelsPerBeat / noteHeight scales', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll
          notes={sampleNotes}
          pixelsPerBeat={80}
          noteHeight={20}
          lowestPitch={21}
          highestPitch={108}
        />
      </Wrap>,
    )
    const drawn = container.querySelectorAll(
      '[data-mol-id="piano-roll-note"]',
    ) as NodeListOf<HTMLElement>
    // n1: startBeat=0 → left=0; pitch=60 → top=(108-60)*20+1
    expect(drawn[0].style.left).toBe('0px')
    expect(drawn[0].style.top).toBe(`${(108 - 60) * 20 + 1}px`)
    expect(drawn[0].style.width).toBe(`${80}px`)
    // n2: startBeat=2 → left=160
    expect(drawn[1].style.left).toBe('160px')
    expect(drawn[1].style.width).toBe(`${0.5 * 80}px`)
  })

  it('paints a new note via click on an empty cell, snapping to grid', () => {
    const onNoteAdd = vi.fn()
    const { container } = render(
      <Wrap>
        <PianoRoll
          notes={[]}
          pixelsPerBeat={80}
          noteHeight={20}
          lowestPitch={60}
          highestPitch={71}
          snap="1/16"
          onNoteAdd={onNoteAdd}
        />
      </Wrap>,
    )
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]') as HTMLElement
    // 12 rows × 20px = 240px tall, 16 default beats × 80px = 1280px wide.
    stubRect(grid, 1280, 240)
    // Click at x=90 (≈ 1.125 beats — snaps down to 1.0), y=30 (row 1 from top = pitch 70).
    fireEvent.click(grid, { clientX: 90, clientY: 30 })
    expect(onNoteAdd).toHaveBeenCalledTimes(1)
    const arg = onNoteAdd.mock.calls[0][0] as MidiNote
    expect(arg.startBeat).toBe(1)
    expect(arg.pitch).toBe(70)
    // Default duration is one snap step (1/16 = 0.25 beats).
    expect(arg.durationBeats).toBe(0.25)
    expect(typeof arg.id).toBe('string')
    expect(arg.velocity).toBeGreaterThan(0)
  })

  it('does not fire onNoteAdd when omitted', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]} />
      </Wrap>,
    )
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]') as HTMLElement
    stubRect(grid, 1280, 1760)
    // No onNoteAdd → click should noop. We just assert it doesn't throw.
    expect(() => fireEvent.click(grid, { clientX: 50, clientY: 50 })).not.toThrow()
  })

  it('grid is focusable; Enter paints a note at the home cell cursor', () => {
    const onNoteAdd = vi.fn()
    const { container } = render(
      <Wrap>
        <PianoRoll
          notes={[]}
          pixelsPerBeat={80}
          noteHeight={20}
          lowestPitch={60}
          highestPitch={71}
          snap="1/16"
          onNoteAdd={onNoteAdd}
        />
      </Wrap>,
    )
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]') as HTMLElement
    expect(grid.getAttribute('tabindex')).toBe('0')
    // The cell-cursor highlight only exists while the grid has focus.
    expect(container.querySelector('[data-mol-id="piano-roll-cell-cursor"]')).toBeNull()
    fireEvent.focus(grid)
    expect(container.querySelector('[data-mol-id="piano-roll-cell-cursor"]')).not.toBeNull()
    // Home cursor position: beat 0, top-most pitch (71 = B4).
    fireEvent.keyDown(grid, { key: 'Enter' })
    expect(onNoteAdd).toHaveBeenCalledTimes(1)
    const arg = onNoteAdd.mock.calls[0][0] as MidiNote
    expect(arg.startBeat).toBe(0)
    expect(arg.pitch).toBe(71)
    expect(arg.durationBeats).toBe(0.25)
    expect(arg.velocity).toBeGreaterThan(0)
    // Blur hides the highlight again.
    fireEvent.blur(grid)
    expect(container.querySelector('[data-mol-id="piano-roll-cell-cursor"]')).toBeNull()
  })

  it('arrow keys move the cell cursor and Space paints at the cursor', () => {
    const onNoteAdd = vi.fn()
    const { container } = render(
      <Wrap>
        <PianoRoll
          notes={[]}
          pixelsPerBeat={80}
          noteHeight={20}
          lowestPitch={60}
          highestPitch={71}
          snap="1/16"
          onNoteAdd={onNoteAdd}
        />
      </Wrap>,
    )
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]') as HTMLElement
    const status = container.querySelector('[role="status"]') as HTMLElement
    // The cursor cell is announced for assistive technology.
    expect(status.textContent).toBe('Cursor on B4 at beat 0.00')
    fireEvent.focus(grid)
    fireEvent.keyDown(grid, { key: 'ArrowDown' })
    expect(status.textContent).toBe('Cursor on A#4 at beat 0.00')
    fireEvent.keyDown(grid, { key: 'ArrowRight' })
    expect(status.textContent).toBe('Cursor on A#4 at beat 0.25')
    fireEvent.keyDown(grid, { key: ' ' })
    expect(onNoteAdd).toHaveBeenCalledTimes(1)
    const arg = onNoteAdd.mock.calls[0][0] as MidiNote
    expect(arg.startBeat).toBe(0.25)
    expect(arg.pitch).toBe(70)
  })

  it('clamps the cell cursor to the grid bounds', () => {
    const onNoteAdd = vi.fn()
    const { container } = render(
      <Wrap>
        <PianoRoll
          notes={[]}
          pixelsPerBeat={80}
          noteHeight={20}
          lowestPitch={60}
          highestPitch={71}
          snap="1/16"
          onNoteAdd={onNoteAdd}
        />
      </Wrap>,
    )
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]') as HTMLElement
    fireEvent.focus(grid)
    // Left / Up from the home cell cannot leave the grid.
    for (let i = 0; i < 3; i++) fireEvent.keyDown(grid, { key: 'ArrowLeft' })
    for (let i = 0; i < 3; i++) fireEvent.keyDown(grid, { key: 'ArrowUp' })
    fireEvent.keyDown(grid, { key: 'Enter' })
    expect(onNoteAdd).toHaveBeenCalledTimes(1)
    const first = onNoteAdd.mock.calls[0][0] as MidiNote
    expect(first.startBeat).toBe(0)
    expect(first.pitch).toBe(71)
  })

  it('clicking the grid moves the keyboard cursor to the clicked cell', () => {
    const onNoteAdd = vi.fn()
    const { container } = render(
      <Wrap>
        <PianoRoll
          notes={[]}
          pixelsPerBeat={80}
          noteHeight={20}
          lowestPitch={60}
          highestPitch={71}
          snap="1/16"
          onNoteAdd={onNoteAdd}
        />
      </Wrap>,
    )
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]') as HTMLElement
    stubRect(grid, 1280, 240)
    fireEvent.focus(grid)
    // 12 rows × 20px = 240px tall, 16 default beats × 80px = 1280px wide.
    // Click at x=90 (≈ 1.125 beats — snaps down to 1.0), y=30 (pitch 70).
    fireEvent.click(grid, { clientX: 90, clientY: 30 })
    expect(onNoteAdd).toHaveBeenCalledTimes(1)
    // The keyboard path continues where the mouse left off.
    fireEvent.keyDown(grid, { key: 'Enter' })
    expect(onNoteAdd).toHaveBeenCalledTimes(2)
    const second = onNoteAdd.mock.calls[1][0] as MidiNote
    expect(second.startBeat).toBe(1)
    expect(second.pitch).toBe(70)
  })

  it('grid stays focusable without onNoteAdd but keyboard painting does nothing', () => {
    const onNoteAdd = vi.fn()
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]} lowestPitch={60} highestPitch={71} onNoteAdd={undefined} />
      </Wrap>,
    )
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]') as HTMLElement
    // The grid role is interactive, so it must remain focusable even
    // when painting is disabled.
    expect(grid.getAttribute('tabindex')).toBe('0')
    expect(() => fireEvent.focus(grid)).not.toThrow()
    expect(() => fireEvent.keyDown(grid, { key: 'Enter' })).not.toThrow()
    expect(() => fireEvent.keyDown(grid, { key: 'ArrowRight' })).not.toThrow()
    expect(container.querySelector('[data-mol-id="piano-roll-cell-cursor"]')).toBeNull()
    expect(onNoteAdd).not.toHaveBeenCalled()
  })

  it('fires onNoteMove when a note is dragged horizontally', () => {
    const onNoteMove = vi.fn()
    const note: MidiNote = { id: 'm1', pitch: 60, startBeat: 0, durationBeats: 1 }
    const { container } = render(
      <Wrap>
        <PianoRoll
          notes={[note]}
          pixelsPerBeat={80}
          noteHeight={20}
          snap="1/4"
          onNoteMove={onNoteMove}
        />
      </Wrap>,
    )
    const noteEl = container.querySelector('[data-mol-id="piano-roll-note"]') as HTMLElement
    fireEvent.pointerDown(noteEl, { pointerId: 1, button: 0, clientX: 0, clientY: 0 })
    // Move +80px horizontally → +1 beat. Snap=1/4 (1 beat), so startBeat → 1.
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 80, clientY: 0 })
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 80, clientY: 0 })
    expect(onNoteMove).toHaveBeenCalled()
    const last = onNoteMove.mock.calls[onNoteMove.mock.calls.length - 1]
    expect(last[0]).toBe('m1')
    expect(last[1]).toBe(1)
    expect(last[2]).toBe(60)
  })

  it('changes pitch when a note is dragged vertically by one row', () => {
    const onNoteMove = vi.fn()
    const note: MidiNote = { id: 'm1', pitch: 60, startBeat: 0, durationBeats: 1 }
    const { container } = render(
      <Wrap>
        <PianoRoll
          notes={[note]}
          pixelsPerBeat={80}
          noteHeight={20}
          lowestPitch={21}
          highestPitch={108}
          snap="1/4"
          onNoteMove={onNoteMove}
        />
      </Wrap>,
    )
    const noteEl = container.querySelector('[data-mol-id="piano-roll-note"]') as HTMLElement
    fireEvent.pointerDown(noteEl, { pointerId: 7, button: 0, clientX: 0, clientY: 0 })
    // Move +20px vertically → one row down → pitch 59.
    fireEvent.pointerMove(window, { pointerId: 7, clientX: 0, clientY: 20 })
    fireEvent.pointerUp(window, { pointerId: 7, clientX: 0, clientY: 20 })
    const last = onNoteMove.mock.calls[onNoteMove.mock.calls.length - 1]
    expect(last[2]).toBe(59)
  })

  it('fires onNoteResize when the right-edge handle is dragged', () => {
    const onNoteResize = vi.fn()
    const note: MidiNote = { id: 'r1', pitch: 60, startBeat: 0, durationBeats: 1 }
    const { container } = render(
      <Wrap>
        <PianoRoll
          notes={[note]}
          pixelsPerBeat={80}
          noteHeight={20}
          snap="1/4"
          onNoteResize={onNoteResize}
        />
      </Wrap>,
    )
    const handle = container.querySelector('[data-mol-id="piano-roll-note-handle"]') as HTMLElement
    fireEvent.pointerDown(handle, { pointerId: 2, button: 0, clientX: 0, clientY: 0 })
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 80, clientY: 0 })
    fireEvent.pointerUp(window, { pointerId: 2, clientX: 80, clientY: 0 })
    expect(onNoteResize).toHaveBeenCalled()
    const last = onNoteResize.mock.calls[onNoteResize.mock.calls.length - 1]
    expect(last[0]).toBe('r1')
    expect(last[1]).toBe(2)
  })

  it('right-clicking a note fires onNoteDelete', () => {
    const onNoteDelete = vi.fn()
    const note: MidiNote = { id: 'd1', pitch: 60, startBeat: 0, durationBeats: 1 }
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[note]} onNoteDelete={onNoteDelete} />
      </Wrap>,
    )
    const noteEl = container.querySelector('[data-mol-id="piano-roll-note"]') as HTMLElement
    fireEvent.contextMenu(noteEl)
    expect(onNoteDelete).toHaveBeenCalledWith('d1')
  })

  it('renders bar lines every 4 beats on the time grid', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]} pixelsPerBeat={40} beatsCount={16} />
      </Wrap>,
    )
    const bars = container.querySelectorAll('[data-mol-id="piano-roll-beat-line"][data-bar="true"]')
    // 16 beats → bar lines at 0, 4, 8, 12, 16 → 5 lines.
    expect(bars.length).toBe(5)
  })

  it('exposes aria labels via i18n with English fallbacks', () => {
    const { container, getByRole } = render(
      <Wrap>
        <PianoRoll notes={[]} />
      </Wrap>,
    )
    const region = getByRole('region')
    expect(region.getAttribute('aria-label')).toBe('Piano roll')
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]')
    expect(grid?.getAttribute('aria-label')).toBe('Note grid')
    const keys = container.querySelector('[data-mol-id="piano-roll-keys"]')
    expect(keys?.getAttribute('aria-label')).toBe('Piano keys')
  })

  it('describes the grid keyboard interface via aria-describedby', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]} />
      </Wrap>,
    )
    // The grid is a free two-dimensional surface, so it is an application,
    // not a grid: it holds no rows of gridcells.
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]') as HTMLElement
    expect(grid.getAttribute('role')).toBe('application')
    // Its keyboard interface is described by a visually hidden element the
    // aria-describedby attribute resolves to.
    const describedBy = grid.getAttribute('aria-describedby')
    expect(describedBy).toBeTruthy()
    const help = document.getElementById(describedBy as string)
    expect(help).not.toBeNull()
    expect(help?.getAttribute('class')).toContain('srOnly')
    // The description names exactly the keys the grid's keydown handler
    // handles — the arrow keys move the cell cursor, Enter or Space paints.
    expect(help?.textContent).toContain('arrow keys')
    expect(help?.textContent).toContain('Enter')
    expect(help?.textContent).toContain('Space')
  })

  it('ignores arrow, Enter and Space keys when a modifier key is held', () => {
    const onNoteAdd = vi.fn()
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]} lowestPitch={60} highestPitch={72} onNoteAdd={onNoteAdd} />
      </Wrap>,
    )
    const grid = container.querySelector('[data-mol-id="piano-roll-grid"]') as HTMLElement
    for (const init of [
      { key: 'ArrowLeft', altKey: true },
      { key: 'ArrowRight', metaKey: true },
      { key: 'Enter', ctrlKey: true },
      { key: ' ', metaKey: true },
    ]) {
      const event = new KeyboardEvent('keydown', { ...init, bubbles: true, cancelable: true })
      grid.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
    }
    expect(onNoteAdd).not.toHaveBeenCalled()
  })

  it('merges className onto the root element', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]} className="pr-custom" />
      </Wrap>,
    )
    const root = container.querySelector('[data-mol-id="piano-roll"]')
    expect(root?.className.split(' ')).toContain('pr-custom')
  })

  it('renders children when provided', () => {
    const { container } = render(
      <Wrap>
        <PianoRoll notes={[]}>
          <div data-child="playhead">Playhead</div>
        </PianoRoll>
      </Wrap>,
    )
    expect(container.querySelector('[data-child="playhead"]')?.textContent).toBe('Playhead')
  })
})
