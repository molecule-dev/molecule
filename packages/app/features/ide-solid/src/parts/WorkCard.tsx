/**
 * The work tray: one full-width row of chips — plan, background tasks, tests,
 * uncommitted files — that sits UNDER the composer's rounded top edge like a
 * layer behind it. The row holds the sections: each is a `DockStrip` that draws
 * its chip where it stands, so the chips keep the order the sections are given
 * in, and, when its chip is open, its detail below the row; one section is open
 * at a time. The tray has a top, left and right border and no bottom edge: the
 * composer is drawn over its lower 8px.
 *
 * Solid counterpart of `@molecule/app-ide-react`'s `WorkCard` (see that file
 * for the design notes): the same DOM for the same input, the same tray
 * state. The strips are `props.children`; the tray provides
 * `WorkTrayContext` (its fields are accessors, as the Solid `DockStrip` reads
 * them) and renders the header element (which holds the children) and the
 * detail element inside one bordered frame. The component is a part (React renders it
 * inside ChatPanel without exporting it), so it lives in `src/parts/`.
 *
 * @module
 */

import type { Accessor, JSX } from 'solid-js'
import { createContext, createEffect, createSignal, onCleanup } from 'solid-js'

import { useThemeMode } from '@molecule/app-solid'

import { WorkTrayContext } from './DockStrip.jsx'

/**
 * Host context provided by `ChatPanel` so child `<ChatWorkTrayItem>` elements
 * can register themselves (opening the work tray above the composer) and portal
 * their chips directly into the tray's chip row.
 */
export interface ChatWorkTrayHostValue {
  /** Mount container inside {@link WorkCard}'s chip row while visible, else `null`. */
  trayEl: Accessor<HTMLElement | null>
  /** Registers one mounted item; returns the cleanup unregister callback. */
  registerItem: () => () => void
}

/** Provided by `ChatPanel`; `null` outside a `ChatPanel`. */
export const ChatWorkTrayContext = createContext<ChatWorkTrayHostValue | null>(null)

/** Props for {@link WorkCard} — the React prop names, React's own contract. */
export interface WorkCardProps {
  /** Status chips and work-tray controls (plan, background tasks, tests, updates, commit). */
  children?: JSX.Element
}

/**
 * Translates vertical mouse-wheel scrolling into horizontal scrolling and
 * applies a subtle edge fade mask whenever the single-row chip strip overflows
 * horizontally, preventing vertical wrapping flicker.
 *
 * @param el - The `work-card-chips` scroll container.
 * @returns Cleanup callback removing listeners and observers.
 */
function attachHorizontalTrayScroll(el: HTMLElement): () => void {
  const syncFade = (): void => {
    const canLeft = el.scrollLeft > 1
    const canRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    const mask =
      canLeft && canRight
        ? 'linear-gradient(to right, transparent, #000 14px, #000 calc(100% - 14px), transparent)'
        : canLeft
          ? 'linear-gradient(to right, transparent, #000 14px, #000)'
          : canRight
            ? 'linear-gradient(to right, #000, #000 calc(100% - 14px), transparent)'
            : ''
    el.style.maskImage = mask
    el.style.webkitMaskImage = mask
  }
  const onWheel = (e: WheelEvent): void => {
    if (el.scrollWidth <= el.clientWidth) return
    if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
      el.scrollLeft += e.deltaY
      e.preventDefault()
    }
  }
  syncFade()
  el.addEventListener('scroll', syncFade, { passive: true })
  el.addEventListener('wheel', onWheel, { passive: false })
  const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncFade) : null
  ro?.observe(el)
  const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(syncFade) : null
  mo?.observe(el, { childList: true, subtree: true, characterData: true })
  return () => {
    el.removeEventListener('scroll', syncFade)
    el.removeEventListener('wheel', onWheel)
    ro?.disconnect()
    mo?.disconnect()
  }
}

/**
 * Renders the composer work tray as one cohesive single-line horizontal row of
 * chips and controls with symmetric 6px spacing (horizontally scrollable without
 * vertical wrapping flicker), plus a shared detail drawer underneath when a strip
 * is expanded.
 *
 * @param props - See {@link WorkCardProps}.
 * @returns The work tray element.
 */
export function WorkCard(props: WorkCardProps): JSX.Element {
  const mode = useThemeMode()
  const [chipsEl, setChipsEl] = createSignal<HTMLElement | null>(null)
  const [detailEl, setDetailEl] = createSignal<HTMLElement | null>(null)
  const [openId, setOpenId] = createSignal<string | null>(null)

  createEffect(() => {
    const el = chipsEl()
    if (!el) return
    onCleanup(attachHorizontalTrayScroll(el))
  })

  const value = {
    detailEl,
    openId,
    toggle: (id: string): void => {
      setOpenId(openId() === id ? null : id)
    },
  }

  // The frame's style, built at render the way React builds its style object:
  // one object through Solid's style diff, so the declarations apply in key
  // order (the shorthand before the border-bottom that folds its bottom side
  // away). A style literal with static keys is folded into the compiled
  // template and re-set AFTER the dynamic ones, which would clobber the
  // border-bottom with the border shorthand.
  const frameStyle = (): JSX.CSSProperties => ({
    'flex-shrink': '0',
    position: 'relative',
    'box-sizing': 'border-box',
    // Tucked 3px under the composer, which is drawn on top of it (matching 3px top radius).
    'margin-bottom': '-3px',
    'padding-bottom': '3px',
    'border-radius': '3px 3px 0 0',
    border: `1px solid ${mode() === 'light' ? '#d0d7de' : '#3d444d'}`,
    'border-bottom': 'none',
    background: mode() === 'light' ? '#f6f8fa' : 'rgba(255,255,255,0.04)',
  })

  return (
    <WorkTrayContext.Provider value={value}>
      <div data-mol-id="work-card" style={frameStyle()}>
        <div
          ref={setChipsEl}
          data-mol-id="work-card-chips"
          style={{
            display: 'flex',
            'flex-wrap': 'nowrap',
            'align-items': 'center',
            gap: '6px',
            padding: '6px',
            'overflow-x': 'auto',
            'overflow-y': 'hidden',
            'scrollbar-width': 'none',
          }}
        >
          {props.children}
        </div>
        <div ref={setDetailEl} style={{ 'max-height': '220px', 'overflow-y': 'auto' }} />
      </div>
    </WorkTrayContext.Provider>
  )
}
