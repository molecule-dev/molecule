/**
 * The strips stacked above the composer — working plan, background tasks, tests,
 * uncommitted files — are one family. {@link DockStrip} is their shared chrome
 * (hairline top border, chevron, muted label, right-hand actions, indented
 * detail) and {@link StatusMark} is their shared status icon, so they cannot
 * drift apart.
 *
 * @module
 */

import type { JSX, ReactNode } from 'react'
import { createContext, useContext, useId } from 'react'
import { createPortal } from 'react-dom'

import { useThemeMode } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { moleculeSpinnerMarkSvg } from '@molecule/app-ui'

const MARK_SIZE = 16

/**
 * The one-row work tray (see WorkCard). When a {@link DockStrip} sits inside
 * it, the strip draws a compact chip where it stands — the tray's chip row holds
 * the strips, so the chips keep the strips' order — and, while it is the open
 * one, its detail into `detailEl`, so every section shares a single row instead
 * of stacking one bar each.
 */
export interface WorkTrayValue {
  /** Where the open section's detail goes. Null until the tray has mounted. */
  detailEl: HTMLElement | null
  /** The open section's `molId`, if any. */
  openId: string | null
  /** Open this section (or close it, when it is already the open one). */
  toggle: (id: string) => void
}

/** Provided by the work tray; absent when a strip stands alone. */
export const WorkTrayContext = createContext<WorkTrayValue | null>(null)

/** The states a strip row can be in. */
export type StatusMarkState = 'done' | 'active' | 'todo' | 'failed' | 'waiting' | 'stopped'

/**
 * One status icon for every strip row: the landing page's green check circle
 * when done, the platform's molecule spinner while active, a red crossed circle
 * when failed, an empty ring when still to do.
 * @param props - Component props.
 * @param props.state - The row's state.
 * @param props.size - Pixel size (default 16).
 * @returns The icon.
 */
export function StatusMark({
  state,
  size = MARK_SIZE,
}: {
  state: StatusMarkState
  size?: number
}): JSX.Element {
  const isLight = useThemeMode() === 'light'
  const gradientId = `mol-mark-spinner-${useId().replace(/[:]/g, '')}`
  if (state === 'active') {
    return (
      <span
        aria-hidden
        style={{ display: 'inline-flex', flexShrink: 0 }}
        dangerouslySetInnerHTML={{ __html: moleculeSpinnerMarkSvg({ size, gradientId }) }}
      />
    )
  }
  if (state === 'todo') {
    return (
      <span
        aria-hidden
        style={{
          display: 'inline-block',
          flexShrink: 0,
          boxSizing: 'border-box',
          width: size,
          height: size,
          borderRadius: '50%',
          border: `1.5px solid ${isLight ? '#afb8c1' : '#6e7681'}`,
        }}
      />
    )
  }
  if (state === 'waiting' || state === 'stopped') {
    // Not running: a still ring that says why — a question mark when the person
    // has to answer, a dash when the work simply stopped.
    const ink =
      state === 'waiting' ? (isLight ? '#9a6700' : '#e3b341') : isLight ? '#6e7781' : '#8b949e'
    return (
      <span
        aria-hidden
        style={{
          display: 'inline-flex',
          flexShrink: 0,
          alignItems: 'center',
          justifyContent: 'center',
          boxSizing: 'border-box',
          width: size,
          height: size,
          borderRadius: '50%',
          border: `1px solid ${ink}`,
          color: ink,
          fontSize: size * 0.7,
          fontWeight: 700,
          lineHeight: 1,
        }}
      >
        {state === 'waiting' ? '?' : '–'}
      </span>
    )
  }
  const failed = state === 'failed'
  const ink = failed ? (isLight ? '#cf222e' : '#f47067') : isLight ? '#1e7a00' : '#5bb98c'
  const tint = failed
    ? isLight
      ? 'rgba(207, 34, 46, 0.1)'
      : 'rgba(244, 112, 103, 0.16)'
    : isLight
      ? 'rgba(30, 122, 0, 0.12)'
      : 'rgba(91, 185, 140, 0.16)'
  return (
    <span
      aria-hidden
      style={{
        display: 'inline-flex',
        flexShrink: 0,
        alignItems: 'center',
        justifyContent: 'center',
        boxSizing: 'border-box',
        width: size,
        height: size,
        borderRadius: '50%',
        border: `1px solid ${ink}`,
        color: ink,
        background: tint,
      }}
    >
      <svg
        width={size * 0.56}
        height={size * 0.56}
        viewBox="0 0 10 10"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d={failed ? 'M2.5 2.5 7.5 7.5M7.5 2.5 2.5 7.5' : 'M2 5.2 4 7.2 8 3'} />
      </svg>
    </span>
  )
}

/** Props for {@link DockStrip}. */
export interface DockStripProps {
  /** `data-mol-id` of the strip root. */
  molId: string
  /** `data-mol-id` of the header row's overlay disclosure button. */
  toggleMolId?: string
  /** Whether the detail is shown. */
  expanded: boolean
  /** Toggle the detail. */
  onToggle: () => void
  /** Open a full view directly instead of disclosing inline detail. */
  onActivate?: () => void
  /** Leading icon, before the label. */
  icon?: ReactNode
  /** The strip's one-line summary. */
  label: ReactNode
  /** Use an icon-only disclosure when the adjacent action already carries the summary. */
  hideLabel?: boolean
  /** A shorter label for the tray chip (defaults to `label`). */
  chipLabel?: ReactNode
  /** Hover text for the tray chip. */
  chipTitle?: string
  /** Quieter text after the label (the thing in flight). */
  hint?: ReactNode
  /** Right-hand readout and action buttons; they sit above the disclosure overlay and take their own clicks. */
  actions?: ReactNode
  /** Secondary actions: at the top of the open detail in the tray, beside `actions` when standalone. */
  detailActions?: ReactNode
  /** Placement in the work tray row (`end` pushes the strip to the right edge). */
  align?: 'start' | 'end'
  /**
   * When set inside a work tray, fuses the disclosure arrow onto the right edge
   * of `actions` as a split button in that semantic color.
   */
  splitColor?: 'primary' | 'success'
  /** Extra attributes for the root (e.g. a tone `data-*`). */
  rootProps?: Record<string, string>
  /** The detail shown when expanded. */
  children?: ReactNode
}

/**
 * Shared chrome for the strips above the composer.
 *
 * A standalone strip's header row is shared chrome, not one control: its
 * `actions` slot holds real buttons, and a button may not contain controls
 * (`nested-interactive`). So the row is a plain container (its layout kept)
 * whose FIRST child is an empty, transparent native button over the whole
 * row — the disclosure control. Native buttons turn Enter and Space into a
 * click themselves, so the row carries no keyboard handler; inner controls sit
 * in a `position: relative` wrapper that paints above the overlay and takes
 * its own clicks. The overlay carries the row's `data-mol-id`, so existing
 * selectors keep working. Inside a work tray the chip is that same pattern's
 * control without a sibling actions wrapper needing protection.
 * @param props - See {@link DockStripProps}.
 * @returns The strip.
 */
export function DockStrip({
  molId,
  toggleMolId,
  expanded,
  onToggle,
  onActivate,
  icon,
  label,
  hideLabel = false,
  chipLabel: chipLabelProp,
  chipTitle,
  hint: hintProp,
  actions: actionsProp,
  detailActions: detailActionsProp,
  align = 'start',
  splitColor,
  rootProps,
  children: childrenProp,
}: DockStripProps): JSX.Element | null {
  // A node prop that renders nothing (an empty list, `cond && …` that became false) is read as
  // one that was not passed: no empty detail, no empty actions wrapper, the label for the chip.
  const chipLabel = slot(chipLabelProp)
  const hint = slot(hintProp)
  const actions = slot(actionsProp)
  const detailActions = slot(detailActionsProp)
  const children = slot(childrenProp)
  const cm = getClassMap()
  const tray = useContext(WorkTrayContext)
  // Names the overlay disclosure button via `aria-labelledby` (its label span).
  const labelId = useId()
  if (tray) {
    const open = !onActivate && tray.openId === molId
    const splitOpenBg =
      splitColor === 'success'
        ? 'color-mix(in srgb, var(--mol-color-success, #16a34a) 40%, transparent)'
        : 'color-mix(in srgb, var(--mol-color-primary, #4070e0) 40%, transparent)'
    return (
      <>
        <div
          data-mol-id={molId}
          {...rootProps}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            flexShrink: 0,
            ...(splitColor ? {} : { gap: 6 }),
            maxWidth: '100%',
            ...(align === 'end' ? { marginLeft: 'auto' } : {}),
          }}
        >
          {splitColor ? (
            <>
              {actions}
              <button
                /* mol-bespoke-button: split disclosure cap — keeps cm.button() chrome, squares the left seam facing its paired action, and sizes to a 26px square around the chevron */
                type="button"
                data-mol-id={toggleMolId}
                aria-expanded={onActivate ? undefined : open}
                aria-label={typeof label === 'string' ? label : undefined}
                title={chipTitle ?? (typeof label === 'string' ? label : undefined)}
                className={cm.cn(
                  cm.button({ variant: 'solid', color: splitColor, size: 'xs' }),
                  cm.touchTargetCompact,
                )}
                data-state={open ? 'open' : 'closed'}
                onClick={() => (onActivate ? onActivate() : tray.toggle(molId))}
                style={{
                  borderTopLeftRadius: 0,
                  borderBottomLeftRadius: 0,
                  paddingLeft: 7,
                  paddingRight: 7,
                  ...(open ? { background: splitOpenBg } : {}),
                }}
              >
                {typeof label !== 'string' && <span className={cm.srOnly}>{label}</span>}
                <svg
                  aria-hidden
                  width="10"
                  height="10"
                  viewBox="0 0 12 12"
                  style={{
                    flexShrink: 0,
                    opacity: 0.85,
                    transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
                    transition: 'transform 120ms',
                  }}
                >
                  <path
                    d="M3 4.5l3 3 3-3"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.5"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>
            </>
          ) : (
            <>
              <div
                role="button"
                tabIndex={0}
                data-mol-id={toggleMolId}
                aria-expanded={onActivate ? undefined : open}
                aria-label={hideLabel && typeof label === 'string' ? label : undefined}
                title={chipTitle ?? (hideLabel && typeof label === 'string' ? label : undefined)}
                className={cm.cn(
                  cm.button({ variant: 'ghost', color: 'secondary', size: 'xs' }),
                  cm.touchTargetCompact,
                )}
                data-state={open ? 'open' : 'closed'}
                onClick={() => (onActivate ? onActivate() : tray.toggle(molId))}
                onKeyDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    if (onActivate) onActivate()
                    else tray.toggle(molId)
                  }
                }}
                /* mol-bespoke-button: a work-tray CHIP — status icon and short label that
                     opens its section's detail; a disclosure toggle, not a CTA. */
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 6,
                  minWidth: 0,
                  ...(open
                    ? {
                        boxShadow: 'inset 0 0 0 1px rgba(128,128,128,0.45)',
                        background: 'rgba(128,128,128,0.12)',
                      }
                    : {}),
                }}
              >
                {icon}
                {hideLabel ? (
                  <svg aria-hidden width="12" height="12" viewBox="0 0 16 16">
                    <path
                      d={open ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'}
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.5"
                    />
                  </svg>
                ) : (
                  <>
                    <span
                      className={cm.cn(cm.textMuted, cm.textSize('sm'))}
                      style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
                    >
                      {chipLabel ?? label}
                    </span>
                    {!onActivate && (
                      <svg
                        aria-hidden
                        width="10"
                        height="10"
                        viewBox="0 0 12 12"
                        style={{
                          flexShrink: 0,
                          opacity: 0.65,
                          transform: open ? 'rotate(180deg)' : 'rotate(0deg)',
                          transition: 'transform 120ms',
                        }}
                      >
                        <path
                          d="M3 4.5l3 3 3-3"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    )}
                  </>
                )}
              </div>
              {actions}
            </>
          )}
        </div>
        {open && (children !== undefined || detailActions !== undefined) && tray.detailEl
          ? createPortal(
              <div
                data-mol-id={`${molId}-detail`}
                style={{
                  borderTop: '1px solid rgba(128,128,128,0.18)',
                  padding: 6,
                }}
              >
                {detailActions !== undefined ? (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                    {detailActions}
                  </div>
                ) : null}
                {children}
              </div>,
              tray.detailEl,
            )
          : null}
      </>
    )
  }
  return (
    <div
      data-mol-id={molId}
      {...rootProps}
      style={{ borderTop: '1px solid rgba(128,128,128,0.15)', padding: '8px 8px 8px 10px' }}
    >
      <div
        className={cm.cn(
          cm.button({ variant: 'ghost', color: 'secondary', size: 'xs' }),
          cm.touchTargetCompact,
          cm.position('relative'),
        )}
        /* mol-bespoke-button: the strip's HEADER ROW — chevron, label and
           actions on one disclosure line. The disclosure control is the
           transparent overlay button below it, so the row's real buttons paint
           above that button and take their own clicks. */
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          cursor: 'pointer',
        }}
      >
        <button
          type="button"
          data-mol-id={toggleMolId}
          aria-expanded={onActivate ? undefined : expanded}
          aria-labelledby={hideLabel ? undefined : labelId}
          aria-label={hideLabel && typeof label === 'string' ? label : undefined}
          onClick={onActivate ?? onToggle}
          /* mol-bespoke-button: the whole row is the disclosure's hit area, not
             a CTA — an empty, transparent button over the row; the inline
             background/border/padding are native resets. A `hideLabel` toggle
             whose label is a NODE (not a string) has no text to name it, so
             the node renders inside in a visually hidden wrapper — its text
             names the button without changing the row's pixels. */
          className={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
          style={{ background: 'transparent', border: 'none', padding: 0 }}
        >
          {hideLabel && typeof label !== 'string' && <span className={cm.srOnly}>{label}</span>}
        </button>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          {!onActivate && (
            <svg
              xmlns="http://www.w3.org/2000/svg"
              viewBox="0 0 16 16"
              width="12"
              height="12"
              aria-hidden
              style={{
                transform: expanded ? 'rotate(90deg)' : 'rotate(0deg)',
                transition: 'transform 120ms',
                opacity: 0.5,
                flexShrink: 0,
              }}
            >
              <path
                d="M6 4l4 4-4 4"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          )}
          {icon}
          {!hideLabel && (
            <span
              id={labelId}
              className={cm.cn(cm.textMuted, cm.textSize('xs'))}
              style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
            >
              {label}
            </span>
          )}
          {hint !== undefined ? (
            <span
              className={cm.cn(cm.textMuted, cm.textSize('xs'))}
              style={{
                opacity: 0.75,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                minWidth: 0,
              }}
            >
              {hint}
            </span>
          ) : null}
        </div>
        {actions !== undefined || detailActions !== undefined ? (
          <div
            className={cm.position('relative')}
            style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}
          >
            {actions}
            {detailActions}
          </div>
        ) : null}
      </div>
      {!onActivate && expanded && children !== undefined ? (
        <div style={{ marginTop: 6, paddingLeft: 18 }}>{children}</div>
      ) : null}
    </div>
  )
}
