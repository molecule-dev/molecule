/**
 * Measurements for the gutter and the reading line of the phone panel.
 *
 * @module
 */

import { type RefObject, useCallback, useRef, useState } from 'react'

import type { ElementHandle, ElementViewport } from '@molecule/app-ui'
import {
  measureElement,
  observeElementViewport,
  useElementLayoutEffect,
} from '@molecule/app-ui-react/elements'

import type { MarginNote, MarginNotesRow } from './types.js'

/** The reading line is this fraction down the visible prose viewport. */
const READING_LINE = 0.35

/** Parse a non-negative CSS pixel or rem length token into pixels. */
function parseCssPx(raw: string | undefined, rootFontSize: number): number | null {
  const token = (raw ?? '').trim().split(/\s+/)[0] ?? ''
  if (!token || token === 'normal') return null
  if (token === '0') return 0
  if (token.endsWith('px')) {
    const n = parseFloat(token)
    return Number.isFinite(n) && n >= 0 ? n : null
  }
  if (token.endsWith('rem')) {
    const n = parseFloat(token)
    return Number.isFinite(n) && n >= 0 ? n * rootFontSize : null
  }
  return null
}

/** Whether the current browser viewport is narrower than the desktop `md` breakpoint (`768px`). */
function isPhoneViewport(): boolean {
  if (typeof window === 'undefined') return false
  if (window.innerWidth > 0 && window.innerWidth < 768) return true
  return Boolean(window.matchMedia?.('(max-width: 767px)')?.matches)
}

/** Shallow equality for numeric offset maps. */
function sameOffsetMap(a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean {
  return a.size === b.size && [...b].every(([id, offset]) => a.get(id) === offset)
}

/** Shallow equality for per-row note ordering maps. */
function sameOrderMap(
  a: ReadonlyMap<string, readonly string[]>,
  b: ReadonlyMap<string, readonly string[]>,
): boolean {
  if (a.size !== b.size) return false
  for (const [id, order] of b) {
    const prev = a.get(id)
    if (!prev || prev.length !== order.length || prev.some((v, idx) => v !== order[idx])) {
      return false
    }
  }
  return true
}

interface ReadingPosition {
  rootRef: RefObject<ElementHandle | null>
  rowRefs: RefObject<Map<string, ElementHandle>>
  blockRefs: RefObject<Map<string, ElementHandle>>
  gutterRefs: RefObject<Map<string, ElementHandle>>
  noteRefs: RefObject<Map<string, ElementHandle>>
  deviceHeight: number | undefined
  readingRow: string | null
  noteOffsets: ReadonlyMap<string, number>
  perNoteOffsets: ReadonlyMap<string, number>
  noteOrders: ReadonlyMap<string, readonly string[]>
  onScroll: () => void
}

/**
 * Registers each document's own boxes and samples them in the renderer's window coordinates.
 *
 * @param rows - The ordered rows of this document.
 * @param hasNotes - Whether there are notes to measure or follow.
 * @param align - Desktop gutter alignment strategy (`'row'` or `'first-target'`).
 * @param isShown - Whether a note is currently visible in the gutter.
 * @returns Registered refs, viewport information and the notes' alignment.
 */
export function useReadingPosition(
  rows: MarginNotesRow[],
  hasNotes: boolean,
  align: 'row' | 'first-target' = 'row',
  isShown: (note: MarginNote) => boolean = () => true,
): ReadingPosition {
  const firstWithNotes = rows.find((row) => row.noteIds.length > 0)?.id ?? null
  const [readingRow, setReadingRow] = useState(firstWithNotes)
  const [noteOffsets, setNoteOffsets] = useState(new Map<string, number>())
  const [perNoteOffsets, setPerNoteOffsets] = useState(new Map<string, number>())
  const [noteOrders, setNoteOrders] = useState(new Map<string, readonly string[]>())
  const [deviceHeight, setDeviceHeight] = useState<number>()
  const viewportRef = useRef<ElementViewport>(undefined)
  const rootRef = useRef<ElementHandle>(null)
  const rowRefs = useRef(new Map<string, ElementHandle>())
  const blockRefs = useRef(new Map<string, ElementHandle>())
  const gutterRefs = useRef(new Map<string, ElementHandle>())
  const noteRefs = useRef(new Map<string, ElementHandle>())
  const readingSample = useRef(0)

  const onScroll = useCallback((): void => {
    const viewport = viewportRef.current
    if (!hasNotes || !viewport) return
    const sample = ++readingSample.current
    const boxes = rows.flatMap((row) => {
      const box = rowRefs.current.get(row.id)
      return box ? [{ id: row.id, hasNotes: row.noteIds.length > 0, box }] : []
    })
    const read = (line: number): void => {
      const measured = new Map<string, { y: number; height: number }>()
      let pending = boxes.length
      const finish = (): void => {
        if (sample !== readingSample.current) return
        // In un-laid-out environments (jsdom) every box reports { y: 0, height: 0 };
        // only track empty-note rows when real layout exists so scrolling into an
        // unnoted section clears the phone panel without breaking headless snapshots.
        const hasLayout = [...measured.values()].some((m) => m.y !== 0 || m.height > 0)
        let current: string | null = hasLayout ? (rows[0]?.id ?? null) : firstWithNotes
        for (const { id, hasNotes: rowHasNotes } of boxes) {
          if (!hasLayout && !rowHasNotes) continue
          const box = measured.get(id)
          if (!box || box.y > line) break
          current = id
        }
        setReadingRow(current)
      }
      if (pending === 0) finish()
      for (const { id, box } of boxes) {
        measureElement(box, ({ y, height }) => {
          measured.set(id, { y, height })
          if (--pending === 0) finish()
        })
      }
    }
    if (viewport.scrollOwner === 'document') read(viewport.height * READING_LINE)
    else if (rootRef.current) {
      // The reading line stays put as the notes bar takes more or less space.
      measureElement(rootRef.current, ({ y, height }) => {
        if (sample === readingSample.current) read(y + height * READING_LINE)
      })
    }
  }, [firstWithNotes, hasNotes, rows])

  const alignGutter = useCallback((): void => {
    const offsets = new Map<string, number>()
    const nextPerNoteOffsets = new Map<string, number>()
    const nextOrders = new Map<string, readonly string[]>()

    if (align !== 'first-target') {
      for (const row of rows) {
        if (row.notes.length === 0) continue
        const frame = rowRefs.current.get(row.id)
        const block = blockRefs.current.get(row.blocks[0].id)
        if (!frame || !block) continue
        measureElement(frame, (rowBox) => {
          measureElement(
            block,
            (blockBox) => {
              const offset = Math.max(0, Math.round(blockBox.y - rowBox.y))
              if (offset) offsets.set(row.id, offset)
            },
            'content-start',
          )
        })
      }
      setNoteOffsets((previous) => (sameOffsetMap(previous, offsets) ? previous : offsets))
      setPerNoteOffsets((previous) => (previous.size === 0 ? previous : nextPerNoteOffsets))
      setNoteOrders((previous) => (previous.size === 0 ? previous : nextOrders))
      return
    }

    if (isPhoneViewport()) {
      setNoteOffsets((previous) => (previous.size === 0 ? previous : offsets))
      setPerNoteOffsets((previous) => (previous.size === 0 ? previous : nextPerNoteOffsets))
      setNoteOrders((previous) => (previous.size === 0 ? previous : nextOrders))
      return
    }

    const rootFontSize =
      typeof window !== 'undefined' &&
      typeof document !== 'undefined' &&
      typeof window.getComputedStyle === 'function'
        ? parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16
        : 16

    for (const row of rows) {
      if (row.notes.length === 0) continue
      const frame = rowRefs.current.get(row.id)
      if (!frame) continue

      const visible: Array<{ note: MarginNote; homeIndex: number }> = []
      const hidden: MarginNote[] = []
      row.notes.forEach((note, homeIndex) => {
        if (isShown(note)) visible.push({ note, homeIndex })
        else hidden.push(note)
      })
      if (visible.length === 0) continue

      let rowTop = 0
      measureElement(frame, (rowBox) => {
        rowTop = rowBox.y
      })

      const gutterHandle = gutterRefs.current.get(row.id)
      const gutterStyle =
        typeof HTMLElement !== 'undefined' &&
        gutterHandle instanceof HTMLElement &&
        typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(gutterHandle)
          : null
      const cssGap = gutterStyle
        ? (parseCssPx(gutterStyle.rowGap, rootFontSize) ??
          parseCssPx(gutterStyle.gap, rootFontSize))
        : null
      const flexGap = cssGap ?? 0
      const minGap = cssGap !== null && cssGap > 0 ? cssGap : 12

      const measured = visible.map(({ note, homeIndex }) => {
        const targetBlockModel =
          row.blocks.find((b) => (b.noteIds ?? []).includes(note.id)) ?? row.blocks[0]
        const targetHandle = targetBlockModel
          ? blockRefs.current.get(targetBlockModel.id)
          : undefined
        let desired = 0
        if (targetHandle) {
          measureElement(
            targetHandle,
            (blockBox) => {
              desired = Math.max(0, Math.round(blockBox.y - rowTop))
            },
            'content-start',
          )
        }
        const noteHandle = noteRefs.current.get(note.id)
        let noteHeight = 0
        if (noteHandle) {
          measureElement(noteHandle, (noteBox) => {
            const fallbackHeight =
              typeof HTMLElement !== 'undefined' && noteHandle instanceof HTMLElement
                ? noteHandle.offsetHeight
                : 0
            noteHeight = Math.max(0, Math.round(noteBox.height || fallbackHeight || 0))
          })
        }
        return { note, homeIndex, desired, noteHeight }
      })

      // Stably sort visible notes by measured first-target vertical top position
      // (preserving home order as tie-breaker) before collision-aware stacking.
      measured.sort((a, b) => a.desired - b.desired || a.homeIndex - b.homeIndex)
      if (measured.some((entry, idx) => entry.note.id !== visible[idx]!.note.id)) {
        nextOrders.set(row.id, [
          ...measured.map((entry) => entry.note.id),
          ...hidden.map((n) => n.id),
        ])
      }

      let prevBottom: number | null = null
      for (const { note, desired, noteHeight } of measured) {
        if (prevBottom === null) {
          if (desired > 0) offsets.set(row.id, desired)
          prevBottom = desired + noteHeight
        } else {
          const naturalTop = prevBottom + flexGap
          const minTop = prevBottom + minGap
          const placed = Math.max(desired, minTop)
          const extraMargin = Math.max(0, placed - naturalTop)
          if (extraMargin > 0) nextPerNoteOffsets.set(note.id, extraMargin)
          prevBottom = placed + noteHeight
        }
      }
    }

    setNoteOffsets((previous) => (sameOffsetMap(previous, offsets) ? previous : offsets))
    setPerNoteOffsets((previous) =>
      sameOffsetMap(previous, nextPerNoteOffsets) ? previous : nextPerNoteOffsets,
    )
    setNoteOrders((previous) => (sameOrderMap(previous, nextOrders) ? previous : nextOrders))
  }, [align, isShown, rows])

  useElementLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    let active = true
    const stop = observeElementViewport(
      root,
      (next, resized) => {
        viewportRef.current = next
        if (resized) {
          setDeviceHeight(next.scrollOwner === 'element' ? next.height : undefined)
          // A device lays the block and gutter out at the same row start. On web a
          // heading can sit below that start because its top margin collapses.
          if (hasNotes && next.scrollOwner === 'document') alignGutter()
        }
        onScroll()
      },
      align === 'first-target',
    )
    if (hasNotes && typeof document !== 'undefined') {
      const fontsReady = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts
        ?.ready
      fontsReady?.then(
        () => {
          if (active && viewportRef.current?.scrollOwner === 'document') alignGutter()
        },
        (_error: unknown) => {
          /* Font loading failure is non-fatal; gutter stays aligned to fallback metrics. */
        },
      )
    }
    return () => {
      active = false
      readingSample.current++
      stop()
    }
  }, [align, alignGutter, hasNotes, onScroll])

  useElementLayoutEffect(() => {
    if (deviceHeight !== undefined) {
      onScroll()
      if (align === 'first-target') {
        setNoteOffsets((previous) => (previous.size === 0 ? previous : new Map()))
        setPerNoteOffsets((previous) => (previous.size === 0 ? previous : new Map()))
        setNoteOrders((previous) => (previous.size === 0 ? previous : new Map()))
      }
    }
  }, [align, deviceHeight, onScroll])

  return {
    rootRef,
    rowRefs,
    blockRefs,
    gutterRefs,
    noteRefs,
    deviceHeight,
    readingRow,
    noteOffsets,
    perNoteOffsets,
    noteOrders,
    onScroll,
  }
}
