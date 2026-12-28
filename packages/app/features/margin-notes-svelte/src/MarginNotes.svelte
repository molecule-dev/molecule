<!--
  MarginNotes: the Svelte counterpart of `@molecule/app-margin-notes-react`'s
  `MarginNotes` — long-form text with notes beside each paragraph. Desktop: a
  prose column and a narrower notes column; each note lines up with the block(s)
  it belongs to and appears once. Phone: a bar fixed to the bottom shows the
  notes for the section being read, with the kind switches in it. Same props
  (React names), same ClassMap tokens, same i18n keys, same DOM for the same
  input.
-->
<script lang="ts">
  import { reactStyleText } from '@molecule/app-inline-style-dom'
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Icon, Switch, webHover } from '@molecule/app-ui-svelte'

  import { buildRows, defaultShownKinds } from './rows.js'
  import type { MarginNote, MarginNotesProps } from './types.js'

  /** Where a phone reader's "current section" is read: this fraction down the viewport. */
  const READING_LINE = 0.35

  let {
    blocks,
    notes = [],
    kinds = [],
    markLabel,
    measure = '38rem',
    gutterWidth = '18rem',
    align = 'row',
    shownKinds,
    onShownKindsChange,
    className,
    style,
    webStyle,
    children,
    ...rest
  }: MarginNotesProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()

  // Every `t(…)` runs inside a `$derived` or the markup: it reads the i18n
  // version under the hood, so a locale switch re-renders it the way React's
  // render-time `t` calls re-run on a re-render.
  const pinLabel = $derived(
    t('marginNotes.aria.pin', undefined, { defaultValue: 'Pin the notes for this section' }),
  )
  // A named mark is an image named by `markLabel`; an unnamed one is
  // decorative (axe-core rejects an image with no name).
  const markNamed = $derived(typeof markLabel === 'string' && markLabel.trim().length > 0)
  const togglesLabel = $derived(
    t('marginNotes.aria.toggles', undefined, { defaultValue: 'Show or hide notes' }),
  )
  const notesLabel = $derived(t('marginNotes.aria.notes', undefined, { defaultValue: 'Notes' }))
  const panelLabel = $derived(
    t('marginNotes.aria.panel', undefined, { defaultValue: 'Notes for this section' }),
  )
  const dismissLabel = $derived(t('marginNotes.dismiss', undefined, { defaultValue: 'Hide notes' }))

  const rows = $derived(buildRows(blocks, notes))
  const notesById = $derived(new Map(notes.map((n) => [n.id, n])))
  const hasNotes = $derived(rows.some((r) => r.notes.length > 0))

  // Which kinds show. From props in the FIRST render (never an effect), so the
  // prerendered page already has the reader's defaults.
  // svelte-ignore state_referenced_locally
  let ownShown = $state<string[]>(defaultShownKinds(kinds))
  const shown = $derived(shownKinds ?? ownShown)
  const switchable = $derived(new Set(kinds.map((k) => k.id)))
  const isShown = (note: MarginNote): boolean =>
    !switchable.has(note.kind) || shown.includes(note.kind)
  const setShown = (kind: string, on: boolean): void => {
    const next = on ? [...new Set([...shown, kind])] : shown.filter((k) => k !== kind)
    if (shownKinds === undefined) ownShown = next
    onShownKindsChange?.(next)
  }

  // The two-way relationship: a hovered/focused block emphasises its notes; a
  // hovered/focused note tints the blocks it covers.
  let activeBlock = $state<string | null>(null)
  let activeNote = $state<string | null>(null)
  const activeBlockNotes = $derived(
    new Set((activeBlock ? blocks.find((x) => x.id === activeBlock) : undefined)?.noteIds ?? []),
  )

  // Phone: the section being read, and a block the reader pinned.
  const firstWithNotes = $derived(rows.find((r) => r.noteIds.length > 0)?.id ?? null)
  // svelte-ignore state_referenced_locally
  let readingRow = $state<string | null>(firstWithNotes)
  let pinnedBlock = $state<string | null>(null)
  /**
   * Creates a null-prototype dictionary immune to Object.prototype key collisions
   * (such as block or note ids named `'constructor'` or `'toString'`).
   *
   * @returns A null-prototype record.
   */
  function nullRecord<T>(): Record<string, T> {
    return Object.create(null) as Record<string, T>
  }

  /**
   * Safely reads an own key from a record without consulting Object.prototype.
   *
   * @param record - The lookup record.
   * @param key - The key to read.
   * @returns The own value, or undefined.
   */
  function ownGet<T>(record: Record<string, T>, key: string): T | undefined {
    return Object.hasOwn(record, key) ? record[key] : undefined
  }

  const rowRefs: Record<string, HTMLElement> = nullRecord()
  // Each block registers the element this component rendered for it: two
  // documents on a page can repeat block ids, and a lookup by id in the whole
  // document answers with the first one's.
  const blockRefs: Record<string, HTMLElement> = nullRecord()
  const gutterRefs: Record<string, HTMLElement> = nullRecord()
  const noteRefs: Record<string, HTMLElement> = nullRecord()

  /**
   * Tracks a row element for measurement, and drops it when the row goes.
   *
   * @param node - The row element.
   * @param id - The row's id.
   * @returns The action's lifecycle hooks.
   */
  function trackRow(node: HTMLElement, id: string): { destroy: () => void } {
    rowRefs[id] = node
    return { destroy: () => delete rowRefs[id] }
  }

  /**
   * Tracks a block element for measurement, and drops it when the block goes.
   *
   * @param node - The block element.
   * @param id - The block's id.
   * @returns The action's lifecycle hooks.
   */
  function trackBlock(node: HTMLElement, id: string): { destroy: () => void } {
    blockRefs[id] = node
    return { destroy: () => delete blockRefs[id] }
  }

  /**
   * Tracks a gutter element for gap measurement, and drops it when the row goes.
   *
   * @param node - The gutter element.
   * @param id - The row's id.
   * @returns The action's lifecycle hooks.
   */
  function trackGutter(node: HTMLElement, id: string): { destroy: () => void } {
    gutterRefs[id] = node
    return { destroy: () => delete gutterRefs[id] }
  }

  /**
   * Tracks a gutter note element for height measurement, and drops it when the note goes.
   *
   * @param node - The note element.
   * @param id - The note's id (only set for gutter notes).
   * @returns The action's lifecycle hooks.
   */
  function trackNote(node: HTMLElement, id: string | undefined): { destroy: () => void } {
    if (id) noteRefs[id] = node
    return {
      destroy: () => {
        if (id) delete noteRefs[id]
      },
    }
  }

  /**
   * Reads the section being read: the last row whose top is at or above the
   * reading line (tracking unnoted rows when real layout exists so scrolling
   * into an unnoted section clears the phone panel).
   */
  function readRow(): void {
    if (!hasNotes) return
    const line = window.innerHeight * READING_LINE
    let hasRealLayout = false
    const rects: Record<string, DOMRect> = nullRecord()
    for (const row of rows) {
      const el = ownGet(rowRefs, row.id)
      if (!el) continue
      const r = el.getBoundingClientRect()
      rects[row.id] = r
      if (r.top !== 0 || r.height > 0) hasRealLayout = true
    }
    let current: string | null = null
    for (const row of rows) {
      const r = ownGet(rects, row.id)
      if (!r) continue
      if (r.top > line) break
      if (hasRealLayout || row.noteIds.length > 0) current = row.id
    }
    readingRow = current ?? firstWithNotes
  }

  /**
   * Toggles a block's pin when tapped directly on a phone, ignoring clicks on
   * inner interactive elements, active text selections, and desktop viewports.
   *
   * @param blockId - The block id.
   * @param event - The click event.
   */
  function onBlockClick(blockId: string, event: MouseEvent): void {
    const target =
      typeof Element !== 'undefined' && event.target instanceof Element ? event.target : null
    if (target?.closest('a, button, input, select, textarea, label, summary')) return
    if (typeof window !== 'undefined') {
      if (window.getSelection?.()?.toString()) return
      if (window.matchMedia?.('(min-width: 768px)')?.matches) return
    }
    pinnedBlock = pinnedBlock === blockId ? null : blockId
  }

  // A row that opens on a heading (or any block with a top margin) starts its
  // text below the row's top; push the notes down by the same distance so a
  // note lines up with the first line it covers, not the margin above it.
  let noteOffsets = $state<Record<string, number>>(nullRecord())
  let perNoteOffsets = $state<Record<string, number>>(nullRecord())
  let noteOrders = $state<Record<string, string[]>>(nullRecord())

  /**
   * Parses a non-negative CSS pixel or rem length token into pixels.
   *
   * @param raw - Computed CSS gap value.
   * @param rootFontSize - Root document font size in pixels.
   * @returns Parsed pixel length, or null when unset.
   */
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

  /**
   * Whether the current browser viewport is below the desktop breakpoint (`768px`).
   *
   * @returns True on phone viewports.
   */
  function isPhoneViewport(): boolean {
    if (typeof window === 'undefined') return false
    if (window.innerWidth > 0 && window.innerWidth < 768) return true
    return Boolean(window.matchMedia?.('(max-width: 767px)')?.matches)
  }

  /**
   * Whether `node` has a direct non-whitespace text child.
   *
   * @param node - The element to inspect.
   * @returns True when direct non-whitespace text is present.
   */
  function hasDirectText(node: Element): boolean {
    return Array.from(node.childNodes).some(
      (n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0,
    )
  }

  /**
   * Whether `child` is a decorative marker, hidden element, or mobile pin control/wrapper.
   *
   * @param child - Candidate child element.
   * @param depth - Recursion depth for nested wrappers.
   * @returns True when the element should be skipped for content alignment.
   */
  function isIgnoredContentChild(child: Element, depth = 0): boolean {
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

  /**
   * Walks `container.childNodes` in DOM order to find the first visible flow
   * element, returning `null` if non-whitespace leading text appears first.
   *
   * @param container - The container element to scan.
   * @returns The first visible child element, or null.
   */
  function firstVisibleContentChild(container: HTMLElement): HTMLElement | null {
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

  /**
   * Pushes each row's notes down to the first line of the block the row opens
   * with, the block this component registered (React's `alignGutter`).
   *
   * @param root - The block wrapper element.
   * @returns The element whose top represents the block's visible content start.
   */
  function firstContentOf(root: HTMLElement): HTMLElement {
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

  /**
   * Aligns each row's gutter notes either to the opening block (`'row'`) or
   * individually to each visible note's first target (`'first-target'`).
   */
  function alignGutter(): void {
    const next: Record<string, number> = nullRecord()
    const nextPerNote: Record<string, number> = nullRecord()
    const nextOrders: Record<string, string[]> = nullRecord()

    if (align !== 'first-target') {
      for (const row of rows) {
        if (row.notes.length === 0) continue
        const rowEl = ownGet(rowRefs, row.id)
        const blockEl = ownGet(blockRefs, row.blocks[0].id)
        if (!rowEl || !blockEl) continue
        const first = firstContentOf(blockEl)
        const top = first.getBoundingClientRect().top - rowEl.getBoundingClientRect().top
        const offset = Math.max(0, Math.round(top))
        if (offset) next[row.id] = offset
      }
      if (JSON.stringify(noteOffsets) !== JSON.stringify(next)) noteOffsets = next
      if (Object.keys(perNoteOffsets).length > 0) perNoteOffsets = nextPerNote
      if (Object.keys(noteOrders).length > 0) noteOrders = nextOrders
      return
    }

    if (isPhoneViewport()) {
      if (Object.keys(noteOffsets).length > 0) noteOffsets = next
      if (Object.keys(perNoteOffsets).length > 0) perNoteOffsets = nextPerNote
      if (Object.keys(noteOrders).length > 0) noteOrders = nextOrders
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
      const rowEl = ownGet(rowRefs, row.id)
      if (!rowEl) continue

      const visible: Array<{ note: MarginNote; homeIndex: number }> = []
      const hidden: MarginNote[] = []
      row.notes.forEach((note, homeIndex) => {
        if (isShown(note)) visible.push({ note, homeIndex })
        else hidden.push(note)
      })
      if (visible.length === 0) continue

      const rowTop = rowEl.getBoundingClientRect().top
      const gutterEl = ownGet(gutterRefs, row.id)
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
        const blockEl = targetBlock ? ownGet(blockRefs, targetBlock.id) : undefined
        const targetEl = blockEl ? firstContentOf(blockEl) : undefined
        const desired = targetEl
          ? Math.max(0, Math.round(targetEl.getBoundingClientRect().top - rowTop))
          : 0
        const noteEl = ownGet(noteRefs, note.id)
        const noteRect = noteEl?.getBoundingClientRect()
        const noteHeight = Math.max(0, Math.round((noteRect?.height || noteEl?.offsetHeight) ?? 0))
        return { note, homeIndex, desired, noteHeight }
      })

      measured.sort((a, b) => a.desired - b.desired || a.homeIndex - b.homeIndex)
      if (measured.some((entry, idx) => entry.note.id !== visible[idx]!.note.id)) {
        nextOrders[row.id] = [...measured.map((entry) => entry.note.id), ...hidden.map((n) => n.id)]
      }

      let prevBottom: number | null = null
      for (const { note, desired, noteHeight } of measured) {
        if (prevBottom === null) {
          if (desired > 0) next[row.id] = desired
          prevBottom = desired + noteHeight
        } else {
          const naturalTop = prevBottom + flexGap
          const minTop = prevBottom + minGap
          const placed = Math.max(desired, minTop)
          const extraMargin = Math.max(0, placed - naturalTop)
          if (extraMargin > 0) nextPerNote[note.id] = extraMargin
          prevBottom = placed + noteHeight
        }
      }
    }

    if (JSON.stringify(noteOffsets) !== JSON.stringify(next)) noteOffsets = next
    if (JSON.stringify(perNoteOffsets) !== JSON.stringify(nextPerNote)) perNoteOffsets = nextPerNote
    if (JSON.stringify(noteOrders) !== JSON.stringify(nextOrders)) noteOrders = nextOrders
  }

  /**
   * Returns a row's gutter notes ordered by measured target top in `'first-target'` mode.
   *
   * @param row - The layout row.
   * @returns Ordered notes for the gutter.
   */
  function orderedGutterNotes(row: (typeof rows)[number]): MarginNote[] {
    const order = ownGet(noteOrders, row.id)
    if (!order || order.length === 0) return row.notes
    const byId = new Map(row.notes.map((n) => [n.id, n]))
    const ordered: MarginNote[] = []
    const seen: Record<string, true> = nullRecord()
    for (const id of order) {
      const found = byId.get(id)
      if (found && !ownGet(seen, id)) {
        seen[id] = true
        ordered.push(found)
      }
    }
    for (const note of row.notes) {
      if (!ownGet(seen, note.id)) ordered.push(note)
    }
    return ordered
  }

  // The section being read follows every scroll in the document, once per
  // animation frame (a nested scroller's included, so the bar follows the reader
  // inside one), and the frame after a resize also realigns the notes, since
  // the viewport's size is what a note was aligned to. Exactly as React's
  // `useReadingPosition` does.
  $effect(() => {
    void align
    void shown
    void rows
    if (typeof window === 'undefined') return
    let frame = 0
    let resized = true
    let cancelled = false
    const read = (): void => {
      frame = 0
      if (resized) {
        resized = false
        if (hasNotes) alignGutter()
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
  })

  // Kinds that reach the panel only through a block's pin (notes about one paragraph).
  const tapOnly = $derived(new Set(kinds.filter((k) => k.panel === 'tap').map((k) => k.id)))
  const panelNoteIds = $derived.by(() => {
    if (pinnedBlock) return blocks.find((b) => b.id === pinnedBlock)?.noteIds ?? []
    const ids = rows.find((r) => r.id === readingRow)?.noteIds ?? []
    // A tap kind follows the reader too once its switch is ON: turning the
    // switch on must show something on a phone, not wait for a pin.
    return ids.filter((id) => {
      const note = notesById.get(id)
      return !!note && (!tapOnly.has(note.kind) || isShown(note))
    })
  })
  // A pinned block's tap-kind notes show whatever their switch says; follow-kind
  // notes keep obeying their switch.
  const inPanel = (note: MarginNote): boolean =>
    isShown(note) || (pinnedBlock !== null && tapOnly.has(note.kind))
  const panelNotes = $derived.by(() =>
    panelNoteIds.map((id) => notesById.get(id)).filter((n): n is MarginNote => !!n && inPanel(n)),
  )

  /**
   * The outer wrapper's inline style: React's `containerStyle`, which takes
   * the element's `webStyle` too (the web-only paint, after `style`, whose
   * `coverImage` is painted as the React element paints it).
   *
   * @returns The `style` attribute text.
   */
  const containerStyle = $derived(
    reactStyleText(
      {
        ...style,
        ...webStyle,
        maxWidth: hasNotes ? `calc(${measure} + ${gutterWidth} + 2rem)` : measure,
      },
      ' ',
    ),
  )
</script>

{#snippet switches(placement: 'side' | 'bar')}
  {#if kinds.length > 0}
    <div
      role="group"
      aria-label={togglesLabel}
      class={cm.flex({ direction: 'row', wrap: 'wrap', gap: 'md', align: 'center' })}
      data-mol-id={`margin-notes-switches-${placement}`}
    >
      {#each kinds as kind (kind.id)}
        <Switch
          label={kind.label}
          checked={shown.includes(kind.id)}
          onChange={({ target }) => {
            if (target && 'checked' in target && typeof target.checked === 'boolean') {
              setShown(kind.id, target.checked)
            }
          }}
          data-mol-id={`margin-notes-switch-${placement}-${kind.id}`}
        />
      {/each}
    </div>
  {/if}
{/snippet}

{#snippet noteView(note: MarginNote, where: 'gutter' | 'panel')}
  {@const onEnter = (): void => {
    activeNote = note.id
  }}
  {@const onLeave = (): void => {
    activeNote = null
  }}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <aside
    use:trackNote={where === 'gutter' ? note.id : undefined}
    hidden={where === 'panel' ? !inPanel(note) : !isShown(note)}
    tabindex={where === 'gutter' ? 0 : -1}
    data-note-kind={note.kind}
    data-note-emphasis={activeBlockNotes.has(note.id) || activeNote === note.id
      ? 'true'
      : undefined}
    data-mol-id={`margin-note-${where}-${note.id}`}
    style={where === 'gutter' && ownGet(perNoteOffsets, note.id) !== undefined
      ? reactStyleText({ marginTop: ownGet(perNoteOffsets, note.id) }, ' ')
      : undefined}
    use:webHover={where === 'gutter' ? { onEnter, onLeave } : undefined}
    onfocusin={where === 'gutter' ? onEnter : undefined}
    onfocusout={where === 'gutter' ? onLeave : undefined}
    class={cm.cn(
      cm.sp('p', 3),
      cm.textSize('sm'),
      cm.textMuted,
      (activeBlockNotes.has(note.id) || activeNote === note.id) && cm.bgPrimarySubtle,
      (activeBlockNotes.has(note.id) || activeNote === note.id) && cm.shadowLifted,
    )}
  >
    {#if typeof note.content === 'function'}{@render note.content?.()}{:else if note.content !== undefined && note.content !== null}{note.content}{/if}
  </aside>
{/snippet}

<div
  {...rest}
  class={cm.cn(cm.mxAuto, cm.w('full'), className)}
  style={containerStyle}
  data-mol-id="margin-notes"
  data-has-notes={hasNotes ? 'true' : 'false'}
  data-align={align === 'first-target' ? 'first-target' : undefined}
>
  {#if hasNotes && kinds.length > 0}
    <div class={cm.cn(cm.hiddenBelow('md'), cm.sp('mb', 6))}>{@render switches('side')}</div>
  {/if}
  <div class={cm.cn(cm.textSize('xl'), cm.stack(0))}>
    {#each rows as row (row.id)}
      <div
        use:trackRow={row.id}
        class={cm.flex({ direction: 'row', align: 'start', gap: 'xl' })}
        data-mol-id={`margin-notes-row-${row.id}`}
      >
        <div class={cm.flex1} style={reactStyleText({ maxWidth: measure, minWidth: 0 }, ' ')}>
          {#each row.blocks as block (block.id)}
            {@const ids = block.noteIds ?? []}
            {@const interactive = ids.length > 0}
            {@const tinted = !!activeNote && ids.includes(activeNote)}
            {@const onEnter = (): void => {
              activeBlock = block.id
            }}
            {@const onLeave = (): void => {
              activeBlock = null
            }}
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <div
              use:trackBlock={block.id}
              id={block.id}
              data-mol-id={`margin-notes-block-${block.id}`}
              data-block-marked={block.marked ? 'true' : undefined}
              data-block-pinned={pinnedBlock === block.id ? 'true' : undefined}
              use:webHover={interactive ? { onEnter, onLeave } : undefined}
              onclick={interactive ? (event) => onBlockClick(block.id, event) : undefined}
              onfocusin={interactive ? onEnter : undefined}
              onfocusout={interactive ? onLeave : undefined}
              class={cm.cn(cm.position('relative'), tinted && cm.bgPrimarySubtle)}
            >
              {#if block.marked}
                <span
                  role={markNamed ? 'img' : undefined}
                  aria-label={markNamed ? markLabel : undefined}
                  aria-hidden={markNamed ? undefined : 'true'}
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
                ></span>
              {/if}
              {#if typeof block.content === 'function'}{@render block.content?.()}{:else if block.content !== undefined && block.content !== null}{block.content}{/if}
              {#if interactive}
                <div class={cm.cn(cm.hiddenFrom('md'), cm.flex({ justify: 'end' }))}>
                  <button
                    type="button"
                    aria-pressed={pinnedBlock === block.id ? 'true' : 'false'}
                    aria-label={pinLabel}
                    data-mol-id={`margin-notes-pin-${block.id}`}
                    onclick={() => {
                      pinnedBlock = pinnedBlock === block.id ? null : block.id
                    }}
                    class={cm.button({ variant: 'ghost', size: 'sm' })}
                  >
                    <Icon name="pin" size={16} aria-hidden="true" />
                  </button>
                </div>
              {/if}
            </div>
          {/each}
        </div>
        {#if hasNotes}
          <div
            use:trackGutter={row.id}
            class={cm.cn(cm.hiddenBelow('md'), cm.stack(3))}
            style={reactStyleText(
              {
                width: gutterWidth,
                flexShrink: 0,
                marginTop: ownGet(noteOffsets, row.id),
              },
              ' ',
            )}
            aria-label={notesLabel}
            role="complementary"
          >
            {#each orderedGutterNotes(row) as note (note.id)}{@render noteView(
                note,
                'gutter',
              )}{/each}
          </div>
        {/if}
      </div>
    {/each}
  </div>
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
  {#if hasNotes}
    <!-- Room for the phone bar, so it never covers the last paragraph. -->
    <div
      class={cm.hiddenFrom('md')}
      style={reactStyleText({ height: '14rem' }, ' ')}
      aria-hidden="true"
    ></div>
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
        aria-label={panelLabel}
        style={reactStyleText({ maxHeight: '40vh', overflowY: 'auto' }, ' ')}
        data-mol-id="margin-notes-panel"
      >
        {#each panelNotes as note (note.id)}{@render noteView(note, 'panel')}{/each}
        {#if pinnedBlock}
          <button
            type="button"
            onclick={() => {
              pinnedBlock = null
            }}
            class={cm.cn(cm.button({ variant: 'ghost', size: 'sm' }), cm.touchTarget)}
            data-mol-id="margin-notes-dismiss">{dismissLabel}</button
          >
        {/if}
      </div>
      {@render switches('bar')}
    </div>
  {/if}
</div>
