/**
 * Vue devices section: the user's registered device list and its revoke flow.
 *
 * Vue counterpart of `@molecule/app-settings-panel-react`'s
 * `DevicesSection` — the same DOM, callbacks and service calls.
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
import { getClassMap } from '@molecule/app-ui'
import { Alert, Button, Flex, Icon, Input, Modal, Spinner } from '@molecule/app-ui-vue'
import { toChildArray, useHttpClient, useTranslation } from '@molecule/app-vue'

import { SettingsSectionFrame } from './sectionFrame.js'
import type { Device, SettingsSectionCollapsibleProps } from './types.js'

/** Props for the `DevicesSection` component. */
export interface DevicesSectionProps extends SettingsSectionCollapsibleProps {
  /** Content to render after the device list. */
  children?: VNodeChild
  /** Additional classes on the section root. */
  className?: string
  /** Optional `id` on the section heading, linked to `<section aria-labelledby>`. */
  headingId?: string
  /** Optional `data-mol-id` attribute applied to the root section element. */
  dataMolId?: string
  /** Optional caller-supplied device list (skips the built-in `GET /api/devices` fetch). */
  devices?: readonly Device[]
  /** Show a Rename action and built-in rename modal for each device. Defaults to `false` (auto-enabled when `onRename` is provided). */
  allowRename?: boolean
  /** Custom device rename handler replacing `PATCH /api/devices/:id`. */
  onRename?: (device: Device, name: string) => void | Promise<void>
  /** Custom device revoke handler replacing `DELETE /api/devices/:id`. */
  onRevoke?: (device: Device) => void | Promise<void>
  /** Keep devices revoked during this panel session visible in the list marked "Revoked". Defaults to `false`. */
  keepRevokedVisible?: boolean
  /** Show the device count next to the heading. Defaults to `false`. */
  showCount?: boolean
  /** Show `device.lastSeen` under each device name when present. Defaults to `false`. */
  showLastSeen?: boolean
  /**
   * Custom trailing element per device row, replacing the built-in revoke
   * control. Render nothing to suppress the control entirely.
   */
  renderRowIcon?: (device: Device) => VNodeChild
}

/**
 * Reads the string value from an input change event.
 *
 * @param event - The DOM change/input event.
 * @returns The target's string value, or an empty string.
 */
function readInputValue(event: Event): string {
  const target = event.target
  return target && 'value' in target && typeof target.value === 'string' ? target.value : ''
}

/**
 * Devices section — lists the user's registered devices, lets them rename
 * devices (when `allowRename` / `onRename` is set), and lets them revoke
 * (sign out) any device other than the one they're currently using.
 *
 * Revoking deletes the device row (`DELETE /api/devices/:id`). The API's
 * authorization layer enforces server-side revocation: it rejects that
 * device's session the next time it makes a request (within the
 * device-exists cache TTL), so the removed device is actually signed out —
 * not just hidden from the list. The current device is labelled
 * "This device" and is not revocable here (use Sign out for the current
 * session). Recreates molecule v1's device-revocation behaviour.
 *
 * Apps that want a different trailing element per row can pass a
 * `renderRowIcon` callback (which then replaces the built-in revoke
 * control); pass `() => null` to suppress it entirely.
 *
 * @returns The devices section component.
 */
export const DevicesSection = defineComponent({
  name: 'DevicesSection',
  props: {
    children: null,
    className: String,
    headingId: String,
    dataMolId: String,
    devices: Array as PropType<readonly Device[]>,
    allowRename: Boolean,
    onRename: Function as PropType<DevicesSectionProps['onRename']>,
    onRevoke: Function as PropType<DevicesSectionProps['onRevoke']>,
    keepRevokedVisible: Boolean,
    showCount: Boolean,
    showLastSeen: Boolean,
    /**
     * Replaces each row's built-in trailing control with the node it returns
     * for that device (`() => null` suppresses the control entirely).
     */
    renderRowIcon: {
      type: Function as PropType<(device: Device) => VNodeChild>,
      required: false,
      default: undefined,
    },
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
    const fetchedDevices: Ref<Device[]> = ref([])
    const loading: Ref<boolean> = ref(props.devices === undefined)
    const confirmingId: Ref<string | null> = ref(null)
    const revokingId: Ref<string | null> = ref(null)
    const revokeErrors: Ref<Record<string, string>> = ref({})
    const revokedDevices: Ref<Record<string, Device>> = ref({})
    const renamingDevice: Ref<Device | null> = ref(null)
    const renameValue: Ref<string> = ref('')
    const renaming: Ref<boolean> = ref(false)
    const renameError: Ref<string> = ref('')

    const renameEnabled = computed(() => Boolean(props.allowRename || props.onRename))

    let unmounted = false
    onUnmounted(() => {
      unmounted = true
    })

    /** Loads the device list; the section renders empty when unavailable. */
    const load = async (): Promise<void> => {
      if (props.devices !== undefined) {
        loading.value = false
        return
      }
      try {
        // GET /api/devices responds with the ARRAY itself (see the device
        // resource's query handler) — response.data IS the rows. This used to
        // read `response.data.data`, which is always undefined for that shape,
        // so the section rendered "No devices" for everyone.
        const response = await http.get<Device[]>('/api/devices')
        if (unmounted) return
        fetchedDevices.value = Array.isArray(response.data) ? response.data : []
      } catch (_error) {
        // Devices endpoint is optional; the section renders empty when unavailable.
      } finally {
        if (!unmounted) loading.value = false
      }
    }

    onMounted(() => {
      void load()
    })
    watch(
      () => props.devices,
      () => {
        if (props.devices !== undefined) {
          loading.value = false
        } else {
          void load()
        }
      },
    )

    const listedDevices = computed(() => {
      const base = props.devices !== undefined ? [...props.devices] : fetchedDevices.value
      return props.keepRevokedVisible
        ? [
            ...base.filter((d) => !revokedDevices.value[d.id]),
            ...Object.values(revokedDevices.value),
          ]
        : base
    })

    /**
     * Revokes (signs out) a device and reloads the list; a failure keeps the
     * row and surfaces an inline error so the user can retry.
     *
     * @param device - The device row to revoke.
     */
    const revoke = async (device: Device): Promise<void> => {
      revokingId.value = device.id
      if (revokeErrors.value[device.id]) {
        const next = { ...revokeErrors.value }
        delete next[device.id]
        revokeErrors.value = next
      }
      try {
        if (props.onRevoke) {
          await props.onRevoke(device)
        } else {
          await http.delete(`/api/devices/${device.id}`)
        }
        confirmingId.value = null
        if (props.keepRevokedVisible) {
          revokedDevices.value = { ...revokedDevices.value, [device.id]: device }
        }
        await load()
      } catch (err) {
        const message =
          serverErrorMessage(err) ??
          t('settings.revokeDeviceFailed', undefined, {
            defaultValue: 'Could not revoke device.',
          })
        revokeErrors.value = { ...revokeErrors.value, [device.id]: message }
      } finally {
        revokingId.value = null
      }
    }

    /**
     * Opens the rename modal seeded with the device's current label.
     *
     * @param device - The device to rename.
     */
    const openRename = (device: Device): void => {
      renamingDevice.value = device
      renameValue.value = device.name || device.platform
      renameError.value = ''
    }

    /**
     * Persists a device rename via `onRename` or `PATCH /api/devices/:id`.
     *
     * @param event - Native form submit event.
     */
    const submitRename = async (event: Event): Promise<void> => {
      event.preventDefault()
      const target = renamingDevice.value
      if (!target || renaming.value) return
      const nextName = renameValue.value.trim()
      if (!nextName) {
        renameError.value = t(
          'settings.fieldRequired',
          {
            field: t('settings.deviceName', undefined, { defaultValue: 'Device name' }),
          },
          { defaultValue: '{{field}} is required.' },
        )
        return
      }
      if (nextName === target.name) {
        renamingDevice.value = null
        return
      }
      renaming.value = true
      renameError.value = ''
      try {
        if (props.onRename) {
          await props.onRename(target, nextName)
        } else {
          await http.patch(`/api/devices/${target.id}`, { name: nextName })
        }
        if (props.devices === undefined) {
          fetchedDevices.value = fetchedDevices.value.map((d) =>
            d.id === target.id ? { ...d, name: nextName } : d,
          )
        }
        renamingDevice.value = null
      } catch (err) {
        renameError.value =
          serverErrorMessage(err) ??
          t('settings.renameDeviceFailed', undefined, {
            defaultValue: 'Could not rename device.',
          })
      } finally {
        renaming.value = false
      }
    }

    const buttonNoWrap = cm.cn(cm.shrink0, cm.whiteSpace('nowrap'))
    const stackedActions = computed(() => renameEnabled.value && !props.renderRowIcon)

    /**
     * Builds a row's trailing element: the caller's renderer, the revoked label,
     * the confirm/cancel pair, rename + revoke controls, the current-device chevron,
     * or the revoke trigger.
     *
     * @param device - The row's device.
     * @returns The trailing node, or null when suppressed.
     */
    const trailing = (device: Device): VNodeChild => {
      if (props.renderRowIcon) return props.renderRowIcon(device)
      const displayName = device.name || device.platform
      if (revokedDevices.value[device.id]) {
        return h(
          'span',
          {
            class: cm.cn(cm.textSize('xs'), cm.textError),
            'data-mol-id': 'device-revoked',
          },
          [t('settings.deviceRevoked', undefined, { defaultValue: 'Device Revoked' })],
        )
      }
      if (confirmingId.value === device.id) {
        return h(Flex, { align: 'center', gap: 'sm', wrap: 'wrap' }, () => [
          h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              className: buttonNoWrap,
              disabled: revokingId.value === device.id,
              onClick: () => (confirmingId.value = null),
            },
            () => [t('common.cancel', undefined, { defaultValue: 'Cancel' })],
          ),
          h(
            Button,
            {
              color: 'error',
              size: 'sm',
              className: buttonNoWrap,
              loading: revokingId.value === device.id,
              'aria-label': t(
                'settings.confirmRevokeDeviceNamed',
                { name: displayName },
                { defaultValue: 'Confirm revoke {{name}}' },
              ),
              onClick: () => void revoke(device),
              'data-mol-id': 'device-revoke-confirm',
            },
            () => [t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })],
          ),
        ])
      }
      if (renameEnabled.value) {
        return h(Flex, { align: 'center', gap: 'sm', wrap: 'wrap' }, () => [
          h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              className: buttonNoWrap,
              'aria-label': t(
                'settings.renameDeviceNamed',
                { name: displayName },
                { defaultValue: 'Rename {{name}}' },
              ),
              onClick: () => openRename(device),
              'data-mol-id': 'device-rename',
            },
            () => [t('settings.renameDevice', undefined, { defaultValue: 'Rename' })],
          ),
          !device.isCurrent
            ? h(
                Button,
                {
                  variant: 'ghost',
                  size: 'sm',
                  className: buttonNoWrap,
                  'aria-label': t(
                    'settings.revokeDeviceNamed',
                    { name: displayName },
                    { defaultValue: 'Revoke {{name}}' },
                  ),
                  onClick: () => (confirmingId.value = device.id),
                  'data-mol-id': 'device-revoke',
                },
                () => [t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })],
              )
            : null,
        ])
      }
      if (device.isCurrent) {
        return h(Icon, { name: 'chevron-right', size: 16, className: cm.textSubtle })
      }
      return h(
        Button,
        {
          variant: 'ghost',
          size: 'sm',
          className: buttonNoWrap,
          'aria-label': t(
            'settings.revokeDeviceNamed',
            { name: displayName },
            { defaultValue: 'Revoke {{name}}' },
          ),
          onClick: () => (confirmingId.value = device.id),
          'data-mol-id': 'device-revoke',
        },
        () => [t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })],
      )
    }

    return (): VNodeChild => {
      const countLabel =
        listedDevices.value.length === 1
          ? t('settings.deviceCountOne', undefined, { defaultValue: '1 device' })
          : t(
              'settings.deviceCount',
              { count: listedDevices.value.length },
              { defaultValue: '{{count}} devices' },
            )
      const autoSummary = props.summary ?? (loading.value ? undefined : countLabel)
      const showHeaderCount = Boolean(props.showCount && !loading.value && !props.collapsible)
      const addon: VNodeChild =
        showHeaderCount || loading.value
          ? [
              showHeaderCount
                ? h(
                    'span',
                    {
                      class: cm.cn(cm.textSize('xs'), cm.textSubtle),
                      'data-mol-id': 'device-count',
                    },
                    [countLabel],
                  )
                : null,
              loading.value ? h(Spinner, { size: 'xs' }) : null,
            ]
          : undefined
      const extraChildren = toChildArray(slots.default ? slots.default() : props.children)

      const section = h(
        SettingsSectionFrame,
        {
          title: t('settings.devices', undefined, { defaultValue: 'Devices' }),
          headingId: props.headingId,
          headerAddon: addon,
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
            listedDevices.value.length > 0
              ? h(
                  'ul',
                  { class: cm.stack(3) },
                  listedDevices.value.map((device) => {
                    const deviceLabel = h('span', { class: cm.minW(0) }, [
                      device.name || device.platform,
                      device.isCurrent
                        ? h(
                            'span',
                            {
                              class: cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2)),
                            },
                            [
                              t('settings.thisDevice', undefined, {
                                defaultValue: 'This Device',
                              }),
                            ],
                          )
                        : null,
                      props.showLastSeen && device.lastSeen
                        ? h(
                            'span',
                            {
                              class: cm.cn(cm.display('block'), cm.textSize('xs'), cm.textMuted),
                            },
                            [device.lastSeen],
                          )
                        : null,
                    ])

                    return h(
                      'li',
                      { key: device.id, 'data-mol-id': 'device', 'data-device-id': device.id },
                      [
                        stackedActions.value
                          ? h(
                              'div',
                              { class: cm.cn(cm.stack(2), cm.textSize('sm'), cm.sp('py', 1)) },
                              [deviceLabel, trailing(device)],
                            )
                          : h(
                              Flex,
                              {
                                align: 'center',
                                justify: 'between',
                                gap: 'sm',
                                className: cm.cn(cm.textSize('sm'), cm.sp('py', 1)),
                              },
                              () => [deviceLabel, trailing(device)],
                            ),
                        confirmingId.value === device.id
                          ? h(
                              'p',
                              { class: cm.cn(cm.textSize('xs'), cm.textMuted, cm.sp('mt', 2)) },
                              [
                                t('settings.revokeDeviceWarning', undefined, {
                                  defaultValue:
                                    "This device's access will be revoked shortly. Sign it out?",
                                }),
                              ],
                            )
                          : null,
                        revokeErrors.value[device.id]
                          ? h(
                              'p',
                              {
                                role: 'alert',
                                class: cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2)),
                              },
                              [revokeErrors.value[device.id]],
                            )
                          : null,
                      ],
                    )
                  }),
                )
              : !loading.value
                ? h('p', { class: cm.cn(cm.textSize('sm'), cm.textMuted) }, [
                    t('settings.noDevices', undefined, { defaultValue: 'No devices found' }),
                  ])
                : null,
            ...(extraChildren.length > 0
              ? [h('div', { class: cm.sp('mt', 3) }, extraChildren)]
              : []),
          ],
        },
      )

      if (!renameEnabled.value) return section

      return [
        section,
        h(
          Modal,
          {
            open: renamingDevice.value !== null,
            onClose: () => {
              renamingDevice.value = null
              renameError.value = ''
            },
            title: t('settings.renameDeviceTitle', undefined, { defaultValue: 'Rename device' }),
          },
          {
            default: () => [
              renameError.value
                ? h(Alert, { status: 'error', className: cm.sp('mb', 4) }, () => [
                    renameError.value,
                  ])
                : null,
              h('form', { novalidate: true, onSubmit: submitRename, class: cm.stack(4) }, [
                h('div', [
                  h(Input, {
                    id: 'rename-device-name',
                    label: t('settings.deviceName', undefined, { defaultValue: 'Device name' }),
                    type: 'text',
                    value: renameValue.value,
                    onChange: (event: Event) => (renameValue.value = readInputValue(event)),
                    maxLength: 100,
                    required: true,
                    'data-mol-id': 'device-rename-input',
                  }),
                ]),
                h(
                  Button,
                  {
                    type: 'submit',
                    fullWidth: true,
                    loading: renaming.value,
                    'data-mol-id': 'device-rename-save',
                  },
                  () => [
                    renaming.value
                      ? t('settings.saving', undefined, { defaultValue: 'Saving...' })
                      : t('settings.save', undefined, { defaultValue: 'Save' }),
                  ],
                ),
              ]),
            ],
          },
        ),
      ]
    }
  },
})
