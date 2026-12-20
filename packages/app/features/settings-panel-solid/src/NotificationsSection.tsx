/**
 * The push-notification section.
 *
 * @module
 */

import { createEffect, createSignal, type JSX, onCleanup, Show } from 'solid-js'

import { serverErrorMessage } from '@molecule/app-http'
import type { PushToggleResult } from '@molecule/app-push'
import {
  disablePushOnCurrentDevice,
  enablePushOnCurrentDevice,
  readCurrentDevicePushEnabled,
} from '@molecule/app-push'
import { PresentWhileNode, useHttpClient, useTranslation } from '@molecule/app-solid'
import { usePush } from '@molecule/app-solid/push'
import { getClassMap, molIdProps } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-solid'

import { SettingsSection } from './SettingsSection.jsx'
import type { SettingsSectionCollapsibleProps } from './types.js'

/** Return type accepted by custom {@link NotificationsSectionProps.onEnable} / `onDisable` handlers. */
export type PushToggleOutcome = boolean | PushToggleResult | void

/** Props for {@link NotificationsSection}. */
export interface NotificationsSectionProps extends SettingsSectionCollapsibleProps {
  /** Content to render inside the section after its built-in controls. */
  children?: JSX.Element
  /** Additional classes on the section root. */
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
  /** Receives the new enabled state after a successful push toggle. */
  onToggle?: (enabled: boolean) => void
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
}

/**
 * Type guard for a structured {@link PushToggleResult} returned by custom toggle handlers.
 *
 * @param value - Value returned by `onEnable` or `onDisable`.
 * @returns True when `value` is a structured push toggle result object.
 */
function isPushResult(value: unknown): value is PushToggleResult {
  return typeof value === 'object' && value !== null && 'ok' in value
}

/**
 * Checks whether the current runtime exposes browser Push/Notification APIs.
 *
 * @returns True when Notification, PushManager, and serviceWorker are available.
 */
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
 *
 * @param props - Component props.
 * @returns The notifications settings section.
 */
export function NotificationsSection(props: NotificationsSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const http = useHttpClient()
  const { requestPermission, register, unregister } = usePush()
  const [internalEnabled, setInternalEnabled] = createSignal(Boolean(props.enabled))
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const enabled = (): boolean => (props.enabled !== undefined ? props.enabled : internalEnabled())

  createEffect(() => {
    if (props.enabled !== undefined) {
      setInternalEnabled(props.enabled)
      return
    }
    let cancelled = false
    onCleanup(() => {
      cancelled = true
    })
    const loader = props.loadEnabled ?? (() => readCurrentDevicePushEnabled(http))
    // Server truth for THIS device; resolves false (never throws) when the
    // devices endpoint is unavailable.
    void loader()
      .then((serverEnabled) => {
        if (!cancelled) setInternalEnabled(Boolean(serverEnabled))
      })
      .catch((_error) => {
        // Status probe is best-effort; switch stays off until user interacts.
      })
  })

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
    if (busy()) return
    setBusy(true)
    setError(null)
    try {
      if (next) {
        if (props.onEnable) {
          const outcome = await props.onEnable()
          if (outcome === false) {
            setError(genericFailure())
          } else if (isPushResult(outcome) && !outcome.ok) {
            setError(failureMessage(outcome))
          } else {
            setInternalEnabled(true)
            props.onToggle?.(true)
          }
        } else {
          const result = await enablePushOnCurrentDevice({ http, requestPermission, register })
          if (result.ok) {
            setInternalEnabled(true)
            props.onToggle?.(true)
          } else {
            setError(failureMessage(result))
          }
        }
      } else if (props.onDisable) {
        const outcome = await props.onDisable()
        setInternalEnabled(false)
        if (outcome === false) {
          setError(genericFailure())
        } else if (isPushResult(outcome) && !outcome.ok) {
          setError(failureMessage(outcome))
        } else {
          props.onToggle?.(false)
        }
      } else {
        const result = await disablePushOnCurrentDevice({ http, unregister })
        // The switch goes off locally either way; a failed server clear is
        // still reported so the user knows sends may continue.
        setInternalEnabled(false)
        if (result.ok) {
          props.onToggle?.(false)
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

  const autoSummary = (): string =>
    props.summary ??
    (enabled()
      ? t('settings.twoFactorOn', undefined, { defaultValue: 'On' })
      : t('status.off', undefined, { defaultValue: 'Off' }))

  return (
    <Show when={!props.hideWhenUnsupported || browserSupportsPush()}>
      <SettingsSection
        title={t('settings.notifications', undefined, { defaultValue: 'Notifications' })}
        className={props.className}
        dataMolId={props.dataMolId}
        variant={props.variant}
        collapsible={props.collapsible}
        defaultOpen={props.defaultOpen}
        open={props.open}
        onOpenChange={props.onOpenChange}
        summary={autoSummary()}
      >
        <Flex align="center" justify="between">
          <span class={cm.textSize('sm')}>
            {t('settings.pushNotifications', undefined, { defaultValue: 'Push notifications' })}
          </span>
          <Switch
            checked={enabled()}
            disabled={busy()}
            // The visible text is a SIBLING span, not the Switch's label —
            // without aria-label the control is announced as just "switch".
            aria-label={t('settings.pushNotifications', undefined, {
              defaultValue: 'Push notifications',
            })}
            onChange={() => void handleToggle(!enabled())}
            size="sm"
            {...molIdProps('settings-push-toggle')}
          />
        </Flex>
        <Show when={error()}>
          <p
            class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 3))}
            role="alert"
            data-mol-id="settings-push-error"
          >
            {error()}
          </p>
        </Show>
        <PresentWhileNode node={props.children}>
          {(content) => <div class={cm.sp('mt', 3)}>{content()}</div>}
        </PresentWhileNode>
      </SettingsSection>
    </Show>
  )
}
