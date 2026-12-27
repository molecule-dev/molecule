/**
 * Vue LoadErrorBanner UI component — the shared "load failed" banner with
 * Retry, with UIClassMap-driven styling.
 *
 * Use it wherever a page/section fetch FAILS — it pairs with `Skeleton` for
 * the loading state and `EmptyState` for the empty one. For form-submit
 * errors use `<Alert status="error">` instead; this banner is specifically
 * the load-failure-with-retry pattern, and its Retry button owns the
 * pending/disabled state so the caller cannot double-fire it.
 *
 * @remarks
 * Pass `onRetry` as a promise-returning function (`@retry` in templates);
 * while it is pending the retry button is disabled and shows a localized
 * "Retrying…" label, and a rejection is NOT swallowed silently — the banner
 * stays (callers render persistent failure by keeping the error state, which
 * keeps this banner mounted). Omit `onRetry` and no retry button renders
 * (display-only failure). `className` and the rest props (`data-*`,
 * `aria-*`) land on the ROOT div like React's `{...rest}` spread (fleet
 * locator convention); the retry button carries `retryMolId`
 * (default `load-error-retry`) so e2e can click it without knowing the
 * page. Announced politely (`role="status"` via the inner Alert's
 * `live={false}`) — a load failure on initial render has nothing to
 * interrupt.
 *
 * @module
 */

import { defineComponent, h, type PropType, ref, type VNodeChild } from 'vue'

import { getClassMap, type HTMLElementProps } from '@molecule/app-ui'
import { toChildArray, useTranslation } from '@molecule/app-vue'

import { childProp, classOf, defaultChildren, restAttrs, styleOf } from '../utilities/attrs.js'
import { Button } from './Button.js'
import { Icon } from './Icon.js'

/**
 * Props for {@link LoadErrorBanner}.
 *
 * Vue port of `@molecule/app-ui-react`'s `LoadErrorBannerProps`: React's
 * `ReactNode` members are nodes (each also accepted as a same-named slot),
 * and the extra content between the message and the retry row is the default
 * slot. Rest attributes (`data-*`, `aria-*`, listeners) are forwarded to the
 * root `<div>`, so this extends the kit's element props like React extends
 * the div's attributes. `message` is optional here where React requires it:
 * Vue's node props are declared without a required runtime check.
 */
export interface LoadErrorBannerProps extends Omit<HTMLElementProps, 'children'> {
  /** The primary error line (e.g. the localized "Could not load X."). */
  message?: VNodeChild
  /** Secondary line under the message (status code, hint). */
  detail?: VNodeChild
  /**
   * Called when Retry is clicked. Return the promise; while pending, the
   * button is disabled and shows "Retrying…". Omit for a display-only
   * banner.
   */
  onRetry?: () => void | Promise<unknown>
  /** Retry-button label. Falls back to a localized "Retry". */
  retryLabel?: VNodeChild
  /** `data-mol-id` for the retry button (default `load-error-retry`). */
  retryMolId?: string
  /** Extra content between message and retry row (the default slot). */
  children?: VNodeChild
}

/**
 * Vue LoadErrorBanner UI component with an owned pending-state Retry button.
 *
 * Faithful port of `@molecule/app-ui-react`'s LoadErrorBanner.
 */
export const LoadErrorBanner = defineComponent({
  name: 'MLoadErrorBanner',
  inheritAttrs: false,
  props: {
    children: childProp,
    message: childProp,
    detail: childProp,
    // Declared as a prop (not an emit) because the pending state is driven
    // by the promise the listener RETURNS; Vue's `emit` discards return
    // values. `@retry` templates still bind here (Vue normalizes the
    // listener to the `onRetry` prop).
    onRetry: {
      type: Function as PropType<LoadErrorBannerProps['onRetry']>,
      default: undefined,
    },
    retryLabel: childProp,
    retryMolId: {
      type: String as PropType<LoadErrorBannerProps['retryMolId']>,
      default: 'load-error-retry',
    },
    className: String as PropType<LoadErrorBannerProps['className']>,
    style: [String, Object] as PropType<LoadErrorBannerProps['style']>,
    testId: String as PropType<LoadErrorBannerProps['testId']>,
  },
  setup(props, { attrs, slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const pending = ref(false)

    const handleRetry = (): void => {
      if (!props.onRetry || pending.value) return
      pending.value = true
      // A rejected or synchronously throwing retry means "still failing": the
      // caller owns that error and keeps showing the banner.
      let result: unknown
      try {
        result = props.onRetry()
      } catch (_error) {
        // Synchronous failure keeps the banner mounted; clear pending so the user can retry.
        pending.value = false
        return
      }
      void Promise.resolve(result)
        .catch((_error: unknown) => undefined)
        .finally(() => {
          pending.value = false
        })
    }

    return () => {
      const message = props.message ?? slots.message?.()
      const detailNode = props.detail ?? slots.detail?.()
      const detail = toChildArray(detailNode).length > 0 ? detailNode : undefined
      const retryLabelNode = props.retryLabel ?? slots.retryLabel?.()
      const retryLabel = toChildArray(retryLabelNode).length > 0 ? retryLabelNode : undefined

      const content: VNodeChild[] = [
        h('p', { class: cm.cn(cm.textSize('xs'), cm.fontWeight('medium')) }, [message]),
      ]
      if (detail) content.push(h('p', { class: cm.cn(cm.textSize('xs'), cm.textMuted) }, [detail]))
      const children = defaultChildren(slots.default, props.children)
      if (children !== undefined) content.push(children)

      return h(
        'div',
        {
          role: 'status',
          class: cm.cn(
            cm.flex({ align: 'center', justify: 'between', gap: 'sm', wrap: 'wrap' }),
            cm.sp('px', 3),
            cm.sp('py', 2),
            cm.cornerRadius('lg'),
            cm.borderWidth(1),
            cm.borderColor('error', undefined, 25),
            cm.bgColor('error', 8),
            cm.textError,
            ...classOf(props.className, attrs),
          ),
          style: styleOf(props.style, attrs),
          'data-testid': props.testId,
          ...restAttrs(attrs),
        },
        [
          h(
            'div',
            { class: cm.cn(cm.flex({ align: 'center', gap: 'xs' }), cm.flex1, cm.minW(0)) },
            [
              h(Icon, { name: 'x-circle', size: 15, 'aria-hidden': true, className: cm.shrink0 }),
              h('div', { class: cm.minW(0) }, content),
            ],
          ),
          props.onRetry
            ? h(
                Button,
                {
                  variant: 'ghost',
                  color: 'error',
                  size: 'sm',
                  className: cm.cn(cm.shrink0, cm.h(7), cm.sp('px', 2), cm.textSize('xs')),
                  disabled: pending.value,
                  'data-mol-id': props.retryMolId,
                  onClick: () => handleRetry(),
                },
                () =>
                  pending.value
                    ? t('loadError.retrying', {}, { defaultValue: 'Retrying…' })
                    : (retryLabel ?? t('loadError.retry', {}, { defaultValue: 'Retry' })),
              )
            : null,
        ],
      )
    }
  },
})
