import type { JSX, ReactNode } from 'react'
import { createContext, useContext, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'

import { useThemeMode } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'

import { WorkTrayContext } from './DockStrip.js'

/**
 * Host context provided by `ChatPanel` so child `<ChatWorkTrayItem>` elements
 * can register themselves (opening the work tray above the composer) and portal
 * their chips directly into the tray's chip row.
 */
export interface ChatWorkTrayHostValue {
  /** Mount container inside {@link WorkCard}'s chip row while visible, else `null`. */
  trayEl: HTMLElement | null
  /** Registers one mounted item; returns the cleanup unregister callback. */
  registerItem: () => () => void
}

/** Provided by `ChatPanel`; `null` outside a `ChatPanel`. */
export const ChatWorkTrayContext = createContext<ChatWorkTrayHostValue | null>(null)

/** Props for {@link ChatWorkTrayItem}. */
export interface ChatWorkTrayItemProps {
  /** Chip or status control rendered inside the chat work tray above the composer. */
  children?: ReactNode
  /** Additional classes applied to the item wrapper. */
  className?: string
}

/**
 * Composable child of `ChatPanel` that places a custom chip or control inside
 * the composer's work tray (`WorkCard`), beside the plan, background-task,
 * tests, and commit strips. Automatically opens the tray when mounted and hides
 * when a composer popup menu is open. Outside a `ChatPanel`, renders inline.
 *
 * @param props - Component props.
 * @returns The portaled work-tray item, or `null` while the tray is hidden.
 */
export function ChatWorkTrayItem({
  children,
  className,
}: ChatWorkTrayItemProps = {}): JSX.Element | null {
  const cm = getClassMap()
  const host = useContext(ChatWorkTrayContext)
  const registerItem = host?.registerItem

  useEffect(() => {
    if (!registerItem) return
    return registerItem()
  }, [registerItem])

  const content = (
    <span
      data-mol-id="chat-work-tray-item"
      className={cm.cn(className) || undefined}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
    >
      {children}
    </span>
  )

  if (!host) return content
  if (!host.trayEl) return null
  return createPortal(content, host.trayEl)
}

/**
 * The work tray: one full-width row of chips — plan, background tasks, tests,
 * uncommitted files — that sits UNDER the composer's rounded top edge like a
 * layer behind it. The row holds the sections: each is a `DockStrip` that draws
 * its chip where it stands, so the chips keep the order the sections are given
 * in, and, when its chip is open, its detail below the row; one section is open
 * at a time. The tray has a top, left and right border and no bottom edge: the
 * composer is drawn over its lower 8px.
 * @param props - Component props.
 * @param props.children - The sections (strips).
 * @returns The tray.
 */
/** Props for {@link WorkCard}. */
export interface WorkCardProps {
  /** Status chips and work-tray controls (plan, background tasks, tests, updates, commit). */
  children: ReactNode
}

/**
 * Translates vertical mouse-wheel scrolling into horizontal scrolling and
 * applies a subtle edge fade mask whenever the single-row chip strip overflows
 * horizontally. Keeps the tray strictly one row tall so dynamic chip width or
 * count changes never wrap/unwrap and flicker the chat layout.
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
export function WorkCard({ children }: WorkCardProps): JSX.Element {
  const isLight = useThemeMode() === 'light'
  const [chipsEl, setChipsEl] = useState<HTMLElement | null>(null)
  const [detailEl, setDetailEl] = useState<HTMLElement | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)

  useEffect(() => {
    if (!chipsEl) return
    return attachHorizontalTrayScroll(chipsEl)
  }, [chipsEl])

  const value = useMemo(
    () => ({
      detailEl,
      openId,
      toggle: (id: string) => setOpenId((current) => (current === id ? null : id)),
    }),
    [detailEl, openId],
  )

  const border = isLight ? '#d0d7de' : '#3d444d'

  return (
    <WorkTrayContext.Provider value={value}>
      <div
        data-mol-id="work-card"
        style={{
          flexShrink: 0,
          position: 'relative',
          boxSizing: 'border-box',
          // Tucked 3px under the composer, which is drawn on top of it (matching 3px top radius).
          marginBottom: -3,
          paddingBottom: 3,
          borderRadius: '3px 3px 0 0',
          border: `1px solid ${border}`,
          borderBottom: 'none',
          background: isLight ? '#f6f8fa' : 'rgba(255,255,255,0.04)',
        }}
      >
        <div
          ref={setChipsEl}
          data-mol-id="work-card-chips"
          style={{
            display: 'flex',
            flexWrap: 'nowrap',
            alignItems: 'center',
            gap: 6,
            padding: 6,
            overflowX: 'auto',
            overflowY: 'hidden',
            scrollbarWidth: 'none',
          }}
        >
          {children}
        </div>
        <div ref={setDetailEl} style={{ maxHeight: 220, overflowY: 'auto' }} />
      </div>
    </WorkTrayContext.Provider>
  )
}
