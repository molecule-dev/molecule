import { type Component, createEffect, createSignal, onCleanup, Show } from 'solid-js'

import { useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import { createPullToRefresh } from './controller.js'
import type { PullToRefreshProps, PullToRefreshState } from './types.js'

const INITIAL_STATE: PullToRefreshState = { phase: 'idle', distance: 0, progress: 0 }

/**
 * Pull-to-refresh indicator and touch gesture wrapper (Solid counterpart of
 * `@molecule/app-pull-to-refresh-react`).
 *
 * @param props - Component props (see {@link PullToRefreshProps}).
 * @returns The rendered pull-to-refresh container.
 */
export const PullToRefresh: Component<PullToRefreshProps> = (props) => {
  const { t } = useTranslation()
  const [state, setState] = createSignal<PullToRefreshState>(INITIAL_STATE)

  createEffect(() => {
    const controller = createPullToRefresh({
      onRefresh: () => props.onRefresh(),
      threshold: props.threshold ?? 80,
      slack: props.slack ?? 10,
      cooldownMs: props.cooldownMs ?? 1500,
      disabled: props.disabled ?? false,
      triggerMode: props.triggerMode ?? 'release',
      onStateChange: setState,
    })
    onCleanup(() => controller.destroy())
  })

  const label = (): string => {
    const current = state()
    if (current.phase === 'refreshing') {
      return (
        props.refreshingLabel ??
        t('pullToRefresh.refreshing', undefined, { defaultValue: 'Refreshing…' })
      )
    }
    if (current.phase === 'ready') {
      return (
        props.releaseLabel ??
        t('pullToRefresh.release', undefined, { defaultValue: 'Release to refresh' })
      )
    }
    return (
      props.pullLabel ?? t('pullToRefresh.pull', undefined, { defaultValue: 'Pull to refresh' })
    )
  }

  return (
    <div
      data-mol-id="pull-to-refresh"
      data-phase={state().phase}
      data-pull={Math.round(state().distance)}
      class={props.className}
    >
      <Show when={state().phase !== 'idle'}>
        {(() => {
          const cm = getClassMap()
          return (
            <div
              role="status"
              aria-live="polite"
              aria-label={label()}
              class={cm.cn(
                cm.position('fixed'),
                cm.zIndex(40),
                cm.offset('top', 2),
                cm.offset('left', 0),
                cm.offset('right', 0),
                cm.flex({ justify: 'center' }),
              )}
            >
              {props.renderIndicator ? (
                props.renderIndicator(state())
              ) : (
                <span
                  class={cm.cn(
                    cm.surface,
                    cm.sp('px', 3),
                    cm.sp('py', 1),
                    cm.cornerRadius('full'),
                    cm.textSize('xs'),
                    cm.fontWeight('medium'),
                    cm.textColor('secondary'),
                  )}
                >
                  {label()}
                </span>
              )}
            </div>
          )
        })()}
      </Show>
      {props.children}
    </div>
  )
}
