import type { JSX, ReactNode } from 'react'
import { useEffect, useState } from 'react'

import { serverErrorMessage } from '@molecule/app-http'
import type { PushToggleResult } from '@molecule/app-push'
import {
  disablePushOnCurrentDevice,
  enablePushOnCurrentDevice,
  readCurrentDevicePushEnabled,
} from '@molecule/app-push'
import { useHttpClient, useTranslation } from '@molecule/app-react'
import { usePush } from '@molecule/app-react/push'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

import { SettingsSection, type SettingsSectionCollapsibleProps } from './SettingsSection.js'

/** Return type accepted by custom {@link NotificationsSectionProps.onEnable} / `onDisable` handlers. */
export type PushToggleOutcome = boolean | PushToggleResult | void

/** Props for {@link NotificationsSection}. */
export interface NotificationsSectionProps extends SettingsSectionCollapsibleProps {
  /** Additional content displayed after the push controls. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
  /** Optional controlled enabled state; skips the initial device status fetch when set. */
  enabled?: boolean
  /** Custom initial status loader replacing `readCurrentDevicePushEnabled(http)`. */
  loadEnabled?: () => Promise<boolean>
  /** Custom enable handler replacing `enablePushOnCurrentDevice(...)` (for example, account-ownership reconciliation). */
  onEnable?: () => Promise<PushToggleOutcome>
  /** Custom disable handler replacing `disablePushOnCurrentDevice(...)`. */
  onDisable?: () => Promise<PushToggleOutcome>
  /** Hide the section when the browser lacks Push/Notification APIs. Defaults to `false`. */
  hideWhenUnsupported?: boolean
  /** Called after a user-initiated change succeeds. */
  onToggle?: (enabled: boolean) => void
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/** Type guard for a structured {@link PushToggleResult} returned by custom toggle handlers. */
function isPushResult(value: unknown): value is PushToggleResult {
  return typeof value === 'object' && value !== null && 'ok' in value
}

/** Checks whether the current runtime exposes browser Push/Notification APIs. */
function browserSupportsPush(): boolean {
  return (
    'Notification' in globalThis &&
    'PushManager' in globalThis &&
    typeof navigator !== 'undefined' &&
    'serviceWorker' in navigator
  )
}

/**
 * Push-notification toggle section — the full receive-side enable chain:
 * browser permission → runtime VAPID public key
 * (`GET /api/devices/push/public-key`) → `pushManager.subscribe` with
 * `applicationServerKey` → PATCH the subscription onto the current device
 * row (`/api/devices/:id { pushSubscription, hasPushSubscription }`), which
 * is where the api-side push fan-outs look for it.
 *
 * Initial state reflects SERVER truth (the current device row's
 * `hasPushSubscription`), and every failure surfaces as an honest inline
 * message — a dev build without a service worker fails fast instead of
 * hanging the switch. Pass `onEnable` / `onDisable` to wrap custom browser-
 * subscription ownership reconciliation behind the stock switch.
 */
export function NotificationsSection({
  children,
  className,
  enabled: controlledEnabled,
  loadEnabled,
  onEnable,
  onDisable,
  hideWhenUnsupported = false,
  onToggle,
  dataMolId,
  variant,
  collapsible,
  defaultOpen,
  open,
  onOpenChange,
  summary,
}: NotificationsSectionProps = {}): JSX.Element | null {
  const cm = getClassMap()
  const { t } = useTranslation()
  const http = useHttpClient()
  const { requestPermission, register, unregister } = usePush()
  const [internalEnabled, setInternalEnabled] = useState(Boolean(controlledEnabled))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const enabled = controlledEnabled !== undefined ? controlledEnabled : internalEnabled

  useEffect(() => {
    if (controlledEnabled !== undefined) {
      setInternalEnabled(controlledEnabled)
      return
    }
    let cancelled = false
    const loader = loadEnabled ?? (() => readCurrentDevicePushEnabled(http))
    // Server truth for THIS device; resolves false (never throws) when the
    // devices endpoint is unavailable.
    loader()
      .then((serverEnabled) => {
        if (!cancelled) setInternalEnabled(Boolean(serverEnabled))
      })
      .catch((_error) => {
        // Status probe is best-effort; switch stays off until user interacts.
      })
    return () => {
      cancelled = true
    }
  }, [http, controlledEnabled, loadEnabled])

  if (hideWhenUnsupported && !browserSupportsPush()) return null

  const genericFailure = (): string =>
    t('settings.pushUpdateFailed', undefined, {
      defaultValue: 'Could not update push notification settings.',
    })

  const failureMessage = (result: Extract<PushToggleResult, { ok: false }>): string => {
    switch (result.reason) {
      case 'permission-denied':
        return t('settings.pushPermissionDenied', undefined, {
          defaultValue: 'Notification permission was denied.',
        })
      case 'server-unconfigured':
        return t('settings.pushServerUnavailable', undefined, {
          defaultValue: 'Push notifications are not configured on this server.',
        })
      case 'register-failed':
        // The push provider throws already-localized messages (not supported /
        // no service worker in a dev build / push-service rejection).
        return result.message || genericFailure()
      case 'persist-failed':
        // `result.message` here is the HTTP client's error (a status line or a
        // network error), not text written for the user, so it is not shown.
        return genericFailure()
    }
  }

  const handleToggle = async (next: boolean): Promise<void> => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      if (next) {
        if (onEnable) {
          const outcome = await onEnable()
          if (outcome === false) {
            setError(genericFailure())
          } else if (isPushResult(outcome) && !outcome.ok) {
            setError(failureMessage(outcome))
          } else {
            setInternalEnabled(true)
            onToggle?.(true)
          }
        } else {
          const result = await enablePushOnCurrentDevice({ http, requestPermission, register })
          if (result.ok) {
            setInternalEnabled(true)
            onToggle?.(true)
          } else {
            setError(failureMessage(result))
          }
        }
      } else if (onDisable) {
        const outcome = await onDisable()
        setInternalEnabled(false)
        if (outcome === false) {
          setError(genericFailure())
        } else if (isPushResult(outcome) && !outcome.ok) {
          setError(failureMessage(outcome))
        } else {
          onToggle?.(false)
        }
      } else {
        const result = await disablePushOnCurrentDevice({ http, unregister })
        // The switch goes off locally either way; a failed server clear is
        // still reported so the user knows sends may continue.
        setInternalEnabled(false)
        if (result.ok) {
          onToggle?.(false)
        } else {
          setError(failureMessage(result))
        }
      }
    } catch (err) {
      setError(serverErrorMessage(err) ?? (err instanceof Error ? err.message : genericFailure()))
    } finally {
      setBusy(false)
    }
  }

  const autoSummary =
    summary ??
    (enabled
      ? t('settings.twoFactorOn', undefined, { defaultValue: 'On' })
      : t('status.off', undefined, { defaultValue: 'Off' }))

  return (
    <SettingsSection
      title={t('settings.notifications', undefined, { defaultValue: 'Notifications' })}
      className={className}
      dataMolId={dataMolId}
      variant={variant}
      collapsible={collapsible}
      defaultOpen={defaultOpen}
      open={open}
      onOpenChange={onOpenChange}
      summary={autoSummary}
    >
      <Flex align="center" justify="between">
        <Text as="span" className={cm.textSize('sm')}>
          {t('settings.pushNotifications', undefined, { defaultValue: 'Push notifications' })}
        </Text>
        <Switch
          checked={enabled}
          disabled={busy}
          // The visible text is a SIBLING span, not the Switch's label —
          // without aria-label the control is announced as just "switch".
          aria-label={t('settings.pushNotifications', undefined, {
            defaultValue: 'Push notifications',
          })}
          onChange={() => handleToggle(!enabled)}
          size="sm"
          data-mol-id="settings-push-toggle"
        />
      </Flex>
      {error ? (
        <Text
          as="p"
          className={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 3))}
          role="alert"
          data-mol-id="settings-push-error"
        >
          {error}
        </Text>
      ) : null}
      {children ? (
        <Box as="div" className={cm.sp('mt', 3)}>
          {children}
        </Box>
      ) : null}
    </SettingsSection>
  )
}
