/**
 * LoadErrorBanner component: the shared "load failed" banner with a Retry action.
 *
 * Use it wherever a page/section query or fetch fails (pairing with `Skeleton` or
 * `Spinner` for loading and `EmptyState` for empty states). For form-submit errors use
 * `<Form>` error rendering or `<Alert status="error">` instead. Its Retry button owns
 * pending/disabled state so rapid clicks cannot double-fire requests.
 *
 * Pass the failing query's `refetch` directly (`onRetry={query.refetch}`), or compose
 * inside `<QueryContent query={query} error={(err, retry) => <LoadErrorBanner message={...} detail={err.message} onRetry={retry} />} />`
 * so the Retry button is bound to that exact query.
 *
 * @example
 * ```tsx
 * import { LoadErrorBanner } from '@molecule/app-ui-react'
 *
 * {query.status === 'error' ? (
 *   <LoadErrorBanner
 *     message={t('decks.loadFailed', {}, { defaultValue: 'Could not load decks.' })}
 *     detail={query.error?.message}
 *     onRetry={query.refetch}
 *   />
 * ) : (
 *   <DeckList decks={query.data ?? []} />
 * )}
 * ```
 *
 * @remarks
 * Pass `onRetry` as a promise-returning function (such as `query.refetch`); while pending
 * the retry button is disabled and shows a localized "Retrying…" label, and a rejection
 * re-arms the button without unhandled rejections (callers render persistent failure by
 * keeping `error` set, which keeps this banner mounted). Omit `onRetry` and no retry button
 * renders (display-only failure). `data-mol-id` on the ROOT goes through rest props; the
 * retry button carries `retryMolId` (default `load-error-retry`) so tests can locate it
 * without knowing the page. Announced politely (`role="status"`): a load failure on initial
 * render has nothing to interrupt.
 *
 * @module
 */

import type { JSX } from 'react'
import React, { useState } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import type { HTMLElementProps } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

import { rootProps } from '../utilities/rootProps.js'
import { Button } from './Button.js'
import { Icon } from './Icon.js'

/**
 * Props for {@link LoadErrorBanner}. Rest props are forwarded to the root
 * element, so they are typed as its attributes.
 */
export interface LoadErrorBannerProps extends Omit<HTMLElementProps, 'children'> {
  /** The primary error line (e.g. the localized "Could not load X."). */
  message: React.ReactNode
  /** Secondary line under the message (status code, hint). */
  detail?: React.ReactNode
  /**
   * Called when Retry is clicked. Return a promise (any resolved value is
   * ignored, so query refetch callbacks like `query.refetch` compose directly);
   * while pending, the button is disabled and shows "Retrying…". Omit for a
   * display-only banner.
   */
  onRetry?: () => void | Promise<unknown>
  /** Retry-button label. Falls back to a localized "Retry". */
  retryLabel?: React.ReactNode
  /** `data-mol-id` for the retry button (default `load-error-retry`). */
  retryMolId?: string
  /** Extra content between message and retry row (e.g. an error code). */
  children?: React.ReactNode
}

/**
 * Error banner with an owned pending-state Retry button.
 *
 * @param props - Component props (see {@link LoadErrorBannerProps}).
 */
export function LoadErrorBanner({
  message,
  detail: detailProp,
  onRetry,
  retryLabel: retryLabelProp,
  retryMolId = 'load-error-retry',
  children,
  className,
  style,
  testId,
  ...rest
}: LoadErrorBannerProps): JSX.Element {
  const detail = slot(detailProp)
  const retryLabel = slot(retryLabelProp)
  const cm = getClassMap()
  const { t } = useTranslation()
  const [pending, setPending] = useState(false)

  const handleRetry = (): void => {
    if (!onRetry || pending) return
    setPending(true)
    // A rejected or synchronously throwing retry means "still failing": the
    // caller owns that error and keeps showing the banner, so catching it here
    // keeps pending state clean without an unhandled rejection.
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
    <Box
      as="div"
      role="status"
      className={cm.cn(
        cm.flex({ align: 'center', justify: 'between', gap: 'sm', wrap: 'wrap' }),
        cm.sp('px', 3),
        cm.sp('py', 2),
        cm.cornerRadius('lg'),
        cm.borderWidth(1),
        cm.borderColor('error', undefined, 25),
        cm.bgColor('error', 8),
        cm.textError,
        className,
      )}
      webStyle={style}
      data-testid={testId}
      {...rootProps(rest)}
    >
      <Box
        as="div"
        className={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), cm.flex1, cm.minW(0))}
      >
        <Icon name="x-circle" size={15} aria-hidden className={cm.shrink0} />
        <Box as="div" className={cm.minW(0)}>
          <Text as="p" className={cm.cn(cm.textSize('xs'), cm.fontWeight('medium'))}>
            {message}
          </Text>
          {detail ? (
            <Text as="p" className={cm.cn(cm.textSize('xs'), cm.textMuted)}>
              {detail}
            </Text>
          ) : null}
          {children}
        </Box>
      </Box>
      {onRetry ? (
        <Button
          variant="ghost"
          color="error"
          size="sm"
          className={cm.cn(cm.shrink0, cm.h(7), cm.sp('px', 2), cm.textSize('xs'))}
          onClick={handleRetry}
          disabled={pending}
          data-mol-id={retryMolId}
        >
          {pending
            ? t('loadError.retrying', {}, { defaultValue: 'Retrying…' })
            : (retryLabel ?? t('loadError.retry', {}, { defaultValue: 'Retry' }))}
        </Button>
      ) : null}
    </Box>
  )
}
