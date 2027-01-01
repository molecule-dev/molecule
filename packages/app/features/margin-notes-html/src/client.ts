/**
 * Enhances `[data-mn-root][data-mn-has-notes]` with switch sync, independent hover/focus, 768px mobile follow/tap panel, and desktop alignment; returns disposer.
 *
 * Switches show and hide their kind (desktop and phone switches stay in step),
 * hovering or keyboard-focusing a block emphasizes its notes and hovering or
 * focusing a note tints its blocks independently, notes align beside their
 * section or first target (with collision resolution in `first-target` mode),
 * and on phones (`< 768px`) the bottom panel moves single canonical note nodes
 * for the active section and supports tap pinning, second-tap dismiss, "Hide
 * notes", and Escape. Safe to call more than once.
 *
 * This function is self-contained (no imports, no module state), so
 * {@link marginNotesScript} ships it to the browser as a plain string.
 *
 * @param doc - The document to attach to (default: the global `document`).
 * @returns A disposal callback that removes all listeners (including external
 *   switches), disconnects observers, cancels pending animation frames and
 *   timers, and clears attachment state so the layout can be cleanly reattached.
 */
export function attachMarginNotes(doc: Document = document): () => void {
  const win = doc.defaultView
  if (!win) return () => {}
  const rootDisposers: Array<() => void> = []
  const roots = Array.from(doc.querySelectorAll<HTMLElement>('[data-mn-root][data-mn-has-notes]'))
  for (const root of roots) {
    if (root.hasAttribute('data-mn-attached')) continue
    root.setAttribute('data-mn-attached', '')
    let disposed = false
    const teardowns: Array<() => void> = []
    const on = <K extends keyof HTMLElementEventMap>(
      target: EventTarget,
      type: K | string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ): void => {
      if (options === undefined) {
        target.addEventListener(type, listener)
        teardowns.push(() => target.removeEventListener(type, listener))
      } else {
        target.addEventListener(type, listener, options)
        teardowns.push(() => target.removeEventListener(type, listener, options))
      }
    }

    const isFirstTarget = root.dataset.mnAlign === 'first-target'
    const spaceCollidingTargets = isFirstTarget && root.dataset.mnCollision !== 'stack'
    const words = (s: string | null): string[] => (s ?? '').trim().split(/\s+/).filter(Boolean)
    const kinds = words(root.getAttribute('data-mn-kinds'))
    const tapKinds = new Set(words(root.getAttribute('data-mn-tap-kinds')))
    const switches = Array.from(doc.querySelectorAll<HTMLElement>('[data-mn-switch]')).filter(
      (el) => el.getAttribute('data-mn-for') === root.id,
    )
    const shown = new Set<string>()
    for (const kind of kinds) {
      const first = switches.find((s) => s.getAttribute('data-mn-kind') === kind)
      if (!first || first.getAttribute('aria-checked') === 'true') shown.add(kind)
    }

    const allNotes = Array.from(root.querySelectorAll<HTMLElement>('[data-mn-note]'))
    const noteById = new Map<string, HTMLElement>()
    const homeStickyById = new Map<string, HTMLElement>()
    const homeOrderBySticky = new Map<HTMLElement, HTMLElement[]>()
    for (const note of allNotes) {
      const id = note.getAttribute('data-mn-note') ?? ''
      if (!id || noteById.has(id)) continue
      noteById.set(id, note)
      const sticky = note.closest<HTMLElement>('[data-mn-sticky]')
      if (sticky) {
        homeStickyById.set(id, sticky)
        const list = homeOrderBySticky.get(sticky)
        if (list) list.push(note)
        else homeOrderBySticky.set(sticky, [note])
      }
    }

    const blocks = Array.from(
      root.querySelectorAll<HTMLElement>(
        '[data-mn-block][data-mn-notes], [data-mn-target][data-mn-notes]',
      ),
    )
    const rows = Array.from(root.querySelectorAll<HTMLElement>('[data-mn-row]'))
    const panel = root.querySelector<HTMLElement>('[data-mn-panel]')
    const bar = root.querySelector<HTMLElement>('[data-mn-bar]')
    const dismiss = root.querySelector<HTMLElement>('[data-mn-dismiss]')
    const kindOf = (id: string): string => noteById.get(id)?.getAttribute('data-mn-kind') ?? ''
    const isShown = (kind: string): boolean => !kinds.includes(kind) || shown.has(kind)
    const mq = typeof win.matchMedia === 'function' ? win.matchMedia('(max-width: 767.98px)') : null
    const isPhone = (): boolean =>
      (typeof win.innerWidth === 'number' && win.innerWidth > 0 && win.innerWidth < 768) ||
      Boolean(mq?.matches)

    let pinned: HTMLElement | null = null
    let dismissed = new Set<string>()
    let reading: HTMLElement | null = rows[0] ?? null
    let lastScrolledPanelNoteId = ''
    let pendingSwitchKind = ''
    let atBottomScrollY: number | null = null
    let revealTimer: ReturnType<typeof setTimeout> | number = 0
    let observer: IntersectionObserver | null = null
    let barResizeObserver: ResizeObserver | null = null
    let layoutResizeObserver: ResizeObserver | null = null
    let observedMargin = ''
    let frame = 0

    const hoveredBlocks = new Set<HTMLElement>()
    const focusedBlocks = new Set<HTMLElement>()
    const hoveredNotes = new Set<HTMLElement>()
    const focusedNotes = new Set<HTMLElement>()

    const setCssProp = (el: HTMLElement, prop: string, value: string): void => {
      if (el.style.getPropertyValue(prop) !== value) el.style.setProperty(prop, value)
    }
    const clearCssProp = (el: HTMLElement, prop: string): void => {
      if (el.style.getPropertyValue(prop)) el.style.removeProperty(prop)
    }
    const setRowOffset = (row: HTMLElement, sticky: HTMLElement, value: string): void => {
      const gutter = row.querySelector<HTMLElement>('[data-mn-gutter]')
      if (gutter) setCssProp(gutter, '--mn-offset', value)
      setCssProp(sticky, '--mn-offset', value)
    }
    const clearRowOffset = (row: HTMLElement, sticky: HTMLElement): void => {
      const gutter = row.querySelector<HTMLElement>('[data-mn-gutter]')
      if (gutter) {
        clearCssProp(gutter, '--mn-offset')
        clearCssProp(gutter, 'min-height')
      }
      clearCssProp(sticky, '--mn-offset')
    }
    const alignedRowState = new Map<
      HTMLElement,
      {
        readonly gutter: HTMLElement
        readonly sticky: HTMLElement
        readonly flexGap: number
        readonly minGap: number
        readonly baseStickyHeight: number
        readonly minStackHeight: number
        readonly entries: ReadonlyArray<{
          readonly note: HTMLElement
          readonly target: HTMLElement | null
          readonly noteHeight: number
          readonly noteMarginBottom: number
          readonly baseOffset: number
        }>
      }
    >()
    const stickyCompensatedRows = new Set<HTMLElement>()
    const clearTargetSpacing = (scope: ParentNode): void => {
      for (const spaced of Array.from(
        scope.querySelectorAll<HTMLElement>('[data-mn-target-spaced]'),
      )) {
        spaced.removeAttribute('data-mn-target-spaced')
        clearCssProp(spaced, '--mn-target-offset')
      }
    }

    const preserveFocus = (note: HTMLElement, move: () => void): void => {
      const active = doc.activeElement
      const focusedEl =
        active && typeof (active as HTMLElement).focus === 'function' && note.contains(active)
          ? (active as HTMLElement)
          : null
      move()
      if (focusedEl && !note.hidden && focusedEl.isConnected && doc.activeElement !== focusedEl) {
        try {
          focusedEl.focus({ preventScroll: true })
        } catch (_error) {
          // Older browsers reject options objects on focus(); fall back to plain focus.
          focusedEl.focus()
        }
      }
    }

    const restoreStickyHomeOrder = (sticky: HTMLElement): void => {
      const homeOrder = homeOrderBySticky.get(sticky)
      if (!homeOrder || homeOrder.length < 2) return
      const present = homeOrder.filter((n) => n.parentElement === sticky)
      const current = Array.from(sticky.children).filter((el): el is HTMLElement =>
        el.hasAttribute('data-mn-note'),
      )
      if (current.length === present.length && current.every((el, idx) => el === present[idx])) {
        return
      }
      let cursor: ChildNode | null = null
      for (let i = present.length - 1; i >= 0; i--) {
        const note = present[i]!
        if (note.nextSibling !== cursor) {
          preserveFocus(note, () => {
            sticky.insertBefore(note, cursor)
          })
        }
        cursor = note
      }
    }

    const restoreToGutter = (note: HTMLElement): void => {
      const id = note.getAttribute('data-mn-note') ?? ''
      const sticky = homeStickyById.get(id)
      note.setAttribute('data-mn-where', 'gutter')
      note.setAttribute('tabindex', '0')
      note.setAttribute('data-mol-id', `margin-note-gutter-${id}`)
      note.hidden = !isShown(note.getAttribute('data-mn-kind') ?? '')
      if (!sticky || note.parentElement === sticky) return
      preserveFocus(note, () => {
        const order = homeOrderBySticky.get(sticky) ?? []
        const idx = order.indexOf(note)
        let before: HTMLElement | null = null
        for (let i = idx + 1; i < order.length; i++) {
          if (order[i]!.parentElement === sticky) {
            before = order[i]!
            break
          }
        }
        sticky.insertBefore(note, before)
      })
    }

    const ownerDoc = (root.ownerDocument ?? doc) as Document & {
      __mnBarSpace?: {
        active: Set<{ readonly bar: HTMLElement }>
        originalValue: string
        originalPriority: string
      }
    }
    let barSpaceEntry: { readonly bar: HTMLElement } | null = null
    const applyBarSpace = (state: { active: Set<{ readonly bar: HTMLElement }> }): void => {
      let maxHeight = 0
      for (const entry of state.active) {
        const h = entry.bar.offsetHeight
        if (h > maxHeight) maxHeight = h
      }
      ownerDoc.documentElement.style.setProperty('--mn-bar-space', `${maxHeight + 16}px`)
    }

    const dispose = (): void => {
      if (disposed) return
      disposed = true
      observer?.disconnect()
      observer = null
      barResizeObserver?.disconnect()
      barResizeObserver = null
      layoutResizeObserver?.disconnect()
      layoutResizeObserver = null
      if (frame) {
        win.cancelAnimationFrame?.(frame)
        frame = 0
      }
      if (revealTimer) {
        win.clearTimeout?.(revealTimer)
        revealTimer = 0
      }
      for (const teardown of teardowns.splice(0)) teardown()
      hoveredBlocks.clear()
      focusedBlocks.clear()
      hoveredNotes.clear()
      focusedNotes.clear()
      pinned = null
      dismissed.clear()
      lastScrolledPanelNoteId = ''
      pendingSwitchKind = ''
      atBottomScrollY = null
      alignedRowState.clear()
      stickyCompensatedRows.clear()
      for (const note of noteById.values()) {
        restoreToGutter(note)
        clearCssProp(note, '--mn-note-offset')
        note.removeAttribute('data-mn-emphasis')
      }
      for (const row of rows) {
        const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')
        if (sticky) {
          restoreStickyHomeOrder(sticky)
          clearRowOffset(row, sticky)
        }
      }
      for (const block of blocks) {
        block.removeAttribute('data-mn-tint')
        block.removeAttribute('data-mn-pinned')
        block.style.removeProperty('--mn-tint-color')
      }
      clearTargetSpacing(root)
      if (panel) panel.removeAttribute('data-mn-open')
      if (dismiss) dismiss.hidden = true
      root.removeAttribute('data-mn-attached')
      if (barSpaceEntry) {
        const entry = barSpaceEntry
        barSpaceEntry = null
        const state = ownerDoc.__mnBarSpace
        if (state) {
          state.active.delete(entry)
          if (state.active.size <= 0) {
            delete ownerDoc.__mnBarSpace
            const docEl = ownerDoc.documentElement
            if (state.originalValue) {
              docEl.style.setProperty('--mn-bar-space', state.originalValue, state.originalPriority)
            } else {
              docEl.style.removeProperty('--mn-bar-space')
            }
          } else {
            applyBarSpace(state)
          }
        }
      }
    }
    rootDisposers.push(dispose)

    const cleanupIfDetached = (): boolean => {
      if (disposed) return true
      if (root.isConnected) return false
      dispose()
      return true
    }

    const syncEmphasis = (): void => {
      const active = new Set<string>()
      for (const b of hoveredBlocks) {
        for (const id of words(b.getAttribute('data-mn-notes'))) active.add(id)
      }
      for (const b of focusedBlocks) {
        for (const id of words(b.getAttribute('data-mn-notes'))) active.add(id)
      }
      for (const note of noteById.values()) {
        const id = note.getAttribute('data-mn-note') ?? ''
        note.toggleAttribute(
          'data-mn-emphasis',
          note.getAttribute('data-mn-where') === 'gutter' && active.has(id),
        )
      }
    }

    const syncTint = (): void => {
      const tintByBlock = new Map<HTMLElement, string>()
      for (const note of new Set([...hoveredNotes, ...focusedNotes])) {
        if (note.getAttribute('data-mn-where') !== 'gutter' || note.hidden) continue
        const id = note.getAttribute('data-mn-note') ?? ''
        const slot = note.getAttribute('data-mn-accent')
        const accent =
          note.style.getPropertyValue('--mn-note-accent').trim() ||
          (slot ? `var(--mn-accent-${slot})` : '') ||
          (typeof win.getComputedStyle === 'function'
            ? win.getComputedStyle(note).getPropertyValue('--mn-note-accent').trim()
            : '')
        for (const block of blocks) {
          if (words(block.getAttribute('data-mn-notes')).includes(id)) {
            tintByBlock.set(block, accent)
          }
        }
      }
      for (const block of blocks) {
        const accent = tintByBlock.get(block)
        block.toggleAttribute('data-mn-tint', accent !== undefined)
        if (accent) block.style.setProperty('--mn-tint-color', accent)
        else block.style.removeProperty('--mn-tint-color')
      }
    }

    // Room at the end of the PAGE for the bar and its open panel, so nothing
    // below the text (the site's footer included) ends up under the bar. It
    // follows the bar's real size: the panel opens with a height transition, so
    // one measurement on the next frame caught it half open and reserved too
    // little (x291, 2026-09-28: the footer's last line sat under the open panel).
    const reserve = (): void => {
      if (cleanupIfDetached()) return
      if (!bar) return
      const docEl = ownerDoc.documentElement
      let state = ownerDoc.__mnBarSpace
      if (!state) {
        state = {
          active: new Set(),
          originalValue: docEl.style.getPropertyValue('--mn-bar-space'),
          originalPriority: docEl.style.getPropertyPriority('--mn-bar-space'),
        }
        ownerDoc.__mnBarSpace = state
      }
      if (!barSpaceEntry) {
        barSpaceEntry = { bar }
        state.active.add(barSpaceEntry)
      }
      applyBarSpace(state)
    }
    if (bar && typeof win.ResizeObserver === 'function') {
      barResizeObserver = new win.ResizeObserver(reserve)
      barResizeObserver.observe(bar)
    }
    if (bar) {
      on(bar, 'transitionend', () => {
        reserve()
        syncPanelScroll(true)
      })
    }

    const hasDirectText = (node: HTMLElement): boolean =>
      Array.from(node.childNodes).some(
        (n) => n.nodeType === 3 && (n.nodeValue ?? '').trim().length > 0,
      )

    const isDirectMarkerOrPin = (child: HTMLElement): boolean => {
      if (child.hasAttribute('data-mn-mark') || child.hasAttribute('data-mn-pin')) return true
      const molId = child.getAttribute('data-mol-id')
      return Boolean(
        molId?.startsWith('margin-notes-mark-') || molId?.startsWith('margin-notes-pin-'),
      )
    }

    const isHiddenOrIgnoredTarget = (
      child: HTMLElement,
      ancestorStop?: HTMLElement | null,
      depth = 0,
    ): boolean => {
      if (isDirectMarkerOrPin(child)) return true
      if (child.style.position === 'absolute') return true
      let cur: HTMLElement | null = child
      while (cur && cur !== ancestorStop && cur !== root) {
        if (cur.hidden || cur.hasAttribute('hidden')) return true
        if (cur.getAttribute('aria-hidden') === 'true') return true
        if (cur.style.display === 'none' || cur.style.visibility === 'hidden') return true
        if (typeof win.getComputedStyle === 'function') {
          const cs = win.getComputedStyle(cur)
          if (cs.display === 'none' || cs.visibility === 'hidden') return true
        }
        if (!ancestorStop) break
        cur = cur.parentElement
      }
      if (
        depth < 64 &&
        !child.hasAttribute('data-mn-block') &&
        !hasDirectText(child) &&
        child.children.length > 0
      ) {
        const tag = child.tagName.toUpperCase()
        const isGenericWrapper = tag === 'DIV' || tag === 'SPAN'
        const childEls = Array.from(child.children) as HTMLElement[]
        let sawPinOrMark = false
        let allIgnored = true
        for (const grandChild of childEls) {
          if (
            isDirectMarkerOrPin(grandChild) ||
            Boolean(
              grandChild.querySelector(
                '[data-mn-pin], [data-mn-mark], [data-mol-id^="margin-notes-pin-"], [data-mol-id^="margin-notes-mark-"]',
              ),
            )
          ) {
            sawPinOrMark = true
          }
          if (!isHiddenOrIgnoredTarget(grandChild, null, depth + 1)) {
            allIgnored = false
            break
          }
        }
        if (allIgnored && (sawPinOrMark || isGenericWrapper)) return true
      }
      return false
    }

    const firstVisibleContentChild = (container: HTMLElement): HTMLElement | null => {
      for (const node of Array.from(container.childNodes)) {
        if (node.nodeType === 3) {
          if ((node.nodeValue ?? '').trim().length > 0) return null
          continue
        }
        if (node.nodeType === 1) {
          const child = node as HTMLElement
          if (isHiddenOrIgnoredTarget(child)) continue
          return child
        }
      }
      return null
    }

    const unwrapTarget = (el: HTMLElement): HTMLElement => {
      let target: HTMLElement = el
      if (target.hasAttribute('data-mn-block')) {
        const firstChild = firstVisibleContentChild(target)
        if (!firstChild) return target
        target = firstChild
      }
      for (let depth = 0; depth < 64; depth++) {
        const tag = target.tagName.toUpperCase()
        if (tag !== 'DIV' && tag !== 'SPAN') break
        const inner = firstVisibleContentChild(target)
        if (!inner) break
        target = inner
      }
      return target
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

    let aligning = false
    const syncStickyNotes = (): void => {
      if (aligning || cleanupIfDetached() || isPhone() || !isFirstTarget) return
      if (alignedRowState.size === 0) return
      const rootFontSize =
        typeof win.getComputedStyle === 'function'
          ? parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16
          : 16
      for (const [row, state] of alignedRowState) {
        const { gutter, sticky, flexGap, minGap, baseStickyHeight, minStackHeight, entries } = state
        if (entries.length < 2) continue
        const gutterRect = gutter.getBoundingClientRect()
        const stickyCssTop =
          typeof win.getComputedStyle === 'function'
            ? parseCssPx(win.getComputedStyle(sticky).top, rootFontSize)
            : null
        const stickyTop = stickyCssTop ?? headerOffset()
        // Only compensate when CSS sticky actually has travel room inside the gutter
        // (gutter taller than the unstuck stack) and the row is actively crossing stickyTop.
        const hasStickyTravel = gutterRect.height > baseStickyHeight + 1
        const isStuck =
          hasStickyTravel && gutterRect.top < stickyTop - 0.5 && gutterRect.bottom > stickyTop
        if (!isStuck) {
          if (stickyCompensatedRows.has(row)) {
            for (const entry of entries) {
              setCssProp(entry.note, '--mn-note-offset', `${entry.baseOffset}px`)
            }
            stickyCompensatedRows.delete(row)
          }
          continue
        }
        stickyCompensatedRows.add(row)
        const effectiveStickyTop = Math.max(
          gutterRect.top,
          Math.min(stickyTop, gutterRect.bottom - minStackHeight),
        )
        const first = entries[0]!
        setCssProp(first.note, '--mn-note-offset', '0px')
        let prevBottomInSticky = first.noteHeight + first.noteMarginBottom
        for (let idx = 1; idx < entries.length; idx += 1) {
          const entry = entries[idx]!
          const naturalTopInSticky = prevBottomInSticky + flexGap
          const minTopInSticky = prevBottomInSticky + minGap
          const desiredInSticky = entry.target
            ? Math.round(entry.target.getBoundingClientRect().top - effectiveStickyTop)
            : naturalTopInSticky
          const placedInSticky = Math.max(desiredInSticky, minTopInSticky)
          const extraMargin = Math.max(0, placedInSticky - naturalTopInSticky)
          setCssProp(entry.note, '--mn-note-offset', `${extraMargin}px`)
          prevBottomInSticky = placedInSticky + entry.noteHeight + entry.noteMarginBottom
        }
      }
    }

    // Align notes beside the prose they cover. On narrow/mobile viewports,
    // reset all row, note, and target offsets in both alignment modes. In
    // default `'row'` mode, each row's gutter/sticky stack aligns with the
    // first content element of the row. In `'first-target'` mode, each visible
    // desktop note aligns beside the first matching target element in its row
    // with collision-aware downward stacking and scroll-compensated sticky travel.
    const align = (): void => {
      if (aligning || cleanupIfDetached()) return
      aligning = true
      try {
        if (isPhone()) {
          alignedRowState.clear()
          stickyCompensatedRows.clear()
          clearTargetSpacing(root)
          for (const row of rows) {
            const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')
            if (sticky) {
              clearRowOffset(row, sticky)
              restoreStickyHomeOrder(sticky)
            }
          }
          for (const note of noteById.values()) clearCssProp(note, '--mn-note-offset')
          return
        }

        if (!isFirstTarget) {
          alignedRowState.clear()
          stickyCompensatedRows.clear()
          for (const row of rows) {
            const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')
            const first = row.querySelector<HTMLElement>('[data-mn-block]')
            if (!sticky || !first) continue
            const target = unwrapTarget(first)
            const offset = Math.max(
              0,
              Math.round(target.getBoundingClientRect().top - row.getBoundingClientRect().top),
            )
            setRowOffset(row, sticky, `${offset}px`)
          }
          return
        }

        const rootFontSize =
          typeof win.getComputedStyle === 'function'
            ? parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16
            : 16
        const computedMarginPx = (
          el: Element | null,
          side: 'marginTop' | 'marginBottom',
        ): number => {
          if (!el || typeof win.getComputedStyle !== 'function') return 0
          return parseCssPx(win.getComputedStyle(el)[side], rootFontSize) ?? 0
        }
        const trailingCollapsedMargin = (prevEl: Element | null): number => {
          let maxMargin = 0
          let sib: Element | null = prevEl
          for (let steps = 0; sib && steps < 8; steps++) {
            const hEl = sib as HTMLElement
            const ignored =
              hEl.hidden ||
              hEl.hasAttribute?.('hidden') ||
              (typeof win.getComputedStyle === 'function' &&
                win.getComputedStyle(hEl).display === 'none')
            if (!ignored) {
              let cur: Element | null = sib
              for (let depth = 0; cur && depth < 8; depth++) {
                const m = computedMarginPx(cur, 'marginBottom')
                if (m > maxMargin) maxMargin = m
                cur = cur.lastElementChild
              }
              const rect = sib.getBoundingClientRect()
              if (rect.height > 0 || maxMargin > 0) break
            }
            sib = sib.previousElementSibling
          }
          return maxMargin
        }
        const resolveClearableTarget = (
          target: HTMLElement,
          prevTarget: HTMLElement,
          row: HTMLElement,
        ): HTMLElement | null => {
          if (target === prevTarget || target.contains(prevTarget)) {
            return null
          }
          if (prevTarget.contains(target)) {
            // An inner target starting strictly below its enclosing prevTarget
            // (for example a 2nd <p> or <li> inside a <blockquote> or <ul>) can
            // be spaced down without shifting prevTarget's top. A first child
            // sharing prevTarget's top stays unspaced like a shared target.
            const targetTop = target.getBoundingClientRect().top
            const prevTop = prevTarget.getBoundingClientRect().top
            if (!(targetTop > prevTop + 1)) return null
            const display =
              typeof win.getComputedStyle === 'function'
                ? win.getComputedStyle(target).display
                : 'block'
            return display !== 'inline' &&
              !display.startsWith('table-row') &&
              display !== 'table-cell'
              ? target
              : null
          }
          const targetBlock = target.closest<HTMLElement>('[data-mn-block]')
          if (targetBlock && row.contains(targetBlock) && !targetBlock.contains(prevTarget)) {
            return targetBlock
          }
          const display =
            typeof win.getComputedStyle === 'function'
              ? win.getComputedStyle(target).display
              : 'block'
          return display !== 'inline' &&
            !display.startsWith('table-row') &&
            display !== 'table-cell'
            ? target
            : null
        }

        const savedScrollX = typeof win.scrollX === 'number' ? win.scrollX : 0
        const savedScrollY = typeof win.scrollY === 'number' ? win.scrollY : 0

        for (const row of rows) {
          alignedRowState.delete(row)
          stickyCompensatedRows.delete(row)
          clearTargetSpacing(row)
          const gutter = row.querySelector<HTMLElement>('[data-mn-gutter]')
          const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')
          if (gutter) clearCssProp(gutter, 'min-height')
          if (!sticky) continue
          const homeOrder = homeOrderBySticky.get(sticky) ?? []
          const homeIndexOf = (note: HTMLElement): number => {
            const idx = homeOrder.indexOf(note)
            return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER
          }
          const rowNotes = Array.from(sticky.querySelectorAll<HTMLElement>('[data-mn-note]'))
          const visibleNotes: HTMLElement[] = []
          const hiddenNotes: HTMLElement[] = []
          for (const note of rowNotes) {
            if (note.hidden) {
              clearCssProp(note, '--mn-note-offset')
              hiddenNotes.push(note)
            } else {
              visibleNotes.push(note)
            }
          }
          if (visibleNotes.length === 0) {
            clearRowOffset(row, sticky)
            continue
          }

          const stickyStyle =
            typeof win.getComputedStyle === 'function' ? win.getComputedStyle(sticky) : null
          const cssGap = stickyStyle
            ? (parseCssPx(stickyStyle.rowGap, rootFontSize) ??
              parseCssPx(stickyStyle.gap, rootFontSize))
            : null
          const flexGap = cssGap ?? 0
          const minGap = cssGap !== null && cssGap > 0 ? cssGap : 12

          const rowTargets = Array.from(
            row.querySelectorAll<HTMLElement>(
              '[data-mn-target][data-mn-notes], [data-mn-block][data-mn-notes]',
            ),
          )
          const fallbackBlock = row.querySelector<HTMLElement>('[data-mn-block]')
          const findFirstTarget = (noteId: string): HTMLElement | null => {
            const matches = rowTargets.filter((el) =>
              words(el.getAttribute('data-mn-notes')).includes(noteId),
            )
            const matched = matches.find((el) => !isHiddenOrIgnoredTarget(el, row))
            if (matched) {
              if (matched.hasAttribute('data-mn-block')) {
                const innerMatches = Array.from(
                  matched.querySelectorAll<HTMLElement>('[data-mn-target][data-mn-notes]'),
                ).filter((el) => words(el.getAttribute('data-mn-notes')).includes(noteId))
                const innerTarget = innerMatches.find((el) => !isHiddenOrIgnoredTarget(el, matched))
                if (innerTarget) return unwrapTarget(innerTarget)
              }
              return unwrapTarget(matched)
            }
            if (fallbackBlock && !isHiddenOrIgnoredTarget(fallbackBlock, row)) {
              return unwrapTarget(fallbackBlock)
            }
            return matches[0] ? unwrapTarget(matches[0]) : null
          }

          const rowTop = row.getBoundingClientRect().top
          const measured = visibleNotes.map((note, domIndex) => {
            const noteId = note.getAttribute('data-mn-note') ?? ''
            const target = findFirstTarget(noteId)
            const desired = target
              ? Math.max(0, Math.round(target.getBoundingClientRect().top - rowTop))
              : 0
            const noteRect = note.getBoundingClientRect()
            const noteHeight = Math.max(0, Math.round(noteRect.height || note.offsetHeight || 0))
            const noteMarginBottom = computedMarginPx(note, 'marginBottom')
            return {
              note,
              target,
              desired,
              noteHeight,
              noteMarginBottom,
              homeIndex: homeIndexOf(note),
              domIndex,
            }
          })
          // Stably order visible notes by measured first-target vertical top position
          // (preserving original DOM order as tie-breaker) before collision stacking.
          measured.sort(
            (a, b) => a.desired - b.desired || a.homeIndex - b.homeIndex || a.domIndex - b.domIndex,
          )

          const orderedVisible = measured.map((entry) => entry.note)
          if (visibleNotes.some((note, idx) => note !== orderedVisible[idx])) {
            const hiddenInHomeOrder = hiddenNotes.sort((a, b) => homeIndexOf(a) - homeIndexOf(b))
            const desiredOrder = [...orderedVisible, ...hiddenInHomeOrder]
            let cursor: ChildNode | null = null
            for (let i = desiredOrder.length - 1; i >= 0; i--) {
              const note = desiredOrder[i]!
              if (note.nextSibling !== cursor) {
                preserveFocus(note, () => {
                  sticky.insertBefore(note, cursor)
                })
              }
              cursor = note
            }
          }

          let prevBottom: number | null = null
          let prevTarget: HTMLElement | null = null
          let firstDesired = 0
          const rowEntries: Array<{
            readonly note: HTMLElement
            readonly target: HTMLElement | null
            readonly noteHeight: number
            readonly noteMarginBottom: number
            readonly baseOffset: number
          }> = []
          for (const { note, target, desired, noteHeight, noteMarginBottom } of measured) {
            if (prevBottom === null) {
              firstDesired = desired
              setRowOffset(row, sticky, `${desired}px`)
              setCssProp(note, '--mn-note-offset', '0px')
              prevBottom = desired + noteHeight + noteMarginBottom
              prevTarget = target
              rowEntries.push({ note, target, noteHeight, noteMarginBottom, baseOffset: 0 })
            } else {
              let liveDesired =
                spaceCollidingTargets && target
                  ? Math.max(
                      0,
                      Math.round(
                        target.getBoundingClientRect().top - row.getBoundingClientRect().top,
                      ),
                    )
                  : desired
              const naturalTop = prevBottom + flexGap
              const minTop = prevBottom + minGap
              if (spaceCollidingTargets && liveDesired < minTop && target && prevTarget) {
                const clearEl = resolveClearableTarget(target, prevTarget, row)
                if (clearEl) {
                  const needed = minTop - liveDesired
                  const baseMarginTop = computedMarginPx(clearEl, 'marginTop')
                  const childMarginTop =
                    target !== clearEl ? computedMarginPx(target, 'marginTop') : 0
                  const prevSibMargin = trailingCollapsedMargin(clearEl.previousElementSibling)
                  const existingCollapsed = Math.max(baseMarginTop, childMarginTop, prevSibMargin)
                  let applied = Math.round(existingCollapsed + needed)
                  clearEl.setAttribute('data-mn-target-spaced', '')
                  setCssProp(clearEl, '--mn-target-offset', `${applied}px`)
                  const afterTop = Math.max(
                    0,
                    Math.round(
                      target.getBoundingClientRect().top - row.getBoundingClientRect().top,
                    ),
                  )
                  const moved = afterTop - liveDesired
                  if (moved > 0) {
                    if (afterTop !== minTop) {
                      applied = Math.round(Math.max(baseMarginTop, applied + (minTop - afterTop)))
                      setCssProp(clearEl, '--mn-target-offset', `${applied}px`)
                      liveDesired = Math.max(
                        0,
                        Math.round(
                          target.getBoundingClientRect().top - row.getBoundingClientRect().top,
                        ),
                      )
                    } else {
                      liveDesired = afterTop
                    }
                  }
                }
              }
              const placed = Math.max(liveDesired, minTop)
              const extraMargin = Math.max(0, placed - naturalTop)
              setCssProp(note, '--mn-note-offset', `${extraMargin}px`)
              prevBottom = placed + noteHeight + noteMarginBottom
              prevTarget = target
              rowEntries.push({
                note,
                target,
                noteHeight,
                noteMarginBottom,
                baseOffset: extraMargin,
              })
            }
          }
          if (gutter && rowEntries.length >= 2 && prevBottom !== null) {
            const baseStickyHeight = Math.max(0, prevBottom - firstDesired)
            if (baseStickyHeight > 0) {
              setCssProp(gutter, 'min-height', `${baseStickyHeight}px`)
            }
            let minStackHeight = 0
            for (let idx = 0; idx < rowEntries.length; idx += 1) {
              const entry = rowEntries[idx]!
              if (idx > 0) minStackHeight += Math.max(flexGap, minGap)
              minStackHeight += entry.noteHeight + entry.noteMarginBottom
            }
            alignedRowState.set(row, {
              gutter,
              sticky,
              flexGap,
              minGap,
              baseStickyHeight,
              minStackHeight,
              entries: rowEntries,
            })
          }
        }

        if (typeof win.scrollY === 'number' && win.scrollY !== savedScrollY) {
          try {
            win.scrollTo?.(savedScrollX, savedScrollY)
          } catch (_error) {
            // Non-browser DOM environments may not implement window.scrollTo.
          }
        }
      } finally {
        aligning = false
      }
      syncStickyNotes()
    }

    const render = (): void => {
      const phone = isPhone()
      for (const sw of switches) {
        sw.setAttribute('aria-checked', String(shown.has(sw.getAttribute('data-mn-kind') ?? '')))
      }
      if (!phone) {
        pinned = null
        dismissed.clear()
        lastScrolledPanelNoteId = ''
        pendingSwitchKind = ''
        atBottomScrollY = null
        for (const note of noteById.values()) restoreToGutter(note)
        if (panel) panel.removeAttribute('data-mn-open')
        if (dismiss) dismiss.hidden = true
        for (const b of blocks) b.removeAttribute('data-mn-pinned')
        syncEmphasis()
        syncTint()
        if (isFirstTarget) align()
        reserve()
        return
      }

      const activeRow = pinned?.closest<HTMLElement>('[data-mn-row]') ?? reading
      const rowNotes = words(activeRow?.getAttribute('data-mn-row-notes') ?? '')
      const ids = pinned
        ? [
            ...rowNotes.filter((id) => !tapKinds.has(kindOf(id))),
            ...words(pinned.getAttribute('data-mn-notes')),
          ]
        : rowNotes.filter(
            // A tap kind follows the reader too once its switch is ON: turning
            // the switch on must show something (x183, 2026-09-26: on a phone
            // "Prompt" on showed nothing until a paragraph was tapped).
            (id) => !tapKinds.has(kindOf(id)) || shown.has(kindOf(id)),
          )
      const visibleOrder: string[] = []
      const visibleSet = new Set<string>()
      for (const id of ids) {
        if (visibleSet.has(id) || !noteById.has(id)) continue
        const kind = kindOf(id)
        if ((isShown(kind) && !dismissed.has(id)) || (pinned !== null && tapKinds.has(kind))) {
          visibleSet.add(id)
          visibleOrder.push(id)
        }
      }

      for (const [id, note] of noteById) {
        if (!visibleSet.has(id)) restoreToGutter(note)
      }

      const desired = visibleOrder
        .map((id) => noteById.get(id))
        .filter((n): n is HTMLElement => Boolean(n))
      if (desired.length === 0) pinned = null

      if (panel) {
        const currentInPanel = Array.from(panel.children).filter((el): el is HTMLElement =>
          el.hasAttribute('data-mn-note'),
        )
        const samePanelOrder =
          currentInPanel.length === desired.length &&
          currentInPanel.every((el, idx) => el === desired[idx])
        if (!samePanelOrder) {
          let cursor: ChildNode | null = dismiss
          for (let i = desired.length - 1; i >= 0; i--) {
            const note = desired[i]!
            if (note.nextSibling !== cursor || note.parentElement !== panel) {
              preserveFocus(note, () => {
                panel.insertBefore(note, cursor)
              })
            }
            cursor = note
          }
        }
        for (const note of desired) {
          const id = note.getAttribute('data-mn-note') ?? ''
          note.setAttribute('data-mn-where', 'panel')
          note.setAttribute('tabindex', '-1')
          note.setAttribute('data-mol-id', `margin-note-panel-${id}`)
          note.hidden = false
        }
        panel.toggleAttribute('data-mn-open', desired.length > 0)
      }

      if (dismiss) dismiss.hidden = pinned === null || desired.length === 0
      for (const b of blocks) b.toggleAttribute('data-mn-pinned', b === pinned)
      syncPanelScroll(lastScrolledPanelNoteId === '')
      pendingSwitchKind = ''
      syncEmphasis()
      syncTint()
      if (isFirstTarget) align()
      reserve()
    }

    // A pinned block stays where the reader can tap it again: the panel opens
    // over the lower part of the screen, and a long note (a whole prompt) once
    // grew it over the paragraph just tapped, so the second tap hit the panel
    // and the prompt could not be dismissed (x426, 2026-09-29). Measured after
    // the panel's height transition, and only if the block ended up under the bar.
    const reveal = (block: HTMLElement): void => {
      if (!bar || !isPhone() || cleanupIfDetached()) return
      if (revealTimer) {
        win.clearTimeout?.(revealTimer)
        revealTimer = 0
      }
      revealTimer = win.setTimeout(() => {
        revealTimer = 0
        if (cleanupIfDetached() || pinned !== block) return
        const barTop = bar.getBoundingClientRect().top
        const r = block.getBoundingClientRect()
        const reach = r.top + Math.min(r.height, 80)
        if (barTop > 0 && reach > barTop - 8) {
          const topPad = headerOffset()
          const needed = reach - barTop + 16
          const maxSafe = Math.max(0, r.top - topPad - 8)
          const delta = topPad > 0 ? Math.min(needed, maxSafe) : needed
          if (delta > 0) win.scrollBy(0, delta)
        }
      }, 250)
    }

    for (const sw of switches) {
      on(sw, 'click', () => {
        if (cleanupIfDetached()) return
        const kind = sw.getAttribute('data-mn-kind') ?? ''
        pinned = null
        dismissed.clear()
        lastScrolledPanelNoteId = ''
        if (shown.has(kind)) {
          shown.delete(kind)
          pendingSwitchKind = ''
        } else {
          shown.add(kind)
          pendingSwitchKind = kind
        }
        render()
      })
    }

    const tapIdsOf = (block: HTMLElement): string[] =>
      words(block.getAttribute('data-mn-notes')).filter((id) => tapKinds.has(kindOf(id)))

    const dismissPinned = (): void => {
      if (pinned === null) return
      const activeTapIds = tapIdsOf(pinned).filter((id) => shown.has(kindOf(id)))
      pinned = null
      dismissed = new Set(activeTapIds)
      lastScrolledPanelNoteId = ''
      pendingSwitchKind = ''
      render()
    }

    const setReadingRow = (next: HTMLElement | null): void => {
      if (next === reading) {
        syncPanelScroll(false)
        return
      }
      reading = next
      if (pinned && !next?.contains(pinned)) pinned = null
      dismissed.clear()
      lastScrolledPanelNoteId = ''
      pendingSwitchKind = ''
      render()
    }

    const hasQualifyingNotes = (block: HTMLElement): boolean => {
      const row = block.closest<HTMLElement>('[data-mn-row]')
      const rowNotes = words(row?.getAttribute('data-mn-row-notes') ?? '')
      const ids = [
        ...rowNotes.filter((id) => !tapKinds.has(kindOf(id))),
        ...words(block.getAttribute('data-mn-notes')),
      ]
      return ids.some((id) => {
        if (!noteById.has(id)) return false
        const kind = kindOf(id)
        return isShown(kind) || tapKinds.has(kind)
      })
    }

    const togglePinned = (block: HTMLElement): void => {
      const tapIds = tapIdsOf(block)
      if (tapKinds.size > 0 && tapIds.length === 0) return
      if (pinned === block) {
        dismissPinned()
        return
      }
      if (!hasQualifyingNotes(block)) return
      pinned = block
      dismissed.clear()
      lastScrolledPanelNoteId = ''
      pendingSwitchKind = ''
      render()
      if (pinned === block) reveal(block)
    }

    // The two-way relationship: a block emphasises its notes; a note tints its blocks.
    // Hover and keyboard focus are tracked independently so moving the pointer
    // never clears an active focus state.
    for (const block of blocks) {
      on(block, 'mouseenter', () => {
        if (cleanupIfDetached()) return
        hoveredBlocks.add(block)
        syncEmphasis()
      })
      on(block, 'mouseleave', () => {
        if (cleanupIfDetached()) return
        hoveredBlocks.delete(block)
        syncEmphasis()
      })
      on(block, 'focus', () => {
        if (cleanupIfDetached()) return
        focusedBlocks.add(block)
        syncEmphasis()
      })
      on(block, 'blur', () => {
        if (cleanupIfDetached()) return
        focusedBlocks.delete(block)
        syncEmphasis()
      })
      on(block, 'click', (event) => {
        if (cleanupIfDetached() || !isPhone()) return
        if ((event.target as Element | null)?.closest('a, button, input, select, textarea')) return
        if (win.getSelection?.()?.toString()) return
        togglePinned(block)
      })
      on(block, 'keydown', (rawEvent) => {
        const event = rawEvent as KeyboardEvent
        if (cleanupIfDetached() || !isPhone()) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        if (event.altKey || event.ctrlKey || event.metaKey) return
        if (
          (event.target as Element | null)?.closest('a, button, input, select, textarea') ||
          (event.target as HTMLElement | null)?.isContentEditable
        )
          return
        event.preventDefault()
        togglePinned(block)
      })
    }
    for (const note of noteById.values()) {
      on(note, 'mouseenter', () => {
        if (cleanupIfDetached()) return
        hoveredNotes.add(note)
        syncTint()
      })
      on(note, 'mouseleave', () => {
        if (cleanupIfDetached()) return
        hoveredNotes.delete(note)
        syncTint()
      })
      on(note, 'focus', () => {
        if (cleanupIfDetached()) return
        focusedNotes.add(note)
        syncTint()
      })
      on(note, 'blur', () => {
        if (cleanupIfDetached()) return
        focusedNotes.delete(note)
        syncTint()
      })
    }
    if (dismiss) {
      on(dismiss, 'click', () => {
        if (cleanupIfDetached()) return
        dismissPinned()
      })
    }

    // Phone: anchor each section by its first heading (or its prose container
    // for a heading-free lead). Track visible anchors via IntersectionObserver
    // clipped by the sticky header (`--mn-sticky-top`) and bottom switch strip
    // (never the expanding panel), picking the first visible anchor in document
    // order, with live-geometry fallback when a jump skips all anchors and
    // bottom-of-page handling for short final sections.
    const barStrip = bar?.querySelector<HTMLElement>('[data-mn-switches="bar"]') ?? null
    const anchors = rows.map((row) => {
      const prose = row.querySelector<HTMLElement>('[data-mn-prose]') ?? row
      const heading = row.querySelector<HTMLElement>(
        '[data-mn-prose] > [data-mn-block]:first-child > :is(h1,h2,h3,h4,h5,h6)',
      )
      return {
        row,
        prose,
        anchor: heading ?? prose,
      }
    })
    let cachedStickyRaw = ''
    let cachedStickyPx: number | null = null
    let observerReady = false

    const measureCssLengthPx = (raw: string): number => {
      const trimmed = raw.trim()
      if (!trimmed || trimmed === '0') return 0
      if (/^-?\d+(?:\.\d+)?px$/.test(trimmed)) return parseFloat(trimmed)
      const base = parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16
      if (/^-?\d+(?:\.\d+)?rem$/.test(trimmed)) return parseFloat(trimmed) * base

      // Resolve arbitrary CSS length expressions (calc(), nested var(),
      // clamp(), min()/max(), vh/dvh/svh, vw, em, %) through browser layout.
      if (typeof doc.createElement === 'function' && root.isConnected) {
        const probe = doc.createElement('div')
        probe.setAttribute('aria-hidden', 'true')
        probe.style.position = 'fixed'
        probe.style.top = 'var(--mn-sticky-top,0px)'
        probe.style.left = '0'
        probe.style.right = 'auto'
        probe.style.bottom = 'auto'
        probe.style.width = '0'
        probe.style.height = '0'
        probe.style.margin = '0'
        probe.style.padding = '0'
        probe.style.border = '0'
        probe.style.visibility = 'hidden'
        probe.style.pointerEvents = 'none'
        root.appendChild(probe)
        try {
          const computedTop = win.getComputedStyle(probe).top.trim()
          if (/^-?\d+(?:\.\d+)?px$/.test(computedTop)) {
            const parsed = parseFloat(computedTop)
            if (Number.isFinite(parsed)) return parsed
          }
          const rectTop = probe.getBoundingClientRect().top
          probe.style.top = '0px'
          const zeroTop = probe.getBoundingClientRect().top
          const measured = rectTop - zeroTop
          if (Number.isFinite(measured) && measured > 0) return measured
        } finally {
          probe.remove()
        }
      }

      // Safe fallback for non-layout DOM environments (e.g. jsdom).
      if (/^-?\d+(?:\.\d+)?(?:vh|svh|dvh|lvh)$/.test(trimmed)) {
        return (parseFloat(trimmed) * win.innerHeight) / 100
      }
      if (/^-?\d+(?:\.\d+)?vw$/.test(trimmed)) {
        return (parseFloat(trimmed) * win.innerWidth) / 100
      }
      if (/^-?\d+(?:\.\d+)?em$/.test(trimmed)) {
        const rootSize = parseFloat(win.getComputedStyle(root).fontSize) || base
        return parseFloat(trimmed) * rootSize
      }
      return parseCssPx(trimmed, base) ?? 0
    }

    const headerOffset = (forceMeasure = false): number => {
      if (typeof win.getComputedStyle !== 'function') return 0
      const raw = win.getComputedStyle(root).getPropertyValue('--mn-sticky-top').trim()
      if (!raw) {
        cachedStickyRaw = ''
        cachedStickyPx = 0
        return 0
      }
      if (forceMeasure || cachedStickyPx === null || raw !== cachedStickyRaw) {
        cachedStickyRaw = raw
        cachedStickyPx = measureCssLengthPx(raw)
      }
      const px = cachedStickyPx
      if (!Number.isFinite(px) || px <= 0) return 0
      return Math.min(px, win.innerHeight * 0.45)
    }
    const stripOffset = (): number => {
      if (!barStrip) return 0
      const h = barStrip.getBoundingClientRect().height
      if (!Number.isFinite(h) || h <= 0) return 0
      return Math.min(Math.round(h), Math.round(win.innerHeight * 0.35))
    }

    const scrollPanelToNote = (note: HTMLElement | null, force: boolean): void => {
      if (!panel || !note || note.parentElement !== panel) return
      const noteId = note.getAttribute('data-mn-note') ?? ''
      if (!force && noteId === lastScrolledPanelNoteId) return
      lastScrolledPanelNoteId = noteId
      const firstNote = panel.querySelector<HTMLElement>('[data-mn-note]:not([hidden])')
      if (note === firstNote) {
        panel.scrollTop = 0
        return
      }
      const panelRect = panel.getBoundingClientRect()
      const noteRect = note.getBoundingClientRect()
      const relTop =
        panelRect.height > 0 || noteRect.height > 0
          ? noteRect.top - panelRect.top + panel.scrollTop
          : Math.max(0, note.offsetTop - panel.offsetTop)
      const noteHeight = noteRect.height || note.offsetHeight || 0
      const relBottom = relTop + noteHeight
      const effectiveH =
        panel.clientHeight > 0 ? panel.clientHeight : Math.round(win.innerHeight * 0.3)
      if (
        effectiveH > 0 &&
        relTop >= panel.scrollTop &&
        relBottom <= panel.scrollTop + effectiveH
      ) {
        return
      }
      panel.scrollTop = Math.max(0, Math.round(relTop - 8))
    }

    const findActivePanelFocusNote = (): HTMLElement | null => {
      if (!panel || !panel.hasAttribute('data-mn-open')) return null
      const panelNotes = Array.from(panel.children).filter(
        (el): el is HTMLElement => el.hasAttribute('data-mn-note') && !el.hasAttribute('hidden'),
      )
      if (panelNotes.length === 0) return null
      const panelNoteById = new Map<string, HTMLElement>()
      for (const n of panelNotes) {
        const id = n.getAttribute('data-mn-note') ?? ''
        if (id) panelNoteById.set(id, n)
      }

      if (pinned) {
        const pinnedIds = words(pinned.getAttribute('data-mn-notes'))
        const pinnedTapId = pinnedIds.find(
          (id) => tapKinds.has(kindOf(id)) && panelNoteById.has(id),
        )
        if (pinnedTapId) return panelNoteById.get(pinnedTapId) ?? null
        const pinnedAnyId = pinnedIds.find((id) => panelNoteById.has(id))
        if (pinnedAnyId) return panelNoteById.get(pinnedAnyId) ?? null
      }

      const activeRow = pinned?.closest<HTMLElement>('[data-mn-row]') ?? reading
      const visibleTapIds = new Set(
        panelNotes
          .map((n) => n.getAttribute('data-mn-note') ?? '')
          .filter((id) => id && tapKinds.has(kindOf(id)) && shown.has(kindOf(id))),
      )

      if (activeRow && visibleTapIds.size > 0) {
        const bandTop = headerOffset()
        const barTop = bar ? bar.getBoundingClientRect().top : 0
        const bandBottom =
          barTop > bandTop + 40 ? barTop : Math.max(bandTop + 120, win.innerHeight - stripOffset())
        const rowTargets = Array.from(
          activeRow.querySelectorAll<HTMLElement>(
            '[data-mn-block][data-mn-notes], [data-mn-target][data-mn-notes]',
          ),
        )
        let bestNote: HTMLElement | null = null
        let bestOverlap = 0
        for (const target of rowTargets) {
          const targetTapId = words(target.getAttribute('data-mn-notes')).find((id) =>
            visibleTapIds.has(id),
          )
          if (!targetTapId) continue
          const rect = target.getBoundingClientRect()
          const top = rect.top
          const height = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : 0
          const bottom =
            Number.isFinite(rect.bottom) && rect.bottom > top ? rect.bottom : top + height
          if (!(Number.isFinite(top) && bottom > top && bottom > bandTop && top < bandBottom)) {
            continue
          }
          const overlap = Math.min(bottom, bandBottom) - Math.max(top, bandTop)
          const substantial = Math.min(24, (bottom - top) * 0.5)
          if (overlap >= substantial) {
            return panelNoteById.get(targetTapId) ?? null
          }
          if (overlap > bestOverlap) {
            bestOverlap = overlap
            bestNote = panelNoteById.get(targetTapId) ?? null
          }
        }
        if (bestNote) return bestNote
      }

      if (pendingSwitchKind) {
        const switchedNote = panelNotes.find(
          (n) => n.getAttribute('data-mn-kind') === pendingSwitchKind,
        )
        if (switchedNote) return switchedNote
      }

      return panelNotes[0] ?? null
    }

    const syncPanelScroll = (force = false): void => {
      if (!isPhone() || !panel || !panel.hasAttribute('data-mn-open')) {
        lastScrolledPanelNoteId = ''
        return
      }
      scrollPanelToNote(findActivePanelFocusNote(), force)
    }

    const intersecting = new Set<Element>()
    const read = (): void => {
      frame = 0
      if (cleanupIfDetached()) return
      if (!isPhone()) {
        syncStickyNotes()
        return
      }
      const topPad = headerOffset()
      const stripH = stripOffset()
      if (observer) {
        const topPx = Math.round(topPad)
        const expectedMargin = `${topPx > 0 ? `-${topPx}px` : '0px'} 0px ${stripH > 0 ? `-${stripH}px` : '0px'} 0px`
        if (expectedMargin !== observedMargin) ensureObserver()
      }
      const getBox = (el: HTMLElement): { top: number; bottom: number; valid: boolean } => {
        const rect = el.getBoundingClientRect()
        const top = rect.top
        const height = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : 0
        const bottom =
          Number.isFinite(rect.bottom) && rect.bottom > top ? rect.bottom : top + height
        return {
          top,
          bottom,
          valid: Number.isFinite(top) && Number.isFinite(bottom) && bottom > top,
        }
      }
      const viewBottom = Math.max(topPad + 120, win.innerHeight - stripH)
      let current: HTMLElement | null = null
      for (const { row, anchor, prose } of anchors) {
        if (anchor === prose) continue
        const anchorBox = getBox(anchor)
        const proseBox = getBox(prose)
        if (
          anchorBox.valid &&
          proseBox.valid &&
          anchorBox.bottom <= topPad + 1 &&
          proseBox.top <= topPad + 1 &&
          proseBox.bottom > topPad
        ) {
          current = row
          break
        }
      }
      if (!current) {
        current = anchors.find(({ anchor }) => intersecting.has(anchor))?.row ?? null
      }
      const docEl = doc.documentElement
      const scrollable = rows.length > 0 && docEl.scrollHeight > win.innerHeight
      const reachedBottom = scrollable && win.scrollY + win.innerHeight >= docEl.scrollHeight - 2
      if (reachedBottom) {
        atBottomScrollY = win.scrollY
      } else if (!scrollable || (atBottomScrollY !== null && win.scrollY < atBottomScrollY - 2)) {
        atBottomScrollY = null
      }
      const atBottom = reachedBottom || atBottomScrollY !== null
      if (atBottom) {
        for (let i = rows.length - 1; i >= 0; i--) {
          const r = rows[i]!.getBoundingClientRect()
          if (r.top < viewBottom) {
            current = rows[i]!
            break
          }
        }
      }
      if (!current) {
        // Mirror IntersectionObserver when IO is unavailable or between frames:
        // first anchor intersecting [topPad, viewBottom] in document order.
        if (!observer || !observerReady) {
          for (const { row, anchor } of anchors) {
            const rect = anchor.getBoundingClientRect()
            const top = Number.isFinite(rect.top) ? rect.top : row.getBoundingClientRect().top
            const height = Number.isFinite(rect.height) && rect.height > 0 ? rect.height : 1
            const bottom =
              Number.isFinite(rect.bottom) && rect.bottom > top ? rect.bottom : top + height
            if (bottom > topPad && top < viewBottom) {
              current = row
              break
            }
          }
        }
        // Deep jump where no anchor is visible: last anchor passed above topPad.
        if (!current) {
          const threshold = topPad + 1
          for (const { row, anchor } of anchors) {
            const rect = anchor.getBoundingClientRect()
            const top = Number.isFinite(rect.top) ? rect.top : row.getBoundingClientRect().top
            if (top > threshold) break
            current = row
          }
        }
      }
      current ??= rows[0] ?? null
      setReadingRow(current)
    }
    const schedule = (): void => {
      if (cleanupIfDetached()) return
      if (!frame) frame = win.requestAnimationFrame(read)
    }
    const ensureObserver = (): void => {
      if (
        cleanupIfDetached() ||
        anchors.length === 0 ||
        typeof win.IntersectionObserver !== 'function'
      )
        return
      const topPx = Math.round(headerOffset(true))
      const bottomPx = stripOffset()
      const margin = `${topPx > 0 ? `-${topPx}px` : '0px'} 0px ${bottomPx > 0 ? `-${bottomPx}px` : '0px'} 0px`
      if (observer && margin === observedMargin) return
      observer?.disconnect()
      intersecting.clear()
      observerReady = false
      observedMargin = margin
      observer = new win.IntersectionObserver(
        (entries) => {
          if (cleanupIfDetached()) return
          observerReady = true
          for (const entry of entries) {
            if (entry.isIntersecting && entry.intersectionRatio > 0) intersecting.add(entry.target)
            else intersecting.delete(entry.target)
          }
          schedule()
        },
        { rootMargin: margin },
      )
      for (const { anchor } of anchors) observer.observe(anchor)
    }
    ensureObserver()

    const onViewportChange = (): void => {
      if (cleanupIfDetached()) return
      atBottomScrollY = null
      ensureObserver()
      render()
      schedule()
      align()
    }
    const onVisibilityChange = (): void => {
      if (cleanupIfDetached()) return
      if (doc.visibilityState !== 'hidden') {
        ensureObserver()
        schedule()
        align()
      }
    }
    const onFontsReady = (): void => {
      if (cleanupIfDetached()) return
      ensureObserver()
      schedule()
      align()
    }
    const onDocKeydown = (rawEvent: Event): void => {
      const event = rawEvent as KeyboardEvent
      if (cleanupIfDetached()) return
      if (event.key !== 'Escape' || pinned === null) return
      dismissPinned()
    }
    if (isFirstTarget && typeof win.ResizeObserver === 'function') {
      layoutResizeObserver = new win.ResizeObserver(() => {
        if (cleanupIfDetached()) return
        align()
      })
      for (const row of rows) {
        const prose = row.querySelector<HTMLElement>('[data-mn-prose]')
        if (prose) layoutResizeObserver.observe(prose)
        layoutResizeObserver.observe(row)
      }
      for (const note of noteById.values()) layoutResizeObserver.observe(note)
    }
    on(doc, 'keydown', onDocKeydown)
    on(doc, 'visibilitychange', onVisibilityChange)
    if (mq && typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onViewportChange)
      teardowns.push(() => mq.removeEventListener?.('change', onViewportChange))
    }
    const onScroll = (): void => {
      if (cleanupIfDetached()) return
      if (!isPhone() && isFirstTarget) syncStickyNotes()
      schedule()
    }
    on(win, 'scroll', onScroll, { passive: true })
    on(win, 'resize', onViewportChange)
    align()
    ;(doc as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready?.then(
      onFontsReady,
      onFontsReady,
    )
    read()
    render()
  }
  return (): void => {
    for (const fn of rootDisposers.splice(0)) fn()
  }
}

/**
 * Self-running JS string for bidirectional hover/focus, keyboard nav, side/bar switch sync, 768px mobile follow/tap panel, and desktop alignment.
 *
 * Put it in the page once (see {@link marginNotesScriptTag}) or in your own
 * bundle; it attaches to every layout on the page when it runs, so place it
 * after the layout (end of `<body>`), or give the tag `defer`.
 */
export const marginNotesScript: string = `(${attachMarginNotes.toString()})(document);`

/**
 * Returns `<script data-mn-script>` wrapping {@link marginNotesScript}; place once at end of `<body>` when `layout.hasNotes` is true (no custom JS needed).
 *
 * @returns `<script data-mn-script>...</script>`.
 */
export function marginNotesScriptTag(): string {
  return `<script data-mn-script>${marginNotesScript}</script>`
}

/**
 * Finds the anchor element a `[data-mn-row]` uses for mobile reading-position
 * tracking: its first leading heading (`h1`..`h6`), or its `[data-mn-prose]`
 * container for a heading-free lead section.
 *
 * @param row - A `[data-mn-row]` element.
 * @returns The anchor element tracked by `attachMarginNotes()`.
 */
function resolveRowAnchor(row: HTMLElement): HTMLElement {
  return (
    row.querySelector<HTMLElement>(
      '[data-mn-prose] > [data-mn-block]:first-child > :is(h1,h2,h3,h4,h5,h6)',
    ) ??
    row.querySelector<HTMLElement>('[data-mn-prose]') ??
    row
  )
}

/**
 * Measures the effective top reading-line offset in pixels from `--mn-sticky-top`
 * on a `[data-mn-root]` element (clamped to `<= 45%` of `window.innerHeight`),
 * matching the exact `IntersectionObserver` top inset used by {@link attachMarginNotes}.
 *
 * Supports plain `px`/`rem` lengths as well as CSS `calc()`, `clamp()`, `vh`,
 * and nested custom properties.
 *
 * @param root - The `[data-mn-root]` element.
 * @returns The resolved reading-line offset in pixels (`>= 0`).
 */
export function getMarginNotesReadingLineTop(root: HTMLElement): number {
  const doc = root.ownerDocument
  const win = doc?.defaultView
  if (!doc || !win || typeof win.getComputedStyle !== 'function') return 0
  const raw =
    win.getComputedStyle(root).getPropertyValue('--mn-sticky-top').trim() ||
    root.style.getPropertyValue('--mn-sticky-top').trim()
  if (!raw || raw === '0') return 0

  let px: number | null = null
  if (/^-?\d+(?:\.\d+)?px$/.test(raw)) {
    px = parseFloat(raw)
  } else {
    const base = parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16
    if (/^-?\d+(?:\.\d+)?rem$/.test(raw)) {
      px = parseFloat(raw) * base
    } else {
      if (typeof doc.createElement === 'function' && root.isConnected) {
        const probe = doc.createElement('div')
        probe.setAttribute('aria-hidden', 'true')
        probe.style.position = 'fixed'
        probe.style.top = 'var(--mn-sticky-top,0px)'
        probe.style.left = '0'
        probe.style.right = 'auto'
        probe.style.bottom = 'auto'
        probe.style.width = '0'
        probe.style.height = '0'
        probe.style.margin = '0'
        probe.style.padding = '0'
        probe.style.border = '0'
        probe.style.visibility = 'hidden'
        probe.style.pointerEvents = 'none'
        root.appendChild(probe)
        try {
          const computedTop = win.getComputedStyle(probe).top.trim()
          if (/^-?\d+(?:\.\d+)?px$/.test(computedTop)) {
            px = parseFloat(computedTop)
          } else {
            const rectTop = probe.getBoundingClientRect().top
            probe.style.top = '0px'
            const zeroTop = probe.getBoundingClientRect().top
            const delta = rectTop - zeroTop
            if (Number.isFinite(delta) && delta !== 0) px = delta
          }
        } finally {
          probe.remove()
        }
      }
      if (px === null) {
        if (/^-?\d+(?:\.\d+)?(?:vh|svh|dvh|lvh)$/.test(raw)) {
          px = (parseFloat(raw) * win.innerHeight) / 100
        } else if (/^-?\d+(?:\.\d+)?vw$/.test(raw)) {
          px = (parseFloat(raw) * win.innerWidth) / 100
        } else if (/^-?\d+(?:\.\d+)?em$/.test(raw)) {
          const rootSize = parseFloat(win.getComputedStyle(root).fontSize) || base
          px = parseFloat(raw) * rootSize
        }
      }
    }
  }
  if (px === null || !Number.isFinite(px) || px <= 0) return 0
  return Math.min(px, win.innerHeight * 0.45)
}

/** Options for {@link scrollMarginNotesSectionIntoView}. */
export interface ScrollMarginNotesSectionOptions {
  /** Scroll behavior passed to `window.scrollTo`. Defaults to `'instant'`. */
  behavior?: ScrollBehavior
  /** Extra breathing room in pixels below `--mn-sticky-top` when gap above the anchor allows it. Defaults to `8`. */
  margin?: number
}

/**
 * Scrolls a `[data-mn-row]` (or any descendant element inside a row, such as a
 * section heading) reliably into the active mobile reading position under the
 * topmost-intersecting-anchor rule.
 *
 * Ensures the previous row's anchor (for example a heading-free lead's
 * `[data-mn-prose]` container) clears strictly above `--mn-sticky-top` while
 * keeping the target section's anchor intersecting the reading band. Works
 * identically with both sticky headers (`--mn-sticky-top: calc(var(--header-height) + 1rem)`)
 * and non-sticky headers (`--mn-sticky-top: 1rem`..`1.5rem`).
 *
 * @param target - A `[data-mn-row]` element or any element inside one.
 * @param options - Optional scroll behavior and breathing margin.
 * @returns The computed vertical scroll position (`scrollY`) scrolled to.
 */
export function scrollMarginNotesSectionIntoView(
  target: HTMLElement,
  options?: ScrollMarginNotesSectionOptions,
): number {
  const doc = target.ownerDocument
  const win = doc?.defaultView
  if (!doc || !win) return 0
  const row = target.closest<HTMLElement>('[data-mn-row]') ?? target
  const root = row.closest<HTMLElement>('[data-mn-root]')
  const topPad = root ? getMarginNotesReadingLineTop(root) : 0
  const scrollY = typeof win.scrollY === 'number' ? win.scrollY : 0

  const anchor = resolveRowAnchor(row)
  const anchorRect = anchor.getBoundingClientRect()
  const anchorDocTop = scrollY + anchorRect.top

  const rows = root ? Array.from(root.querySelectorAll<HTMLElement>('[data-mn-row]')) : []
  const rowIndex = rows.indexOf(row)
  const prevRow = rowIndex > 0 ? rows[rowIndex - 1] : null
  const prevAnchor = prevRow ? resolveRowAnchor(prevRow) : null
  const prevProse = prevRow
    ? (prevRow.querySelector<HTMLElement>('[data-mn-prose]') ?? prevRow)
    : null
  const prevProseRect = prevProse?.getBoundingClientRect()
  const prevProseDocBottom =
    prevProseRect &&
    Number.isFinite(prevProseRect.top) &&
    Number.isFinite(prevProseRect.bottom) &&
    prevProseRect.bottom > prevProseRect.top
      ? scrollY + prevProseRect.bottom
      : null
  const prevAnchorRectBottom = prevAnchor
    ? scrollY + prevAnchor.getBoundingClientRect().bottom
    : null
  const prevAnchorDocBottom =
    prevProseDocBottom !== null && prevAnchorRectBottom !== null
      ? Math.max(prevProseDocBottom, prevAnchorRectBottom)
      : (prevProseDocBottom ?? prevAnchorRectBottom)

  const margin = Math.max(0, options?.margin ?? 8)
  const idealY = anchorDocTop - topPad - margin
  const maxYToKeepAnchorVisible = Math.floor(anchorDocTop - topPad) + 1
  let targetY = idealY
  if (prevAnchorDocBottom !== null) {
    const minYToClearPrev = Math.ceil(prevAnchorDocBottom - topPad) + 2
    targetY = Math.min(
      Math.max(idealY, minYToClearPrev),
      Math.max(minYToClearPrev, maxYToKeepAnchorVisible),
    )
  }
  const finalY = Math.max(0, Math.round(targetY))
  try {
    win.scrollTo?.({ top: finalY, behavior: options?.behavior ?? 'instant' })
  } catch (_error) {
    win.scrollTo?.(0, finalY)
  }
  return finalY
}
