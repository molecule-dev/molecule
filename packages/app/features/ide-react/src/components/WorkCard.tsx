import type { JSX, ReactNode } from 'react'
import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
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
      style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}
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
/** Collect visible chip elements, flattening `display: contents` portal wrappers. */
function collectVisibleChips(container: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = []
  for (const child of Array.from(container.children)) {
    if (!(child instanceof HTMLElement)) continue
    if (child.style.display === 'contents') {
      out.push(...collectVisibleChips(child))
      continue
    }
    if (child.getBoundingClientRect().width > 0) {
      out.push(child)
    }
  }
  return out
}

/** Props for {@link WorkCard}. */
export interface WorkCardProps {
  /** Status chips (plan, background tasks, tests, package updates, etc.). */
  children: ReactNode
  /**
   * Optional primary action strip (the Commit split-button). Sits right-aligned
   * on the same row while everything fits cleanly, and drops into a dedicated
   * hairline-separated footer strip when the tray would otherwise wrap into a
   * jagged staircase.
   */
  action?: ReactNode
  /** Quiet left-hand summary shown opposite `action` when the tray stacks into two rows. */
  actionSummary?: ReactNode
}

/**
 * Renders the composer work tray, keeping chips and primary action on one row
 * when they fit and stacking cleanly into two hairline-separated rows when narrow.
 *
 * @param props - See {@link WorkCardProps}.
 * @returns The work tray element.
 */
export function WorkCard({ children, action, actionSummary }: WorkCardProps): JSX.Element {
  const isLight = useThemeMode() === 'light'
  const [detailEl, setDetailEl] = useState<HTMLElement | null>(null)
  const [openId, setOpenId] = useState<string | null>(null)
  const [stacked, setStacked] = useState(false)
  const cardRef = useRef<HTMLDivElement | null>(null)
  const chipsMeasureRef = useRef<HTMLDivElement | null>(null)
  const actionMeasureRef = useRef<HTMLDivElement | null>(null)

  const value = useMemo(
    () => ({
      detailEl,
      openId,
      toggle: (id: string) => setOpenId((current) => (current === id ? null : id)),
    }),
    [detailEl, openId],
  )

  useLayoutEffect(() => {
    if (!action) {
      setStacked(false)
      return
    }
    const cardEl = cardRef.current
    const chipsEl = chipsMeasureRef.current
    const actionEl = actionMeasureRef.current
    if (!cardEl || !chipsEl || !actionEl) return

    const evaluate = (): void => {
      const available = cardEl.clientWidth - 12 // 6px horizontal padding each side
      if (available <= 0) {
        setStacked(false)
        return
      }
      const chipChildren = collectVisibleChips(chipsEl)
      if (chipChildren.length === 0) {
        setStacked(false)
        return
      }
      const chipsWidth =
        chipChildren.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0) +
        Math.max(0, chipChildren.length - 1) * 6
      const actionWidth = actionEl.getBoundingClientRect().width
      const needsStack = chipsWidth + 8 + actionWidth > available
      setStacked((prev) => (prev === needsStack ? prev : needsStack))
    }

    evaluate()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(evaluate)
    ro.observe(cardEl)
    ro.observe(chipsEl)
    ro.observe(actionEl)
    return () => ro.disconnect()
  }, [action, children])

  const border = isLight ? '#d0d7de' : '#3d444d'
  const divider = isLight ? 'rgba(208,215,222,0.75)' : 'rgba(61,68,77,0.75)'

  return (
    <WorkTrayContext.Provider value={value}>
      <div
        ref={cardRef}
        data-mol-id="work-card"
        data-stacked={stacked ? 'true' : undefined}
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
        {action ? (
          stacked ? (
            <>
              <div
                ref={chipsMeasureRef}
                data-mol-id="work-card-chips"
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: '4px 6px',
                  padding: '5px 6px',
                }}
              >
                {children}
              </div>
              <div
                data-mol-id="work-card-action-row"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '5px 6px',
                  borderTop: `1px solid ${divider}`,
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>{actionSummary}</div>
                <div ref={actionMeasureRef} style={{ flexShrink: 0, display: 'inline-flex' }}>
                  {action}
                </div>
              </div>
            </>
          ) : (
            <div
              style={{
                display: 'flex',
                flexWrap: 'nowrap',
                alignItems: 'center',
                gap: 6,
                padding: 6,
              }}
            >
              <div
                ref={chipsMeasureRef}
                data-mol-id="work-card-chips"
                style={{
                  display: 'flex',
                  flexWrap: 'wrap',
                  alignItems: 'center',
                  gap: 6,
                  minWidth: 0,
                }}
              >
                {children}
              </div>
              <div
                ref={actionMeasureRef}
                style={{ marginLeft: 'auto', flexShrink: 0, display: 'inline-flex' }}
              >
                {action}
              </div>
            </div>
          )
        ) : (
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              gap: '4px 6px',
              padding: 6,
            }}
          >
            {children}
          </div>
        )}
        <div ref={setDetailEl} style={{ maxHeight: 220, overflowY: 'auto' }} />
      </div>
    </WorkTrayContext.Provider>
  )
}
