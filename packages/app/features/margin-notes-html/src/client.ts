/**
 * Makes every rendered layout on the page interactive: the switches show and
 * hide their kind (desktop and phone switches stay in step), hovering or
 * focusing a block emphasises its notes and hovering a note tints the blocks
 * it covers, notes line up with the first line they cover, and on a phone the
 * bottom panel follows the section being read and a tap on a block pins its
 * notes (a second tap, or "Hide notes", lets go). Safe to call more than once.
 *
 * This function is self-contained (no imports, no module state), so
 * {@link marginNotesScript} ships it to the browser as a plain string.
 *
 * @param doc - The document to attach to (default: the global `document`).
 */
export function attachMarginNotes(doc: Document = document): void {
  const win = doc.defaultView
  if (!win) return
  const READING_LINE = 0.35
  const roots = Array.from(doc.querySelectorAll<HTMLElement>('[data-mn-root][data-mn-has-notes]'))
  for (const root of roots) {
    if (root.hasAttribute('data-mn-attached')) continue
    root.setAttribute('data-mn-attached', '')
    const words = (s: string | null): string[] => (s ?? '').split(' ').filter(Boolean)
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

    const blocks = Array.from(root.querySelectorAll<HTMLElement>('[data-mn-block][data-mn-notes]'))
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
    let reading: HTMLElement | null = rows[0] ?? null

    const hoveredBlocks = new Set<HTMLElement>()
    const focusedBlocks = new Set<HTMLElement>()
    const hoveredNotes = new Set<HTMLElement>()
    const focusedNotes = new Set<HTMLElement>()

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
        const accent = note.style.getPropertyValue('--mn-note-accent')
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

    // Room at the end of the PAGE for the bar and its open panel, so nothing
    // below the text — the site's footer included — ends up under the bar. It
    // follows the bar's real size: the panel opens with a height transition, so
    // one measurement on the next frame caught it half open and reserved too
    // little (x291, 2026-09-28: the footer's last line sat under the open panel).
    const reserve = (): void => {
      if (bar) doc.documentElement.style.setProperty('--mn-bar-space', `${bar.offsetHeight + 16}px`)
    }
    if (bar && typeof win.ResizeObserver === 'function')
      new win.ResizeObserver(reserve).observe(bar)
    bar?.addEventListener('transitionend', reserve)

    const render = (): void => {
      const phone = isPhone()
      for (const sw of switches) {
        sw.setAttribute('aria-checked', String(shown.has(sw.getAttribute('data-mn-kind') ?? '')))
      }
      if (!phone) {
        pinned = null
        for (const note of noteById.values()) restoreToGutter(note)
        if (panel) panel.removeAttribute('data-mn-open')
        if (dismiss) dismiss.hidden = true
        for (const b of blocks) b.removeAttribute('data-mn-pinned')
        syncEmphasis()
        syncTint()
        reserve()
        return
      }

      const ids = pinned
        ? words(pinned.getAttribute('data-mn-notes'))
        : words(reading?.getAttribute('data-mn-row-notes') ?? '').filter(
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
        if (isShown(kind) || (pinned !== null && tapKinds.has(kind))) {
          visibleSet.add(id)
          visibleOrder.push(id)
        }
      }

      for (const [id, note] of noteById) {
        if (!visibleSet.has(id)) restoreToGutter(note)
      }

      if (panel) {
        const desired = visibleOrder
          .map((id) => noteById.get(id))
          .filter((n): n is HTMLElement => Boolean(n))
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

      if (dismiss) dismiss.hidden = pinned === null
      for (const b of blocks) b.toggleAttribute('data-mn-pinned', b === pinned)
      syncEmphasis()
      syncTint()
      reserve()
    }

    // A pinned block stays where the reader can tap it again: the panel opens
    // over the lower part of the screen, and a long note (a whole prompt) once
    // grew it over the paragraph just tapped, so the second tap hit the panel
    // and the prompt could not be dismissed (x426, 2026-09-29). Measured after
    // the panel's height transition, and only if the block ended up under the bar.
    const reveal = (block: HTMLElement): void => {
      if (!bar || !isPhone()) return
      win.setTimeout(() => {
        if (pinned !== block) return
        const barTop = bar.getBoundingClientRect().top
        const r = block.getBoundingClientRect()
        const reach = r.top + Math.min(r.height, 80)
        if (barTop > 0 && reach > barTop - 8) win.scrollBy(0, reach - barTop + 16)
      }, 250)
    }

    for (const sw of switches) {
      sw.addEventListener('click', () => {
        const kind = sw.getAttribute('data-mn-kind') ?? ''
        if (shown.has(kind)) shown.delete(kind)
        else shown.add(kind)
        render()
      })
    }

    // The two-way relationship: a block emphasises its notes; a note tints its blocks.
    // Hover and keyboard focus are tracked independently so moving the pointer
    // never clears an active focus state.
    for (const block of blocks) {
      block.addEventListener('mouseenter', () => {
        hoveredBlocks.add(block)
        syncEmphasis()
      })
      block.addEventListener('mouseleave', () => {
        hoveredBlocks.delete(block)
        syncEmphasis()
      })
      block.addEventListener('focus', () => {
        focusedBlocks.add(block)
        syncEmphasis()
      })
      block.addEventListener('blur', () => {
        focusedBlocks.delete(block)
        syncEmphasis()
      })
      block.addEventListener('click', (event) => {
        if (!isPhone()) return
        if ((event.target as Element | null)?.closest('a, button, input, select, textarea')) return
        if (win.getSelection?.()?.toString()) return
        pinned = pinned === block ? null : block
        render()
        if (pinned === block) reveal(block)
      })
      block.addEventListener('keydown', (event) => {
        if (!isPhone()) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        if (event.altKey || event.ctrlKey || event.metaKey) return
        if (
          (event.target as Element | null)?.closest('a, button, input, select, textarea') ||
          (event.target as HTMLElement | null)?.isContentEditable
        )
          return
        event.preventDefault()
        pinned = pinned === block ? null : block
        render()
        if (pinned === block) reveal(block)
      })
    }
    for (const note of noteById.values()) {
      note.addEventListener('mouseenter', () => {
        hoveredNotes.add(note)
        syncTint()
      })
      note.addEventListener('mouseleave', () => {
        hoveredNotes.delete(note)
        syncTint()
      })
      note.addEventListener('focus', () => {
        focusedNotes.add(note)
        syncTint()
      })
      note.addEventListener('blur', () => {
        focusedNotes.delete(note)
        syncTint()
      })
    }
    dismiss?.addEventListener('click', () => {
      pinned = null
      render()
    })

    // Phone: the section being read is the last row whose top has passed the
    // reading line inside the visible viewport between any sticky header
    // (`--mn-sticky-top`) and the stable bottom switch strip — measured from
    // existing row positions (no synthetic prose anchors), so partial scrolling,
    // bottom-of-page short sections, empty sections, and deep jumps all land on
    // the section the reader is looking at without oscillating when the open
    // panel changes height.
    const barStrip = bar?.querySelector<HTMLElement>('[data-mn-switches="bar"]') ?? null
    const headerOffset = (): number => {
      if (typeof win.getComputedStyle !== 'function') return 0
      const raw = win.getComputedStyle(root).getPropertyValue('--mn-sticky-top').trim()
      if (!raw) return 0
      let px = 0
      if (raw.endsWith('px')) px = parseFloat(raw)
      else if (raw.endsWith('rem')) {
        const base = parseFloat(win.getComputedStyle(doc.documentElement).fontSize) || 16
        px = parseFloat(raw) * base
      }
      if (!Number.isFinite(px) || px <= 0) return 0
      return Math.min(px, win.innerHeight * 0.45)
    }
    let frame = 0
    const read = (): void => {
      frame = 0
      const topPad = headerOffset()
      const stripH = barStrip ? barStrip.getBoundingClientRect().height : 0
      const viewBottom = Math.max(topPad + 120, win.innerHeight - stripH)
      const line = topPad + (viewBottom - topPad) * READING_LINE
      let current: HTMLElement | null = rows[0] ?? null
      for (const row of rows) {
        if (row.getBoundingClientRect().top > line) break
        current = row
      }
      const docEl = doc.documentElement
      if (
        rows.length > 0 &&
        docEl.scrollHeight > win.innerHeight &&
        win.scrollY + win.innerHeight >= docEl.scrollHeight - 2
      ) {
        for (let i = rows.length - 1; i >= 0; i--) {
          const r = rows[i]!.getBoundingClientRect()
          if (r.top < viewBottom) {
            current = rows[i]!
            break
          }
        }
      }
      if (current !== reading) {
        reading = current
        if (!pinned) render()
      }
    }
    const schedule = (): void => {
      if (!frame) frame = win.requestAnimationFrame(read)
    }
    if (rows.length > 0 && typeof win.IntersectionObserver === 'function') {
      const observer = new win.IntersectionObserver(schedule, {
        rootMargin: '0px 0px -25% 0px',
      })
      for (const row of rows) observer.observe(row)
    }

    // A row that opens on a heading starts its text below the row's top; push
    // the notes down by the same distance so a note lines up with the first
    // line it covers, not the margin above it. Descend through bare wrapper
    // divs (e.g. rendered HTML containers) so the heading's real top is used.
    const align = (): void => {
      for (const row of rows) {
        const sticky = row.querySelector<HTMLElement>('[data-mn-sticky]')
        const first = row.querySelector<HTMLElement>('[data-mn-block]')
        if (!sticky || !first) continue
        let target: HTMLElement =
          (first.querySelector(':scope > :not([data-mn-mark])') as HTMLElement | null) ?? first
        for (let depth = 0; depth < 5; depth++) {
          const tag = target.tagName.toUpperCase()
          if (tag !== 'DIV' && tag !== 'SPAN') break
          const hasDirectText = Array.from(target.childNodes).some(
            (n) => n.nodeType === 3 && (n.textContent ?? '').trim().length > 0,
          )
          if (hasDirectText) break
          const inner = target.querySelector<HTMLElement>(':scope > :not([data-mn-mark])')
          if (!inner) break
          target = inner
        }
        const offset = Math.max(
          0,
          Math.round(target.getBoundingClientRect().top - row.getBoundingClientRect().top),
        )
        sticky.style.setProperty('--mn-offset', `${offset}px`)
      }
    }

    const onViewportChange = (): void => {
      render()
      schedule()
      align()
    }
    mq?.addEventListener?.('change', onViewportChange)
    win.addEventListener('scroll', schedule, { passive: true })
    win.addEventListener('resize', onViewportChange)
    align()
    ;(doc as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready?.then(align, align)
    read()
    render()
  }
}

/**
 * The browser script: {@link attachMarginNotes} as a string that runs itself.
 * Put it in the page once (see {@link marginNotesScriptTag}) or in your own
 * bundle; it attaches to every layout on the page when it runs, so place it
 * after the layout (end of `<body>`), or give the tag `defer`.
 */
export const marginNotesScript = `(${attachMarginNotes.toString()})(document);`

/**
 * The browser script as a `<script>` element.
 *
 * @returns `<script>…</script>`.
 */
export function marginNotesScriptTag(): string {
  return `<script data-mn-script>${marginNotesScript}</script>`
}
