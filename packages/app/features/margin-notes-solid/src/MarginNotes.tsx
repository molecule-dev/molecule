/**
 * Solid margin-notes reading layout — the counterpart of
 * `@molecule/app-margin-notes-react`'s `MarginNotes`, with the same props
 * (React names), the same ClassMap tokens, the same i18n keys and the same DOM
 * for the same input.
 *
 * @module
 */

import type { JSX } from 'solid-js'
import {
  type Component,
  createEffect,
  createMemo,
  createSignal,
  For,
  on,
  onCleanup,
  Show,
  splitProps,
} from 'solid-js'

import { reactStyleText } from '@molecule/app-inline-style-dom'
import { useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'
import { Icon, Switch, webHover } from '@molecule/app-ui-solid'

import { buildRows, defaultShownKinds } from './rows.js'
import type { MarginNote, MarginNoteKind, MarginNotesProps } from './types.js'

/** Where a phone reader's "current section" is read: this fraction down the viewport. */
const READING_LINE = 0.35

/** Where a note is shown: the desktop notes column, or the phone bar's panel. */
type NotePlacement = 'gutter' | 'panel'

/** Where a switch group is shown: above the text, or in the phone bar. */
type SwitchPlacement = 'side' | 'bar'

/**
 * A node value as Solid renders it: JSX content, or a function returning it.
 *
 * @param value - The node value.
 * @returns The JSX content.
 */
const rendered = (value: JSX.Element | (() => JSX.Element)): JSX.Element =>
  typeof value === 'function' ? value() : value

/**
 * Long-form text with notes beside each paragraph.
 *
 * Desktop: a prose column and, to its right, a narrower notes column; each
 * note lines up with the block(s) it belongs to and appears once. Phone: the
 * notes column disappears and a bar fixed to the bottom shows the notes for
 * the section being read (a noted block's pin button pins its notes, a second
 * press lets go), with the kind switches in the bar. Every default — which
 * kinds show, which surface a width gets — is decided in the first render and
 * by CSS, so server-rendered or prerendered HTML is right before any JavaScript
 * runs.
 *
 * This is the Solid counterpart of `@molecule/app-margin-notes-react`.
 *
 * @param props - See {@link MarginNotesProps}.
 * @returns The rendered layout.
 */
export const MarginNotes: Component<MarginNotesProps> = (props) => {
  const [, rest] = splitProps(props, [
    'blocks',
    'notes',
    'kinds',
    'markLabel',
    'measure',
    'gutterWidth',
    'align',
    'shownKinds',
    'onShownKindsChange',
    'className',
    'style',
    'webStyle',
    'children',
  ])
  const cm = getClassMap()
  const { t } = useTranslation()
  const pinLabel = (): string =>
    t('marginNotes.aria.pin', undefined, { defaultValue: 'Pin the notes for this section' })
  // A named mark is an image named by `markLabel`; an unnamed one is
  // decorative (axe-core rejects an image with no name).
  const markNamed = (): boolean =>
    typeof props.markLabel === 'string' && props.markLabel.trim().length > 0

  const notes = (): MarginNote[] => props.notes ?? []
  const kinds = (): MarginNoteKind[] => props.kinds ?? []

  const rows = createMemo(() => buildRows(props.blocks, notes()))
  const notesById = createMemo(() => new Map(notes().map((n) => [n.id, n])))
  const hasNotes = createMemo(() => rows().some((r) => r.notes.length > 0))

  // Which kinds show. From props in the FIRST render (never an effect), so the
  // prerendered page already has the reader's defaults.
  const [ownShown, setOwnShown] = createSignal<string[]>(defaultShownKinds(kinds()))
  const shown = (): string[] => props.shownKinds ?? ownShown()
  const switchable = createMemo(() => new Set(kinds().map((k) => k.id)))
  const isShown = (note: MarginNote): boolean =>
    !switchable().has(note.kind) || shown().includes(note.kind)
  const setShown = (kind: string, on: boolean): void => {
    const next = on ? [...new Set([...shown(), kind])] : shown().filter((k) => k !== kind)
    if (props.shownKinds === undefined) setOwnShown(next)
    props.onShownKindsChange?.(next)
  }

  // The two-way relationship: a hovered/focused block emphasises its notes; a
  // hovered/focused note tints the blocks it covers.
  const [activeBlock, setActiveBlock] = createSignal<string | null>(null)
  const [activeNote, setActiveNote] = createSignal<string | null>(null)
  const activeBlockNotes = createMemo(() => {
    const id = activeBlock()
    const b = id ? props.blocks.find((x) => x.id === id) : undefined
    return new Set(b?.noteIds ?? [])
  })

  // Phone: the section being read, and a block the reader pinned.
  const firstWithNotes = createMemo(() => rows().find((r) => r.noteIds.length > 0)?.id ?? null)
  const [readingRow, setReadingRow] = createSignal<string | null>(firstWithNotes())
  const [pinnedBlock, setPinnedBlock] = createSignal<string | null>(null)
  const rowRefs = new Map<string, HTMLElement>()
  // Each block registers the element this component rendered for it: two
  // documents on a page can repeat block ids, and a lookup by id in the whole
  // document answers with the first one's.
  const blockRefs = new Map<string, HTMLElement>()
  const gutterRefs = new Map<string, HTMLElement>()
  const noteRefs = new Map<string, HTMLElement>()

  /**
   * Reads the section being read: the last row whose top is at or above the
   * reading line (tracking unnoted rows when real layout exists so scrolling
   * into an unnoted section clears the phone panel).
   */
  const readRow = (): void => {
    if (!hasNotes()) return
    const line = window.innerHeight * READING_LINE
    let hasRealLayout = false
    const rects = new Map<string, DOMRect>()
    for (const row of rows()) {
      const el = rowRefs.get(row.id)
      if (!el) continue
      const r = el.getBoundingClientRect()
      rects.set(row.id, r)
      if (r.top !== 0 || r.height > 0) hasRealLayout = true
    }
    let current: string | null = null
    for (const row of rows()) {
      const r = rects.get(row.id)
      if (!r) continue
      if (r.top > line) break
      if (hasRealLayout || row.noteIds.length > 0) current = row.id
    }
    setReadingRow(current ?? firstWithNotes())
  }

  // A row that opens on a heading (or any block with a top margin) starts its
  // text below the row's top; push the notes down by the same distance so a
  // note lines up with the first line it covers, not the margin above it.
  const hasDirectText = (node: Element): boolean =>
    Array.from(node.childNodes).some(
      (n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0,
    )
  const isIgnoredContentChild = (child: Element, depth = 0): boolean => {
    if (child.getAttribute('aria-hidden') === 'true' || child.hasAttribute('hidden')) return true
    const molId = child.getAttribute('data-mol-id')
    if (molId?.startsWith('margin-notes-mark-') || molId?.startsWith('margin-notes-pin-'))
      return true
    if (child.hasAttribute('data-mn-mark') || child.hasAttribute('data-mn-pin')) return true
    if ('style' in child) {
      const style = (child as HTMLElement).style
      if (
        style?.position === 'absolute' ||
        style?.display === 'none' ||
        style?.visibility === 'hidden'
      ) {
        return true
      }
    }
    const view = child.ownerDocument?.defaultView
    if (view && typeof view.getComputedStyle === 'function') {
      const computed = view.getComputedStyle(child)
      if (computed.display === 'none' || computed.visibility === 'hidden') return true
    }
    if (
      depth < 64 &&
      !hasDirectText(child) &&
      child.children.length > 0 &&
      Array.from(child.children).every((grandChild) => isIgnoredContentChild(grandChild, depth + 1))
    ) {
      return true
    }
    return false
  }
  const firstVisibleContentChild = (container: HTMLElement): HTMLElement | null => {
    for (const node of Array.from(container.childNodes)) {
      if (node.nodeType === 3) {
        if ((node.nodeValue ?? '').trim().length > 0) return null
        continue
      }
      if (node.nodeType === 1 && node instanceof HTMLElement) {
        if (isIgnoredContentChild(node)) continue
        return node
      }
    }
    return null
  }
  const firstContentOf = (root: HTMLElement): HTMLElement => {
    let current = root
    for (let depth = 0; depth < 64; depth++) {
      const next = firstVisibleContentChild(current)
      if (!next) break
      current = next
      const tag = next.tagName.toUpperCase()
      if (tag !== 'DIV' && tag !== 'SPAN') break
    }
    return current
  }

  const parseCssPx = (raw: string | undefined, rootFontSize: number): number | null => {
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

  const isPhoneViewport = (): boolean => {
    if (typeof window === 'undefined') return false
    if (window.innerWidth > 0 && window.innerWidth < 768) return true
    return Boolean(window.matchMedia?.('(max-width: 767px)')?.matches)
  }

  const sameOffsetMap = (a: ReadonlyMap<string, number>, b: ReadonlyMap<string, number>): boolean =>
    a.size === b.size && [...b].every(([id, offset]) => a.get(id) === offset)
  const sameOrderMap = (
    a: ReadonlyMap<string, readonly string[]>,
    b: ReadonlyMap<string, readonly string[]>,
  ): boolean => {
    if (a.size !== b.size) return false
    for (const [id, order] of b) {
      const prev = a.get(id)
      if (!prev || prev.length !== order.length || prev.some((v, idx) => v !== order[idx])) {
        return false
      }
    }
    return true
  }

  const [noteOffsets, setNoteOffsets] = createSignal<Map<string, number>>(new Map())
  const [perNoteOffsets, setPerNoteOffsets] = createSignal<Map<string, number>>(new Map())
  const [noteOrders, setNoteOrders] = createSignal<Map<string, readonly string[]>>(new Map())
  const alignGutter = (): void => {
    const next = new Map<string, number>()
    const nextPerNote = new Map<string, number>()
    const nextOrders = new Map<string, readonly string[]>()

    if (props.align !== 'first-target') {
      for (const row of rows()) {
        if (row.notes.length === 0) continue
        const rowEl = rowRefs.get(row.id)
        const blockEl = blockRefs.get(row.blocks[0].id)
        if (!rowEl || !blockEl) continue
        const first = firstContentOf(blockEl)
        const top = first.getBoundingClientRect().top - rowEl.getBoundingClientRect().top
        const offset = Math.max(0, Math.round(top))
        if (offset) next.set(row.id, offset)
      }
      if (!sameOffsetMap(noteOffsets(), next)) setNoteOffsets(next)
      if (perNoteOffsets().size > 0) setPerNoteOffsets(nextPerNote)
      if (noteOrders().size > 0) setNoteOrders(nextOrders)
      return
    }

    if (isPhoneViewport()) {
      if (noteOffsets().size > 0) setNoteOffsets(next)
      if (perNoteOffsets().size > 0) setPerNoteOffsets(nextPerNote)
      if (noteOrders().size > 0) setNoteOrders(nextOrders)
      return
    }

    const rootFontSize =
      typeof window !== 'undefined' &&
      typeof document !== 'undefined' &&
      typeof window.getComputedStyle === 'function'
        ? parseFloat(window.getComputedStyle(document.documentElement).fontSize) || 16
        : 16

    for (const row of rows()) {
      if (row.notes.length === 0) continue
      const rowEl = rowRefs.get(row.id)
      if (!rowEl) continue

      const visible: Array<{ note: MarginNote; homeIndex: number }> = []
      const hidden: MarginNote[] = []
      row.notes.forEach((note, homeIndex) => {
        if (isShown(note)) visible.push({ note, homeIndex })
        else hidden.push(note)
      })
      if (visible.length === 0) continue

      const rowTop = rowEl.getBoundingClientRect().top
      const gutterEl = gutterRefs.get(row.id)
      const gutterStyle =
        gutterEl && typeof window.getComputedStyle === 'function'
          ? window.getComputedStyle(gutterEl)
          : null
      const cssGap = gutterStyle
        ? (parseCssPx(gutterStyle.rowGap, rootFontSize) ??
          parseCssPx(gutterStyle.gap, rootFontSize))
        : null
      const flexGap = cssGap ?? 0
      const minGap = cssGap !== null && cssGap > 0 ? cssGap : 12

      const measured = visible.map(({ note, homeIndex }) => {
        const targetBlock =
          row.blocks.find((b) => (b.noteIds ?? []).includes(note.id)) ?? row.blocks[0]
        const blockEl = targetBlock ? blockRefs.get(targetBlock.id) : undefined
        const targetEl = blockEl ? firstContentOf(blockEl) : undefined
        const desired = targetEl
          ? Math.max(0, Math.round(targetEl.getBoundingClientRect().top - rowTop))
          : 0
        const noteEl = noteRefs.get(note.id)
        const noteRect = noteEl?.getBoundingClientRect()
        const noteHeight = Math.max(0, Math.round((noteRect?.height || noteEl?.offsetHeight) ?? 0))
        return { note, homeIndex, desired, noteHeight }
      })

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
          if (desired > 0) next.set(row.id, desired)
          prevBottom = desired + noteHeight
        } else {
          const naturalTop = prevBottom + flexGap
          const minTop = prevBottom + minGap
          const placed = Math.max(desired, minTop)
          const extraMargin = Math.max(0, placed - naturalTop)
          if (extraMargin > 0) nextPerNote.set(note.id, extraMargin)
          prevBottom = placed + noteHeight
        }
      }
    }

    if (!sameOffsetMap(noteOffsets(), next)) setNoteOffsets(next)
    if (!sameOffsetMap(perNoteOffsets(), nextPerNote)) setPerNoteOffsets(nextPerNote)
    if (!sameOrderMap(noteOrders(), nextOrders)) setNoteOrders(nextOrders)
  }

  /**
   * Installs the reading-position observer and reads once, exactly as React's
   * `useReadingPosition` does: every scroll in the document is read once per
   * animation frame (a nested scroller's included, so the bar follows the
   * reader inside one), and the frame that follows a resize also realigns the
   * notes, since the viewport's size is what a note was aligned to.
   *
   * @returns What undoes this installation.
   */
  const installObserver = (): (() => void) => {
    if (typeof window === 'undefined') return () => {}
    let frame = 0
    let resized = true
    let cancelled = false
    const read = (): void => {
      frame = 0
      if (resized) {
        resized = false
        if (hasNotes()) alignGutter()
      }
      readRow()
    }
    const schedule = (): void => {
      if (!frame) frame = window.requestAnimationFrame(read)
    }
    const onResize = (): void => {
      resized = true
      schedule()
    }
    read()
    window.addEventListener('scroll', schedule, { capture: true, passive: true })
    window.addEventListener('resize', onResize)
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      void document.fonts.ready.then(() => {
        if (!cancelled) onResize()
      })
    }
    return () => {
      cancelled = true
      window.removeEventListener('scroll', schedule, true)
      window.removeEventListener('resize', onResize)
      if (frame) window.cancelAnimationFrame(frame)
    }
  }
  // React's effect depends on `hasNotes`, `rows`, `firstWithNotes`, `align` and `shown`:
  // a new document or switch toggle re-runs alignment cleanly.
  createEffect(
    on([hasNotes, rows, firstWithNotes, () => props.align, shown], () =>
      onCleanup(installObserver()),
    ),
  )

  // Kinds that reach the panel only through a block's pin (notes about one paragraph).
  const tapOnly = createMemo(
    () =>
      new Set(
        kinds()
          .filter((k) => k.panel === 'tap')
          .map((k) => k.id),
      ),
  )
  const panelNoteIds = createMemo(() => {
    const pinned = pinnedBlock()
    if (pinned) return props.blocks.find((b) => b.id === pinned)?.noteIds ?? []
    const ids = rows().find((r) => r.id === readingRow())?.noteIds ?? []
    // A tap kind follows the reader too once its switch is ON: turning the
    // switch on must show something on a phone, not wait for a pin.
    return ids.filter((id) => {
      const note = notesById().get(id)
      return !!note && (!tapOnly().has(note.kind) || isShown(note))
    })
  })
  // A pinned block's tap-kind notes show whatever their switch says: on a phone
  // the pin is the only way to reach a note about one paragraph (a prompt that
  // defaults off). Follow-kind notes keep obeying their switch.
  const inPanel = (note: MarginNote): boolean =>
    isShown(note) || (pinnedBlock() !== null && tapOnly().has(note.kind))
  const panelNotes = createMemo(() =>
    panelNoteIds()
      .map((id) => notesById().get(id))
      .filter((n): n is MarginNote => !!n && inPanel(n)),
  )

  /**
   * The kind switches, in the panel above the text or in the phone bar.
   *
   * @param placement - Where the group is rendered.
   * @returns The group, or nothing when the document has no kinds.
   */
  const switches = (placement: SwitchPlacement): JSX.Element => (
    <Show when={kinds().length > 0}>
      <div
        role="group"
        aria-label={t('marginNotes.aria.toggles', undefined, {
          defaultValue: 'Show or hide notes',
        })}
        class={cm.flex({ direction: 'row', wrap: 'wrap', gap: 'md', align: 'center' })}
        data-mol-id={`margin-notes-switches-${placement}`}
      >
        <For each={kinds()}>
          {(kind) => (
            <Switch
              label={kind.label}
              checked={shown().includes(kind.id)}
              onChange={({ target }) => {
                if (target && 'checked' in target && typeof target.checked === 'boolean') {
                  setShown(kind.id, target.checked)
                }
              }}
              data-mol-id={`margin-notes-switch-${placement}-${kind.id}`}
            />
          )}
        </For>
      </div>
    </Show>
  )

  /**
   * One note, in the notes column or the phone panel.
   *
   * @param note - The note.
   * @param where - Which surface renders it.
   * @returns The note element.
   */
  const noteView = (note: MarginNote, where: NotePlacement): JSX.Element => {
    const emphasised = (): boolean => activeBlockNotes().has(note.id) || activeNote() === note.id
    const perNoteOffset = (): number | undefined =>
      where === 'gutter' ? perNoteOffsets().get(note.id) : undefined
    const onEnter = (): void => {
      setActiveNote(note.id)
    }
    const onLeave = (): void => {
      setActiveNote(null)
    }
    if (where === 'gutter') onCleanup(() => noteRefs.delete(note.id))
    return (
      <aside
        hidden={where === 'panel' ? !inPanel(note) : !isShown(note)}
        tabindex={where === 'gutter' ? 0 : -1}
        data-note-kind={note.kind}
        data-note-emphasis={emphasised() ? 'true' : undefined}
        data-mol-id={`margin-note-${where}-${note.id}`}
        style={
          perNoteOffset() !== undefined
            ? reactStyleText({ marginTop: perNoteOffset() }, ' ')
            : undefined
        }
        ref={(host) => {
          if (where === 'gutter') {
            noteRefs.set(note.id, host)
            webHover(host, () => ({ onEnter, onLeave }))
          }
        }}
        onFocusIn={where === 'gutter' ? onEnter : undefined}
        onFocusOut={where === 'gutter' ? onLeave : undefined}
        class={cm.cn(
          cm.sp('p', 3),
          cm.textSize('sm'),
          cm.textMuted,
          emphasised() && cm.bgPrimarySubtle,
          emphasised() && cm.shadowLifted,
        )}
      >
        {rendered(note.content)}
      </aside>
    )
  }

  const orderedGutterNotes = (row: ReturnType<typeof rows>[number]): MarginNote[] => {
    const order = noteOrders().get(row.id)
    if (!order || order.length === 0) return row.notes
    const byId = new Map(row.notes.map((n) => [n.id, n]))
    const ordered: MarginNote[] = []
    const seen = new Set<string>()
    for (const id of order) {
      const found = byId.get(id)
      if (found && !seen.has(id)) {
        seen.add(id)
        ordered.push(found)
      }
    }
    for (const note of row.notes) {
      if (!seen.has(note.id)) ordered.push(note)
    }
    return ordered
  }

  /**
   * The outer wrapper's inline style: React's `containerStyle`, which takes
   * the element's `webStyle` too (the web-only paint, after `style`, whose
   * `coverImage` is painted as the React element paints it).
   *
   * @returns The `style` attribute text.
   */
  const containerStyle = (): string | undefined =>
    reactStyleText(
      {
        ...props.style,
        ...props.webStyle,
        maxWidth: hasNotes()
          ? `calc(${props.measure ?? '38rem'} + ${props.gutterWidth ?? '18rem'} + 2rem)`
          : (props.measure ?? '38rem'),
      },
      ' ',
    )

  return (
    <div
      {...rest}
      class={cm.cn(cm.mxAuto, cm.w('full'), props.className)}
      style={containerStyle()}
      data-mol-id="margin-notes"
      data-has-notes={hasNotes() ? 'true' : 'false'}
      data-align={props.align === 'first-target' ? 'first-target' : undefined}
    >
      <Show when={hasNotes() && kinds().length > 0}>
        <div class={cm.cn(cm.hiddenBelow('md'), cm.sp('mb', 6))}>{switches('side')}</div>
      </Show>
      <div class={cm.cn(cm.textSize('xl'), cm.stack(0))}>
        <For each={rows()}>
          {(row) => {
            onCleanup(() => rowRefs.delete(row.id))
            return (
              <div
                ref={(el) => rowRefs.set(row.id, el)}
                class={cm.flex({ direction: 'row', align: 'start', gap: 'xl' })}
                data-mol-id={`margin-notes-row-${row.id}`}
              >
                <div
                  class={cm.flex1}
                  style={reactStyleText({ maxWidth: props.measure ?? '38rem', minWidth: 0 }, ' ')}
                >
                  <For each={row.blocks}>
                    {(block) => {
                      const ids = block.noteIds ?? []
                      const interactive = ids.length > 0
                      const tinted = (): boolean => !!activeNote() && ids.includes(activeNote()!)
                      const togglePin = (): void => {
                        setPinnedBlock((p) => (p === block.id ? null : block.id))
                      }
                      const onBlockClick = (event: MouseEvent): void => {
                        const target =
                          typeof Element !== 'undefined' && event.target instanceof Element
                            ? event.target
                            : null
                        if (target?.closest('a, button, input, select, textarea, label, summary'))
                          return
                        if (typeof window !== 'undefined') {
                          if (window.getSelection?.()?.toString()) return
                          if (window.matchMedia?.('(min-width: 768px)')?.matches) return
                        }
                        togglePin()
                      }
                      const enter = (): void => {
                        setActiveBlock(block.id)
                      }
                      const leave = (): void => {
                        setActiveBlock(null)
                      }
                      onCleanup(() => blockRefs.delete(block.id))
                      return (
                        <div
                          ref={(host) => {
                            blockRefs.set(block.id, host)
                            if (interactive)
                              webHover(host, () => ({ onEnter: enter, onLeave: leave }))
                          }}
                          id={block.id}
                          data-mol-id={`margin-notes-block-${block.id}`}
                          data-block-marked={block.marked ? 'true' : undefined}
                          data-block-pinned={pinnedBlock() === block.id ? 'true' : undefined}
                          onClick={interactive ? onBlockClick : undefined}
                          onFocusIn={interactive ? enter : undefined}
                          onFocusOut={interactive ? leave : undefined}
                          class={cm.cn(cm.position('relative'), tinted() && cm.bgPrimarySubtle)}
                        >
                          <Show when={block.marked}>
                            <span
                              role={markNamed() ? 'img' : undefined}
                              aria-label={markNamed() ? props.markLabel : undefined}
                              aria-hidden={markNamed() ? undefined : 'true'}
                              data-mol-id={`margin-notes-mark-${block.id}`}
                              class={cm.cn(
                                cm.position('absolute'),
                                cm.roundedFull,
                                cm.bgPrimary,
                                cm.hiddenBelow('md'),
                              )}
                              style={reactStyleText(
                                {
                                  left: '-0.9rem',
                                  top: '0.75em',
                                  width: '6px',
                                  height: '6px',
                                },
                                ' ',
                              )}
                            />
                          </Show>
                          {rendered(block.content)}
                          <Show when={interactive}>
                            <div class={cm.cn(cm.hiddenFrom('md'), cm.flex({ justify: 'end' }))}>
                              <button
                                type="button"
                                aria-pressed={pinnedBlock() === block.id ? 'true' : 'false'}
                                aria-label={pinLabel()}
                                data-mol-id={`margin-notes-pin-${block.id}`}
                                onClick={togglePin}
                                class={cm.button({ variant: 'ghost', size: 'sm' })}
                              >
                                <Icon name="pin" size={16} aria-hidden="true" />
                              </button>
                            </div>
                          </Show>
                        </div>
                      )
                    }}
                  </For>
                </div>
                <Show when={hasNotes()}>
                  <div
                    ref={(el) => {
                      gutterRefs.set(row.id, el)
                      onCleanup(() => gutterRefs.delete(row.id))
                    }}
                    class={cm.cn(cm.hiddenBelow('md'), cm.stack(3))}
                    style={reactStyleText(
                      {
                        width: props.gutterWidth ?? '18rem',
                        flexShrink: 0,
                        marginTop: noteOffsets().get(row.id),
                      },
                      ' ',
                    )}
                    aria-label={t('marginNotes.aria.notes', undefined, { defaultValue: 'Notes' })}
                    role="complementary"
                  >
                    <For each={orderedGutterNotes(row)}>{(note) => noteView(note, 'gutter')}</For>
                  </div>
                </Show>
              </div>
            )
          }}
        </For>
      </div>
      {props.children}
      <Show when={hasNotes()}>
        {/* Room for the phone bar, so it never covers the last paragraph. */}
        <div
          class={cm.hiddenFrom('md')}
          style={reactStyleText({ height: '14rem' }, ' ')}
          aria-hidden="true"
        />
        <div
          class={cm.cn(
            cm.hiddenFrom('md'),
            cm.position('fixed'),
            cm.surface,
            cm.borderT,
            cm.shadowLifted,
            cm.sp('p', 3),
            cm.stack(2),
          )}
          style={reactStyleText({ left: 0, right: 0, bottom: 0, zIndex: 20 }, ' ')}
          data-mol-id="margin-notes-bar"
        >
          <div
            role="region"
            aria-live="polite"
            aria-label={t('marginNotes.aria.panel', undefined, {
              defaultValue: 'Notes for this section',
            })}
            style={reactStyleText({ maxHeight: '40vh', overflowY: 'auto' }, ' ')}
            data-mol-id="margin-notes-panel"
          >
            <For each={panelNotes()}>{(note) => noteView(note, 'panel')}</For>
            <Show when={pinnedBlock()}>
              <button
                type="button"
                onClick={() => {
                  setPinnedBlock(null)
                }}
                class={cm.cn(cm.button({ variant: 'ghost', size: 'sm' }), cm.touchTarget)}
                data-mol-id="margin-notes-dismiss"
              >
                {t('marginNotes.dismiss', undefined, { defaultValue: 'Hide notes' })}
              </button>
            </Show>
          </div>
          {switches('bar')}
        </div>
      </Show>
    </div>
  )
}
