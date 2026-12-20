<!--
  NotificationsSection: push-notification toggle section — the full
  receive-side enable chain: browser permission → runtime VAPID public key
  (`GET /api/devices/push/public-key`) → `pushManager.subscribe` with
  `applicationServerKey` → PATCH the subscription onto the current device row
  (`/api/devices/:id { pushSubscription, hasPushSubscription }`), which is
  where the api-side push fan-outs look for it.

  Initial state reflects SERVER truth (the current device row's
  `hasPushSubscription`), and every failure surfaces as an honest inline
  message — a dev build without a service worker fails fast instead of
  hanging the switch. Pass `onEnable` / `onDisable` to wrap custom browser-
  subscription ownership reconciliation behind the stock switch.
-->
<script lang="ts">
  import { serverErrorMessage } from '@molecule/app-http'
  import type { PushToggleResult } from '@molecule/app-push'
  import {
    disablePushOnCurrentDevice,
    enablePushOnCurrentDevice,
    readCurrentDevicePushEnabled,
  } from '@molecule/app-push'
  import { useHttpClient, useTranslation } from '@molecule/app-svelte'
  import { usePush } from '@molecule/app-svelte/push'
  import { getClassMap } from '@molecule/app-ui'
  import { Flex, Switch } from '@molecule/app-ui-svelte'

  import type { NotificationsSectionProps } from './notifications-types.js'
  import SettingsSection from './SettingsSection.svelte'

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

  const {
    enabled: controlledEnabled,
    loadEnabled,
    onEnable,
    onDisable,
    hideWhenUnsupported = false,
    onToggle,
    dataMolId,
    children,
    className,
    variant,
    collapsible,
    defaultOpen,
    open,
    onOpenChange,
    summary,
  }: NotificationsSectionProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const http = useHttpClient()
  const { requestPermission, register, unregister } = usePush()

  let internalEnabled = $state(false)
  let busy = $state(false)
  let error = $state<string | null>(null)
  const enabled = $derived(controlledEnabled !== undefined ? controlledEnabled : internalEnabled)
  const visible = $derived(!hideWhenUnsupported || browserSupportsPush())

  $effect(() => {
    if (controlledEnabled !== undefined) {
      internalEnabled = controlledEnabled
      return
    }
    let cancelled = false
    const loader = loadEnabled ?? (() => readCurrentDevicePushEnabled(http))
    // Server truth for THIS device; resolves false (never throws) when the
    // devices endpoint is unavailable.
    loader()
      .then((serverEnabled) => {
        if (!cancelled) internalEnabled = Boolean(serverEnabled)
      })
      .catch((_error) => {
        // Status probe is best-effort; switch stays off until user interacts.
      })
    return () => {
      cancelled = true
    }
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
    if (busy) return
    busy = true
    error = null
    try {
      if (next) {
        if (onEnable) {
          const outcome = await onEnable()
          if (outcome === false) {
            error = genericFailure()
          } else if (isPushResult(outcome) && !outcome.ok) {
            error = failureMessage(outcome)
          } else {
            internalEnabled = true
            onToggle?.(true)
          }
        } else {
          const result = await enablePushOnCurrentDevice({ http, requestPermission, register })
          if (result.ok) {
            internalEnabled = true
            onToggle?.(true)
          } else {
            error = failureMessage(result)
          }
        }
      } else if (onDisable) {
        const outcome = await onDisable()
        internalEnabled = false
        if (outcome === false) {
          error = genericFailure()
        } else if (isPushResult(outcome) && !outcome.ok) {
          error = failureMessage(outcome)
        } else {
          onToggle?.(false)
        }
      } else {
        const result = await disablePushOnCurrentDevice({ http, unregister })
        // The switch goes off locally either way; a failed server clear is
        // still reported so the user knows sends may continue.
        internalEnabled = false
        if (result.ok) {
          onToggle?.(false)
        } else {
          error = failureMessage(result)
        }
      }
    } catch (err) {
      error = serverErrorMessage(err) ?? (err instanceof Error ? err.message : genericFailure())
    } finally {
      busy = false
    }
  }
  const autoSummary = $derived(
    summary ??
      (enabled
        ? t('settings.twoFactorOn', undefined, { defaultValue: 'On' })
        : t('status.off', undefined, { defaultValue: 'Off' })),
  )
</script>

{#if visible}
  <SettingsSection
    title={t('settings.notifications', undefined, { defaultValue: 'Notifications' })}
    {className}
    {dataMolId}
    {variant}
    {collapsible}
    {defaultOpen}
    {open}
    {onOpenChange}
    summary={autoSummary}
  >
    <Flex align="center" justify="between">
      <span class={cm.textSize('sm')}>
        {t('settings.pushNotifications', undefined, { defaultValue: 'Push notifications' })}
      </span>
      <Switch
        checked={enabled}
        disabled={busy}
        aria-label={t('settings.pushNotifications', undefined, {
          defaultValue: 'Push notifications',
        })}
        onChange={() => handleToggle(!enabled)}
        size="sm"
        data-mol-id="settings-push-toggle"
      />
    </Flex>
    {#if error}
      <p
        class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 3))}
        role="alert"
        data-mol-id="settings-push-error"
      >
        {error}
      </p>
    {/if}
    {#if typeof children === 'function'}
      <div class={cm.sp('mt', 3)}>{@render children?.()}</div>
    {:else if children !== undefined && children !== null}
      <div class={cm.sp('mt', 3)}>{children}</div>
    {/if}
  </SettingsSection>
{/if}
