/**
 * Vue pull-to-refresh component (React parity).
 *
 * @module
 */

import {
  defineComponent,
  h,
  onBeforeUnmount,
  type PropType,
  ref,
  type VNode,
  type VNodeChild,
  watch,
} from 'vue'

import { getClassMap } from '@molecule/app-ui'
import { useTranslation } from '@molecule/app-vue'

import { createPullToRefresh } from './controller.js'
import type {
  PullToRefreshController,
  PullToRefreshState,
  PullToRefreshTriggerMode,
} from './types.js'

const INITIAL_STATE: PullToRefreshState = { phase: 'idle', distance: 0, progress: 0 }

/**
 * Pull-to-refresh indicator and touch gesture wrapper (Vue counterpart of
 * `@molecule/app-pull-to-refresh-react`).
 *
 * @param props - Component props (see {@link PullToRefreshProps}).
 * @returns The pull-to-refresh component.
 */
export const PullToRefresh = defineComponent({
  name: 'PullToRefresh',
  props: {
    onRefresh: {
      type: Function as PropType<() => void | Promise<void>>,
      required: true,
    },
    threshold: { type: Number, default: 80 },
    slack: { type: Number, default: 10 },
    cooldownMs: { type: Number, default: 1500 },
    disabled: { type: Boolean, default: false },
    triggerMode: {
      type: String as PropType<PullToRefreshTriggerMode>,
      default: 'release',
    },
    pullLabel: String,
    releaseLabel: String,
    refreshingLabel: String,
    renderIndicator: Function as PropType<(state: PullToRefreshState) => VNodeChild>,
    className: String,
    children: [Object, String, Number, Array, Boolean] as PropType<VNodeChild>,
  },
  setup(props, { slots }) {
    const { t } = useTranslation()
    const state = ref<PullToRefreshState>(INITIAL_STATE)
    let controller: PullToRefreshController | null = null

    const teardown = (): void => {
      if (controller) {
        controller.destroy()
        controller = null
      }
    }

    watch(
      () =>
        [
          props.threshold,
          props.slack,
          props.cooldownMs,
          props.disabled,
          props.triggerMode,
        ] as const,
      ([threshold, slack, cooldownMs, disabled, triggerMode]) => {
        teardown()
        controller = createPullToRefresh({
          onRefresh: () => props.onRefresh(),
          threshold,
          slack,
          cooldownMs,
          disabled,
          triggerMode,
          onStateChange: (next) => {
            state.value = next
          },
        })
      },
      { immediate: true },
    )

    onBeforeUnmount(teardown)

    return (): VNode => {
      const cm = getClassMap()
      const current = state.value
      const label =
        current.phase === 'refreshing'
          ? (props.refreshingLabel ??
            t('pullToRefresh.refreshing', undefined, { defaultValue: 'Refreshing…' }))
          : current.phase === 'ready'
            ? (props.releaseLabel ??
              t('pullToRefresh.release', undefined, { defaultValue: 'Release to refresh' }))
            : (props.pullLabel ??
              t('pullToRefresh.pull', undefined, { defaultValue: 'Pull to refresh' }))

      const indicator =
        current.phase !== 'idle'
          ? h(
              'div',
              {
                role: 'status',
                'aria-live': 'polite',
                'aria-label': label,
                class: cm.cn(
                  cm.position('fixed'),
                  cm.zIndex(40),
                  cm.offset('top', 2),
                  cm.offset('left', 0),
                  cm.offset('right', 0),
                  cm.flex({ justify: 'center' }),
                ),
              },
              props.renderIndicator
                ? [props.renderIndicator(current)]
                : [
                    h(
                      'span',
                      {
                        class: cm.cn(
                          cm.surface,
                          cm.sp('px', 3),
                          cm.sp('py', 1),
                          cm.cornerRadius('full'),
                          cm.textSize('xs'),
                          cm.fontWeight('medium'),
                          cm.textColor('secondary'),
                        ),
                      },
                      label,
                    ),
                  ],
            )
          : null

      const content = slots.default ? slots.default() : props.children
      return h(
        'div',
        {
          'data-mol-id': 'pull-to-refresh',
          'data-phase': current.phase,
          'data-pull': Math.round(current.distance),
          class: props.className,
        },
        [indicator, content],
      )
    }
  },
})
