/**
 * LoadErrorBanner component — the shared "load failed" banner with Retry.
 *
 * Use it wherever a page/section fetch FAILS — it pairs with `Skeleton` for
 * the loading state and `EmptyState` for the empty one. For form-submit errors
 * use `<Alert status="error">` instead; this banner is specifically the
 * load-failure-with-retry pattern, and its Retry button owns the
 * pending/disabled state so the caller cannot double-fire it.
 *
 * @module
 */

import { type Component, createSignal, type JSX, Show, splitProps } from 'solid-js'

import { PresentWhileNode, ResolveNode, useTranslation } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import { reactDomProps, toStyleProps } from '../utilities/dom.js'
import { Button } from './Button.jsx'
import { Icon } from './Icon.jsx'

/**
 * Props for {@link LoadErrorBanner}. Rest props are forwarded to the root
 * `<div>`, so they are typed as its attributes.
 */
export interface LoadErrorBannerProps extends Omit<JSX.HTMLAttributes<HTMLDivElement>, 'children'> {
  /** The primary error line (e.g. the localized "Could not load X."). */
  message: JSX.Element
  /** Secondary line under the message (status code, hint). */
  detail?: JSX.Element
  /**
   * Called when Retry is clicked. Return the promise; while pending, the
   * button is disabled and shows "Retrying…". Omit for a display-only
   * banner.
   */
  onRetry?: () => void | Promise<unknown>
  /** Retry-button label. Falls back to a localized "Retry". */
  retryLabel?: JSX.Element
  /** `data-mol-id` for the retry button (default `load-error-retry`). */
  retryMolId?: string
  /** Extra content between message and retry row (e.g. an error code). */
  children?: JSX.Element
  /** Extra classes on the root `<div>`. */
  className?: string
  /** Inline styles on the root `<div>`. */
  style?: JSX.CSSProperties
  /** `data-testid` for the root `<div>`. */
  testId?: string
}

/**
 * Error banner with an owned pending-state Retry button.
 *
 * @param props - Component props (see {@link LoadErrorBannerProps}).
 * @returns The rendered error banner.
 */
export const LoadErrorBanner: Component<LoadErrorBannerProps> = (props) => {
  const [local, rest] = splitProps(props, [
    'message',
    'detail',
    'onRetry',
    'retryLabel',
    'retryMolId',
    'children',
    'className',
    'style',
    'testId',
  ])

  const cm = getClassMap()
  const { t } = useTranslation()
  const [pending, setPending] = createSignal(false)

  /**
   * Runs the retry, owning the pending state around it.
   */
  const handleRetry = (): void => {
    const onRetry = local.onRetry
    if (!onRetry || pending()) return
    setPending(true)
    // A rejected or synchronously throwing retry means "still failing": the
    // caller owns that error and keeps showing the banner.
    let result: unknown
    try {
      result = onRetry()
    } catch (_error) {
      // Synchronous failure keeps the banner mounted; clear pending so the user can retry.
      setPending(false)
      return
    }
    void Promise.resolve(result)
      .catch((_error: unknown) => undefined)
      .finally(() => setPending(false))
  }

  return (
    <div
      role="status"
      class={cm.cn(
        cm.flex({ align: 'center', justify: 'between', gap: 'sm', wrap: 'wrap' }),
        cm.sp('px', 3),
        cm.sp('py', 2),
        cm.cornerRadius('lg'),
        cm.borderWidth(1),
        cm.borderColor('error', undefined, 25),
        cm.bgColor('error', 8),
        cm.textError,
        local.className,
      )}
      style={toStyleProps(local.style)}
      data-testid={local.testId}
      {...reactDomProps(rest)}
    >
      <div class={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), cm.flex1, cm.minW(0))}>
        <Icon name="x-circle" size={15} aria-hidden className={cm.shrink0} />
        <div class={cm.minW(0)}>
          <p class={cm.cn(cm.textSize('xs'), cm.fontWeight('medium'))}>{local.message}</p>
          {/* React's `slot(...)`: a `detail` or `retryLabel` that renders nothing is absent (the
              detail hides; the label falls back to the localized "Retry"). */}
          <PresentWhileNode node={local.detail}>
            {(detail) => <p class={cm.cn(cm.textSize('xs'), cm.textMuted)}>{detail()}</p>}
          </PresentWhileNode>
          {local.children}
        </div>
      </div>
      <Show when={local.onRetry}>
        <Button
          variant="ghost"
          color="error"
          size="sm"
          className={cm.cn(cm.shrink0, cm.h(7), cm.sp('px', 2), cm.textSize('xs'))}
          onClick={handleRetry}
          disabled={pending()}
          data-mol-id={local.retryMolId ?? 'load-error-retry'}
        >
          <Show
            when={!pending()}
            fallback={t('loadError.retrying', {}, { defaultValue: 'Retrying…' })}
          >
            <ResolveNode node={local.retryLabel}>
              {(label, hasLabel) => (
                <Show
                  when={hasLabel()}
                  fallback={t('loadError.retry', {}, { defaultValue: 'Retry' })}
                >
                  {label()}
                </Show>
              )}
            </ResolveNode>
          </Show>
        </Button>
      </Show>
    </div>
  )
}
