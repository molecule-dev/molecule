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
import {
  createContext,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type ParentProps,
  Show,
} from 'solid-js'

import { rendersNode, resolveNode, useThemeMode } from '@molecule/app-solid'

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

/**
 * Collect visible chip elements, flattening `display: contents` portal wrappers.
 * @param container - The chip row container.
 * @returns Visible chip elements inside the container.
 */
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

/** Props for {@link WorkCard} — the React prop names, React's own contract. */
export interface WorkCardProps extends ParentProps {
  /**
   * Optional primary action strip (the Commit split-button). Sits right-aligned
   * on the same row while everything fits cleanly, and drops into a dedicated
   * hairline-separated footer strip when the tray would otherwise wrap into a
   * jagged staircase.
   */
  action?: JSX.Element
  /** Quiet left-hand summary shown opposite `action` when the tray stacks into two rows. */
  actionSummary?: JSX.Element
}

/** Props for the internal {@link WorkCardFrame} rendered inside {@link WorkTrayContext}. */
interface WorkCardFrameProps extends WorkCardProps {
  /** Current theme mode accessor. */
  mode: Accessor<'light' | 'dark'>
  /** Setter for the tray's detail portal container element. */
  setDetailEl: (el: HTMLElement | null) => void
}

/**
 * Renders the work tray frame inside {@link WorkTrayContext} so both `children`
 * and `action` resolve with access to the tray context, keeping chips and
 * primary action on one row when they fit and stacking cleanly into two
 * hairline-separated rows when narrow.
 *
 * @param props - See {@link WorkCardFrameProps}.
 * @returns The work tray element.
 */
function WorkCardFrame(props: WorkCardFrameProps): JSX.Element {
  const [stacked, setStacked] = createSignal(false)
  const [cardEl, setCardEl] = createSignal<HTMLDivElement | null>(null)
  const [chipsEl, setChipsEl] = createSignal<HTMLDivElement | null>(null)
  const [actionEl, setActionEl] = createSignal<HTMLDivElement | null>(null)

  const resolvedChildren = resolveNode(() => props.children)
  const resolvedAction = resolveNode(() => props.action)
  const hasAction = createMemo(() => rendersNode(resolvedAction()))

  createEffect(() => {
    if (!hasAction()) {
      setStacked(false)
      return
    }
    // Subscribe to chip and action changes so adding/removing chips re-evaluates fit.
    resolvedChildren()
    resolvedAction()
    const card = cardEl()
    const chips = chipsEl()
    const action = actionEl()
    if (!card || !chips || !action) return

    const evaluate = (): void => {
      const available = card.clientWidth - 12 // 6px horizontal padding each side
      if (available <= 0) {
        setStacked(false)
        return
      }
      const chipChildren = collectVisibleChips(chips)
      if (chipChildren.length === 0) {
        setStacked(false)
        return
      }
      const chipsWidth =
        chipChildren.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0) +
        Math.max(0, chipChildren.length - 1) * 6
      const actionWidth = action.getBoundingClientRect().width
      const needsStack = chipsWidth + 8 + actionWidth > available
      setStacked((prev) => (prev === needsStack ? prev : needsStack))
    }

    evaluate()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(evaluate)
    ro.observe(card)
    ro.observe(chips)
    ro.observe(action)
    onCleanup(() => ro.disconnect())
  })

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
    border: `1px solid ${props.mode() === 'light' ? '#d0d7de' : '#3d444d'}`,
    'border-bottom': 'none',
    background: props.mode() === 'light' ? '#f6f8fa' : 'rgba(255,255,255,0.04)',
  })

  const divider = (): string =>
    props.mode() === 'light' ? 'rgba(208,215,222,0.75)' : 'rgba(61,68,77,0.75)'

  return (
    <div
      ref={setCardEl}
      data-mol-id="work-card"
      data-stacked={stacked() ? 'true' : undefined}
      style={frameStyle()}
    >
      <Show
        when={hasAction()}
        fallback={
          <div
            style={{
              display: 'flex',
              'flex-wrap': 'wrap',
              'align-items': 'center',
              gap: '4px 6px',
              padding: '6px',
            }}
          >
            {resolvedChildren()}
          </div>
        }
      >
        <Show
          when={stacked()}
          fallback={
            <div
              style={{
                display: 'flex',
                'flex-wrap': 'nowrap',
                'align-items': 'center',
                gap: '6px',
                padding: '6px',
              }}
            >
              <div
                ref={setChipsEl}
                data-mol-id="work-card-chips"
                style={{
                  display: 'flex',
                  'flex-wrap': 'wrap',
                  'align-items': 'center',
                  gap: '6px',
                  'min-width': '0',
                }}
              >
                {resolvedChildren()}
              </div>
              <div
                ref={setActionEl}
                style={{
                  'margin-left': 'auto',
                  'flex-shrink': '0',
                  display: 'inline-flex',
                }}
              >
                {resolvedAction()}
              </div>
            </div>
          }
        >
          <div
            ref={setChipsEl}
            data-mol-id="work-card-chips"
            style={{
              display: 'flex',
              'flex-wrap': 'wrap',
              'align-items': 'center',
              gap: '4px 6px',
              padding: '5px 6px',
            }}
          >
            {resolvedChildren()}
          </div>
          <div
            data-mol-id="work-card-action-row"
            style={{
              display: 'flex',
              'align-items': 'center',
              'justify-content': 'space-between',
              gap: '8px',
              padding: '5px 6px',
              'border-top': `1px solid ${divider()}`,
            }}
          >
            <div style={{ 'min-width': '0', flex: '1' }}>{props.actionSummary}</div>
            <div ref={setActionEl} style={{ 'flex-shrink': '0', display: 'inline-flex' }}>
              {resolvedAction()}
            </div>
          </div>
        </Show>
      </Show>
      <div ref={props.setDetailEl} style={{ 'max-height': '220px', 'overflow-y': 'auto' }} />
    </div>
  )
}

/**
 * Renders the composer work tray, keeping chips and primary action on one row
 * when they fit and stacking cleanly into two hairline-separated rows when narrow.
 *
 * @param props - See {@link WorkCardProps}.
 * @returns The work tray element.
 */
export function WorkCard(props: WorkCardProps): JSX.Element {
  const mode = useThemeMode()
  const [detailEl, setDetailEl] = createSignal<HTMLElement | null>(null)
  const [openId, setOpenId] = createSignal<string | null>(null)
  const value = {
    detailEl,
    openId,
    toggle: (id: string): void => {
      setOpenId(openId() === id ? null : id)
    },
  }
  return (
    <WorkTrayContext.Provider value={value}>
      <WorkCardFrame
        mode={mode}
        setDetailEl={setDetailEl}
        action={props.action}
        actionSummary={props.actionSummary}
      >
        {props.children}
      </WorkCardFrame>
    </WorkTrayContext.Provider>
  )
}
