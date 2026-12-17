/**
 * The devices section.
 *
 * @module
 */

import { createEffect, createMemo, createSignal, For, type JSX, onCleanup, Show } from 'solid-js'

import { type HttpClient, serverErrorMessage } from '@molecule/app-http'
import { useHttpClient, useTranslation } from '@molecule/app-solid'
import { getClassMap, molIdProps } from '@molecule/app-ui'
import { Alert, Button, Flex, Icon, Input, Modal, Spinner } from '@molecule/app-ui-solid'

import type { Device } from './types.js'

/**
 * Reads the current device list, or `null` when the endpoint is unavailable.
 *
 * GET /api/devices responds with the ARRAY itself (see the device resource's
 * query handler) — `response.data` IS the rows. This used to read
 * `response.data.data`, which is always undefined for that shape, so the
 * section rendered "No devices" for everyone.
 *
 * @param http - The authenticated HTTP client.
 * @returns The device rows, or `null` when the request fails.
 */
async function fetchDevices(http: HttpClient): Promise<Device[] | null> {
  try {
    const response = await http.get<Device[]>('/api/devices')
    return Array.isArray(response.data) ? response.data : []
  } catch (_error) {
    // Devices endpoint is optional; the section renders empty when unavailable.
    return null
  }
}

/** Props for {@link DevicesSection}. */
export interface DevicesSectionProps {
  /** Content to render after the device list. */
  children?: JSX.Element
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
  renderRowIcon?: (device: Device) => JSX.Element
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
 * @param props - Component props.
 * @returns The devices settings section.
 */
export function DevicesSection(props: DevicesSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const http = useHttpClient()
  const [fetchedDevices, setFetchedDevices] = createSignal<Device[]>([])
  const [loading, setLoading] = createSignal(props.devices === undefined)
  const [confirmingId, setConfirmingId] = createSignal<string | null>(null)
  const [revokingId, setRevokingId] = createSignal<string | null>(null)
  const [revokeErrors, setRevokeErrors] = createSignal<Record<string, string>>({})
  const [revokedDevices, setRevokedDevices] = createSignal<Record<string, Device>>({})
  const [renamingDevice, setRenamingDevice] = createSignal<Device | null>(null)
  const [renameValue, setRenameValue] = createSignal('')
  const [renaming, setRenaming] = createSignal(false)
  const [renameError, setRenameError] = createSignal('')

  const renameEnabled = (): boolean => Boolean(props.allowRename || props.onRename)

  const load = async (): Promise<void> => {
    if (props.devices !== undefined) return
    const rows = await fetchDevices(http)
    if (rows) setFetchedDevices(rows)
    setLoading(false)
  }

  createEffect(() => {
    if (props.devices !== undefined) {
      setLoading(false)
      return
    }
    let ignore = false
    onCleanup(() => {
      ignore = true
    })
    void fetchDevices(http).then((rows) => {
      if (ignore) return
      if (rows) setFetchedDevices(rows)
      setLoading(false)
    })
  })

  const listedDevices = createMemo<Device[]>(() => {
    const baseDevices = props.devices !== undefined ? [...props.devices] : fetchedDevices()
    if (!props.keepRevokedVisible) return baseDevices
    const revoked = revokedDevices()
    return [...baseDevices.filter((d) => !revoked[d.id]), ...Object.values(revoked)]
  })

  const revoke = async (device: Device): Promise<void> => {
    setRevokingId(device.id)
    setRevokeErrors((prev) => {
      if (!prev[device.id]) return prev
      const next = { ...prev }
      delete next[device.id]
      return next
    })
    try {
      if (props.onRevoke) {
        await props.onRevoke(device)
      } else {
        await http.delete(`/api/devices/${device.id}`)
      }
      setConfirmingId(null)
      if (props.keepRevokedVisible) {
        setRevokedDevices((prev) => ({ ...prev, [device.id]: device }))
      }
      await load()
    } catch (err) {
      const message =
        serverErrorMessage(err) ??
        t('settings.revokeDeviceFailed', undefined, {
          defaultValue: 'Could not revoke device.',
        })
      setRevokeErrors((prev) => ({ ...prev, [device.id]: message }))
    } finally {
      setRevokingId(null)
    }
  }

  const openRename = (device: Device): void => {
    setRenamingDevice(device)
    setRenameValue(device.name || device.platform)
    setRenameError('')
  }

  const submitRename = async (e: Event): Promise<void> => {
    e.preventDefault()
    const target = renamingDevice()
    if (!target || renaming()) return
    const nextName = renameValue().trim()
    if (!nextName) {
      setRenameError(
        t(
          'settings.fieldRequired',
          {
            field: t('settings.deviceName', undefined, { defaultValue: 'Device name' }),
          },
          { defaultValue: '{{field}} is required.' },
        ),
      )
      return
    }
    if (nextName === target.name) {
      setRenamingDevice(null)
      return
    }
    setRenaming(true)
    setRenameError('')
    try {
      if (props.onRename) {
        await props.onRename(target, nextName)
      } else {
        await http.patch(`/api/devices/${target.id}`, { name: nextName })
      }
      if (props.devices === undefined) {
        setFetchedDevices((prev) =>
          prev.map((d) => (d.id === target.id ? { ...d, name: nextName } : d)),
        )
      }
      setRenamingDevice(null)
    } catch (err) {
      setRenameError(
        serverErrorMessage(err) ??
          t('settings.renameDeviceFailed', undefined, {
            defaultValue: 'Could not rename device.',
          }),
      )
    } finally {
      setRenaming(false)
    }
  }

  const trailing = (device: Device): JSX.Element => {
    if (props.renderRowIcon) return props.renderRowIcon(device)
    const displayName = device.name || device.platform
    if (revokedDevices()[device.id]) {
      return (
        <span class={cm.cn(cm.textSize('xs'), cm.textError)} {...molIdProps('device-revoked')}>
          {t('settings.deviceRevoked', undefined, { defaultValue: 'Device Revoked' })}
        </span>
      )
    }
    if (confirmingId() === device.id) {
      return (
        <Flex align="center" gap="sm">
          <Button
            variant="ghost"
            size="sm"
            disabled={revokingId() === device.id}
            onClick={() => setConfirmingId(null)}
          >
            {t('common.cancel', undefined, { defaultValue: 'Cancel' })}
          </Button>
          <Button
            color="error"
            size="sm"
            loading={revokingId() === device.id}
            aria-label={t(
              'settings.confirmRevokeDeviceNamed',
              { name: displayName },
              { defaultValue: 'Confirm revoke {{name}}' },
            )}
            onClick={() => void revoke(device)}
            {...molIdProps('device-revoke-confirm')}
          >
            {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
          </Button>
        </Flex>
      )
    }
    if (renameEnabled()) {
      return (
        <Flex align="center" gap="sm">
          <Button
            variant="ghost"
            size="sm"
            aria-label={t(
              'settings.renameDeviceNamed',
              { name: displayName },
              { defaultValue: 'Rename {{name}}' },
            )}
            onClick={() => openRename(device)}
            {...molIdProps('device-rename')}
          >
            {t('settings.renameDevice', undefined, { defaultValue: 'Rename' })}
          </Button>
          <Show when={!device.isCurrent}>
            <Button
              variant="ghost"
              size="sm"
              aria-label={t(
                'settings.revokeDeviceNamed',
                { name: displayName },
                { defaultValue: 'Revoke {{name}}' },
              )}
              onClick={() => setConfirmingId(device.id)}
              {...molIdProps('device-revoke')}
            >
              {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
            </Button>
          </Show>
        </Flex>
      )
    }
    if (device.isCurrent) return <Icon name="chevron-right" size={16} className={cm.textSubtle} />
    return (
      <Button
        variant="ghost"
        size="sm"
        aria-label={t(
          'settings.revokeDeviceNamed',
          { name: displayName },
          { defaultValue: 'Revoke {{name}}' },
        )}
        onClick={() => setConfirmingId(device.id)}
        {...molIdProps('device-revoke')}
      >
        {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
      </Button>
    )
  }

  return (
    <>
      <section
        class={props.className ? cm.cn(props.className) : undefined}
        aria-labelledby={props.headingId}
        data-mol-id={props.dataMolId}
      >
        <Flex align="center" gap="sm" className={cm.sp('mb', 3)}>
          <h3 id={props.headingId} class={cm.sectionHeading}>
            {t('settings.devices', undefined, { defaultValue: 'Devices' })}
          </h3>
          <Show when={props.showCount && !loading()}>
            <span class={cm.cn(cm.textSize('xs'), cm.textSubtle)} {...molIdProps('device-count')}>
              {listedDevices().length === 1
                ? t('settings.deviceCountOne', undefined, { defaultValue: '1 device' })
                : t(
                    'settings.deviceCount',
                    { count: listedDevices().length },
                    { defaultValue: '{{count}} devices' },
                  )}
            </span>
          </Show>
          <Show when={loading()}>
            <Spinner size="xs" />
          </Show>
        </Flex>
        <Show
          when={listedDevices().length > 0}
          fallback={
            <Show when={!loading()}>
              <p class={cm.cn(cm.textSize('sm'), cm.textMuted)}>
                {t('settings.noDevices', undefined, { defaultValue: 'No devices found' })}
              </p>
            </Show>
          }
        >
          <ul class={cm.stack(2)}>
            <For each={listedDevices()}>
              {(device) => (
                <li data-mol-id="device" data-device-id={device.id}>
                  <Flex
                    align="center"
                    justify="between"
                    className={cm.cn(cm.textSize('sm'), cm.sp('py', 1))}
                  >
                    <span>
                      {device.name || device.platform}
                      <Show when={device.isCurrent}>
                        <span class={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2))}>
                          {t('settings.thisDevice', undefined, { defaultValue: 'This Device' })}
                        </span>
                      </Show>
                      <Show when={props.showLastSeen && device.lastSeen}>
                        <span class={cm.cn(cm.display('block'), cm.textSize('xs'), cm.textMuted)}>
                          {device.lastSeen}
                        </span>
                      </Show>
                    </span>
                    {trailing(device)}
                  </Flex>
                  <Show when={confirmingId() === device.id}>
                    <p class={cm.cn(cm.textSize('xs'), cm.textMuted, cm.sp('mt', 1))}>
                      {t('settings.revokeDeviceWarning', undefined, {
                        defaultValue: "This device's access will be revoked shortly. Sign it out?",
                      })}
                    </p>
                  </Show>
                  <Show when={revokeErrors()[device.id]}>
                    <p role="alert" class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 1))}>
                      {revokeErrors()[device.id]}
                    </p>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
        {props.children}
      </section>

      <Show when={renameEnabled()}>
        <Modal
          open={renamingDevice() !== null}
          onClose={() => {
            setRenamingDevice(null)
            setRenameError('')
          }}
          title={t('settings.renameDeviceTitle', undefined, { defaultValue: 'Rename device' })}
        >
          <Show when={renameError()}>
            <Alert status="error" className={cm.sp('mb', 4)}>
              {renameError()}
            </Alert>
          </Show>
          <form noValidate class={cm.stack(4)} onSubmit={(e) => void submitRename(e)}>
            <div>
              <Input
                id="rename-device-name"
                label={t('settings.deviceName', undefined, { defaultValue: 'Device name' })}
                type="text"
                value={renameValue()}
                onChange={(e) => setRenameValue((e.target as HTMLInputElement).value)}
                maxLength={100}
                required
                {...molIdProps('device-rename-input')}
              />
            </div>
            <Button
              type="submit"
              fullWidth
              loading={renaming()}
              {...molIdProps('device-rename-save')}
            >
              {renaming()
                ? t('settings.saving', undefined, { defaultValue: 'Saving...' })
                : t('settings.save', undefined, { defaultValue: 'Save' })}
            </Button>
          </form>
        </Modal>
      </Show>
    </>
  )
}
