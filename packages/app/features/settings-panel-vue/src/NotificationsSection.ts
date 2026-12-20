/**
 * Vue push-notification toggle section: the full receive-side enable chain
 * over the shared current-device push helpers.
 *
 * Vue counterpart of `@molecule/app-settings-panel-react`'s
 * `NotificationsSection` — the same DOM, callbacks and service calls.
 *
 * @module
 */

import {
  computed,
  defineComponent,
  h,
  onMounted,
  onUnmounted,
  type PropType,
  type Ref,
  ref,
  type VNodeChild,
  watch,
} from 'vue'

import { serverErrorMessage } from '@molecule/app-http'
import type { PushToggleResult } from '@molecule/app-push'
import {
  disablePushOnCurrentDevice,
  enablePushOnCurrentDevice,
  readCurrentDevicePushEnabled,
} from '@molecule/app-push'
import { getClassMap } from '@molecule/app-ui'
import { Flex, Switch } from '@molecule/app-ui-vue'
import { toChildArray, useHttpClient, useTranslation } from '@molecule/app-vue'
import { usePush } from '@molecule/app-vue/push'

import { SettingsSection } from './SettingsSection.js'
import type { NotificationsSectionProps } from './types.js'

/** Return type accepted by custom {@link NotificationsSectionProps.onEnable} / `onDisable` handlers. */
export type PushToggleOutcome = boolean | PushToggleResult | void

/**
 * Type guard for a structured {@link PushToggleResult} returned by custom toggle handlers.
 *
 * @param value - The custom handler's resolved value.
 * @returns Whether `value` is a `PushToggleResult` object.
 */
function isPushResult(value: unknown): value is PushToggleResult {
  return typeof value === 'object' && value !== null && 'ok' in value
}

/**
 * Checks whether the current runtime exposes browser Push/Notification APIs.
 *
 * @returns True when Notification, PushManager, and ServiceWorker are present.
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
 * @returns The notifications section component.
 */
export const NotificationsSection = defineComponent({
  name: 'NotificationsSection',
  props: {
    children: null,
    className: String,
    dataMolId: String,
    enabled: { type: Boolean, default: undefined },
    loadEnabled: Function as PropType<NotificationsSectionProps['loadEnabled']>,
    onEnable: Function as PropType<NotificationsSectionProps['onEnable']>,
    onDisable: Function as PropType<NotificationsSectionProps['onDisable']>,
    hideWhenUnsupported: Boolean,
    onToggle: Function as PropType<NotificationsSectionProps['onToggle']>,
    variant: { type: String as PropType<'card' | 'plain'>, default: undefined },
    collapsible: { type: Boolean, default: undefined },
    defaultOpen: { type: Boolean, default: undefined },
    open: { type: Boolean, default: undefined },
    onOpenChange: Function as PropType<(open: boolean) => void>,
    summary: String,
  },
  setup(props, { slots }) {
    const cm = getClassMap()
    const { t } = useTranslation()
    const http = useHttpClient()
    const { requestPermission, register, unregister } = usePush()
    const internalEnabled: Ref<boolean> = ref(Boolean(props.enabled))
    const busy: Ref<boolean> = ref(false)
    const error: Ref<string | null> = ref(null)
    const enabled = computed(() =>
      props.enabled !== undefined ? props.enabled : internalEnabled.value,
    )

    let cancelled = false
    let loadSeq = 0
    const syncInitialState = (): void => {
      if (props.enabled !== undefined) {
        internalEnabled.value = props.enabled
        return
      }
      const seq = ++loadSeq
      const loader = props.loadEnabled ?? (() => readCurrentDevicePushEnabled(http))
      // Server truth for THIS device; resolves false (never throws) when the
      // devices endpoint is unavailable.
      loader()
        .then((serverEnabled) => {
          if (!cancelled && seq === loadSeq) internalEnabled.value = Boolean(serverEnabled)
        })
        .catch((_error) => {
          // Status probe is best-effort; switch stays off until user interacts.
        })
    }

    onMounted(syncInitialState)
    watch([() => props.enabled, () => props.loadEnabled], syncInitialState)
    onUnmounted(() => {
      cancelled = true
    })

    /** Returns the generic fallback error string. */
    const genericFailure = (): string =>
      t('settings.pushUpdateFailed', undefined, {
        defaultValue: 'Could not update push notification settings.',
      })

    /**
     * Maps a failed toggle result to its honest inline message.
     *
     * @param result - The failing toggle result.
     * @returns The message to render under the switch.
     */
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

    /**
     * Runs the enable or disable chain for the switch's next state.
     *
     * @param next - The state the user toggled to.
     */
    const handleToggle = async (next: boolean): Promise<void> => {
      if (busy.value) return
      busy.value = true
      error.value = null
      try {
        if (next) {
          if (props.onEnable) {
            const outcome = await props.onEnable()
            if (outcome === false) {
              error.value = genericFailure()
            } else if (isPushResult(outcome) && !outcome.ok) {
              error.value = failureMessage(outcome)
            } else {
              internalEnabled.value = true
              props.onToggle?.(true)
            }
          } else {
            const result = await enablePushOnCurrentDevice({ http, requestPermission, register })
            if (result.ok) {
              internalEnabled.value = true
              props.onToggle?.(true)
            } else {
              error.value = failureMessage(result)
            }
          }
        } else if (props.onDisable) {
          const outcome = await props.onDisable()
          internalEnabled.value = false
          if (outcome === false) {
            error.value = genericFailure()
          } else if (isPushResult(outcome) && !outcome.ok) {
            error.value = failureMessage(outcome)
          } else {
            props.onToggle?.(false)
          }
        } else {
          const result = await disablePushOnCurrentDevice({ http, unregister })
          // The switch goes off locally either way; a failed server clear is
          // still reported so the user knows sends may continue.
          internalEnabled.value = false
          if (result.ok) {
            props.onToggle?.(false)
          } else {
            error.value = failureMessage(result)
          }
        }
      } catch (err) {
        error.value =
          serverErrorMessage(err) ?? (err instanceof Error ? err.message : genericFailure())
      } finally {
        busy.value = false
      }
    }

    return (): VNodeChild => {
      if (props.hideWhenUnsupported && !browserSupportsPush()) return null
      const autoSummary =
        props.summary ??
        (enabled.value
          ? t('settings.twoFactorOn', undefined, { defaultValue: 'On' })
          : t('status.off', undefined, { defaultValue: 'Off' }))
      const extraChildren = toChildArray(slots.default ? slots.default() : props.children)

      return h(
        SettingsSection,
        {
          title: t('settings.notifications', undefined, { defaultValue: 'Notifications' }),
          className: props.className,
          dataMolId: props.dataMolId,
          variant: props.variant,
          collapsible: props.collapsible,
          defaultOpen: props.defaultOpen,
          open: props.open,
          onOpenChange: props.onOpenChange,
          summary: autoSummary,
        },
        {
          default: () => [
            h(Flex, { align: 'center', justify: 'between' }, () => [
              h('span', { class: cm.textSize('sm') }, [
                t('settings.pushNotifications', undefined, { defaultValue: 'Push notifications' }),
              ]),
              h(Switch, {
                checked: enabled.value,
                disabled: busy.value,
                // The visible text is a SIBLING span, not the Switch's label —
                // without aria-label the control is announced as just "switch".
                'aria-label': t('settings.pushNotifications', undefined, {
                  defaultValue: 'Push notifications',
                }),
                onChange: () => void handleToggle(!enabled.value),
                size: 'sm',
                'data-mol-id': 'settings-push-toggle',
              }),
            ]),
            error.value
              ? h(
                  'p',
                  {
                    class: cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 3)),
                    role: 'alert',
                    'data-mol-id': 'settings-push-error',
                  },
                  [error.value],
                )
              : null,
            ...(extraChildren.length > 0
              ? [h('div', { class: cm.sp('mt', 3) }, extraChildren)]
              : []),
          ],
        },
      )
    }
  },
})
