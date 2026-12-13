import type { JSX, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

import { createPullToRefresh } from './controller.js'
import type { PullToRefreshState, PullToRefreshTriggerMode } from './types.js'

/** Props for {@link PullToRefresh}. */
export interface PullToRefreshProps {
  /** Callback invoked when a pull triggers a refresh. */
  onRefresh: () => void | Promise<void>
  /** Pull distance in pixels (after `slack`) required to trigger refresh. Defaults to `80`. */
  threshold?: number
  /** Initial drag deadzone in pixels ignored before pulling starts. Defaults to `10`. */
  slack?: number
  /** Post-refresh cooldown in milliseconds before another pull triggers. Defaults to `1500`. */
  cooldownMs?: number
  /** Disables pull-to-refresh gesture handling while `true`. Defaults to `false`. */
  disabled?: boolean
  /** Trigger refresh on touch release (`'release'`, default) or immediately at threshold (`'threshold'`). */
  triggerMode?: PullToRefreshTriggerMode
  /** Custom label while pulling below threshold. */
  pullLabel?: string
  /** Custom label once threshold is reached. */
  releaseLabel?: string
  /** Custom label while refresh is running. */
  refreshingLabel?: string
  /** Optional custom indicator renderer receiving live gesture state. */
  renderIndicator?: (state: PullToRefreshState) => ReactNode
  /** Extra classes applied to the indicator container. */
  className?: string
  /** Optional content rendered alongside the pull-to-refresh indicator. */
  children?: ReactNode
}

const INITIAL_STATE: PullToRefreshState = { phase: 'idle', distance: 0, progress: 0 }

/**
 * Pull-to-refresh indicator and touch gesture wrapper.
 *
 * Listens for downward single-finger drags at scroll top, ignores inner
 * scrolled containers and `overscroll-behavior-y: contain | none` regions,
 * and invokes `onRefresh` with built-in concurrency and cooldown guards.
 *
 * @param props - Component props (see {@link PullToRefreshProps}).
 */
export function PullToRefresh({
  onRefresh,
  threshold = 80,
  slack = 10,
  cooldownMs = 1500,
  disabled = false,
  triggerMode = 'release',
  pullLabel,
  releaseLabel,
  refreshingLabel,
  renderIndicator,
  className,
  children,
}: PullToRefreshProps): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const [state, setState] = useState<PullToRefreshState>(INITIAL_STATE)
  const refreshRef = useRef(onRefresh)
  refreshRef.current = onRefresh

  useEffect(() => {
    const controller = createPullToRefresh({
      onRefresh: () => refreshRef.current(),
      threshold,
      slack,
      cooldownMs,
      disabled,
      triggerMode,
      onStateChange: setState,
    })
    return () => controller.destroy()
  }, [threshold, slack, cooldownMs, disabled, triggerMode])

  const label =
    state.phase === 'refreshing'
      ? (refreshingLabel ??
        t('pullToRefresh.refreshing', undefined, { defaultValue: 'Refreshing…' }))
      : state.phase === 'ready'
        ? (releaseLabel ??
          t('pullToRefresh.release', undefined, { defaultValue: 'Release to refresh' }))
        : (pullLabel ?? t('pullToRefresh.pull', undefined, { defaultValue: 'Pull to refresh' }))

  return (
    <Box
      as="div"
      data-mol-id="pull-to-refresh"
      data-phase={state.phase}
      data-pull={Math.round(state.distance)}
      className={className}
    >
      {state.phase !== 'idle' && (
        <Box
          as="div"
          role="status"
          aria-live="polite"
          aria-label={label}
          className={cm.cn(
            cm.position('fixed'),
            cm.zIndex(40),
            cm.offset('top', 2),
            cm.offset('left', 0),
            cm.offset('right', 0),
            cm.flex({ justify: 'center' }),
          )}
        >
          {renderIndicator ? (
            renderIndicator(state)
          ) : (
            <Text
              as="span"
              className={cm.cn(
                cm.surface,
                cm.sp('px', 3),
                cm.sp('py', 1),
                cm.cornerRadius('full'),
                cm.textSize('xs'),
                cm.fontWeight('medium'),
                cm.textColor('secondary'),
              )}
            >
              {label}
            </Text>
          )}
        </Box>
      )}
      {children}
    </Box>
  )
}
