import { type JSX, type ReactNode, useEffect, useState } from 'react'

import { type HttpClient, serverErrorMessage } from '@molecule/app-http'
import { useHttpClient, useTranslation } from '@molecule/app-react'
import { getClassMap, type KitEvent } from '@molecule/app-ui'
import { Alert, Button, Flex, Icon, Input, Modal, Spinner } from '@molecule/app-ui-react'
import { Box, FormArea, Text } from '@molecule/app-ui-react/elements'

import { SettingsSectionFrame } from './sectionFrame.js'
import type { SettingsSectionCollapsibleProps } from './SettingsSection.js'

/** A user's registered device (subset rendered in the settings list). */
export interface Device {
  id: string
  name: string
  platform: string
  lastSeen?: string
  /** `true` for the device making the current request (the API marks it). */
  isCurrent?: boolean
}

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
export interface DevicesSectionProps extends SettingsSectionCollapsibleProps {
  /** Additional content displayed after the device list. */
  children?: ReactNode
  /** Classes applied to the section. */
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
  renderRowIcon?: (device: Device) => ReactNode
}

/** Reads the string value from a kit input event. */
function readInputValue(event: KitEvent): string {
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
 */
export function DevicesSection({
  renderRowIcon,
  devices: controlledDevices,
  allowRename,
  onRename,
  onRevoke,
  keepRevokedVisible = false,
  showCount = false,
  showLastSeen = false,
  headingId,
  dataMolId,
  children,
  className,
  variant,
  collapsible,
  defaultOpen,
  open,
  onOpenChange,
  summary,
}: DevicesSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const http = useHttpClient()
  const [fetchedDevices, setFetchedDevices] = useState<Device[]>([])
  const [loading, setLoading] = useState(controlledDevices === undefined)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [revokeErrors, setRevokeErrors] = useState<Record<string, string>>({})
  const [revokedDevices, setRevokedDevices] = useState<Record<string, Device>>({})
  const [renamingDevice, setRenamingDevice] = useState<Device | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [renaming, setRenaming] = useState(false)
  const [renameError, setRenameError] = useState('')

  const renameEnabled = Boolean(allowRename || onRename)

  const load = async (): Promise<void> => {
    if (controlledDevices !== undefined) return
    const rows = await fetchDevices(http)
    if (rows) setFetchedDevices(rows)
    setLoading(false)
  }

  // The first read settles from the request's own continuation: the effect body
  // itself writes no state, and a response that arrives after unmount is
  // dropped.
  useEffect(() => {
    if (controlledDevices !== undefined) {
      setLoading(false)
      return
    }
    let ignore = false
    void fetchDevices(http).then((rows) => {
      if (ignore) return
      if (rows) setFetchedDevices(rows)
      setLoading(false)
    })
    return () => {
      ignore = true
    }
  }, [http, controlledDevices])

  const baseDevices = controlledDevices !== undefined ? [...controlledDevices] : fetchedDevices
  const listedDevices = keepRevokedVisible
    ? [...baseDevices.filter((d) => !revokedDevices[d.id]), ...Object.values(revokedDevices)]
    : baseDevices

  const revoke = async (device: Device): Promise<void> => {
    setRevokingId(device.id)
    setRevokeErrors((prev) => {
      if (!prev[device.id]) return prev
      const next = { ...prev }
      delete next[device.id]
      return next
    })
    try {
      if (onRevoke) {
        await onRevoke(device)
      } else {
        await http.delete(`/api/devices/${device.id}`)
      }
      setConfirmingId(null)
      if (keepRevokedVisible) {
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

  const submitRename = async (e: KitEvent): Promise<void> => {
    e.preventDefault()
    if (!renamingDevice || renaming) return
    const nextName = renameValue.trim()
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
    if (nextName === renamingDevice.name) {
      setRenamingDevice(null)
      return
    }
    setRenaming(true)
    setRenameError('')
    try {
      if (onRename) {
        await onRename(renamingDevice, nextName)
      } else {
        await http.patch(`/api/devices/${renamingDevice.id}`, { name: nextName })
      }
      if (controlledDevices === undefined) {
        setFetchedDevices((prev) =>
          prev.map((d) => (d.id === renamingDevice.id ? { ...d, name: nextName } : d)),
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

  const buttonNoWrap = cm.cn(cm.shrink0, cm.whiteSpace('nowrap'))
  const stackedActions = renameEnabled && !renderRowIcon

  const trailing = (device: Device): ReactNode => {
    if (renderRowIcon) return renderRowIcon(device)
    const displayName = device.name || device.platform
    if (revokedDevices[device.id]) {
      return (
        <Text
          as="span"
          className={cm.cn(cm.textSize('xs'), cm.textError)}
          data-mol-id="device-revoked"
        >
          {t('settings.deviceRevoked', undefined, { defaultValue: 'Device Revoked' })}
        </Text>
      )
    }
    if (confirmingId === device.id) {
      return (
        <Flex align="center" gap="sm" wrap="wrap">
          <Button
            variant="ghost"
            size="sm"
            className={buttonNoWrap}
            disabled={revokingId === device.id}
            onClick={() => setConfirmingId(null)}
          >
            {t('common.cancel', undefined, { defaultValue: 'Cancel' })}
          </Button>
          <Button
            color="error"
            size="sm"
            className={buttonNoWrap}
            loading={revokingId === device.id}
            aria-label={t(
              'settings.confirmRevokeDeviceNamed',
              { name: displayName },
              { defaultValue: 'Confirm revoke {{name}}' },
            )}
            onClick={() => void revoke(device)}
            data-mol-id="device-revoke-confirm"
          >
            {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
          </Button>
        </Flex>
      )
    }
    if (renameEnabled) {
      return (
        <Flex align="center" gap="sm" wrap="wrap">
          <Button
            variant="ghost"
            size="sm"
            className={buttonNoWrap}
            aria-label={t(
              'settings.renameDeviceNamed',
              { name: displayName },
              { defaultValue: 'Rename {{name}}' },
            )}
            onClick={() => openRename(device)}
            data-mol-id="device-rename"
          >
            {t('settings.renameDevice', undefined, { defaultValue: 'Rename' })}
          </Button>
          {!device.isCurrent && (
            <Button
              variant="ghost"
              size="sm"
              className={buttonNoWrap}
              aria-label={t(
                'settings.revokeDeviceNamed',
                { name: displayName },
                { defaultValue: 'Revoke {{name}}' },
              )}
              onClick={() => setConfirmingId(device.id)}
              data-mol-id="device-revoke"
            >
              {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
            </Button>
          )}
        </Flex>
      )
    }
    if (device.isCurrent) return <Icon name="chevron-right" size={16} className={cm.textSubtle} />
    return (
      <Button
        variant="ghost"
        size="sm"
        className={buttonNoWrap}
        aria-label={t(
          'settings.revokeDeviceNamed',
          { name: displayName },
          { defaultValue: 'Revoke {{name}}' },
        )}
        onClick={() => setConfirmingId(device.id)}
        data-mol-id="device-revoke"
      >
        {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
      </Button>
    )
  }

  const countLabel =
    listedDevices.length === 1
      ? t('settings.deviceCountOne', undefined, { defaultValue: '1 device' })
      : t(
          'settings.deviceCount',
          { count: listedDevices.length },
          { defaultValue: '{{count}} devices' },
        )
  const autoSummary = summary ?? (loading ? undefined : countLabel)
  const showHeaderCount = showCount && !loading && !collapsible
  const addon = (
    <>
      {showHeaderCount && (
        <Text
          as="span"
          className={cm.cn(cm.textSize('xs'), cm.textSubtle)}
          data-mol-id="device-count"
        >
          {countLabel}
        </Text>
      )}
      {loading && <Spinner size="xs" />}
    </>
  )

  return (
    <>
      <SettingsSectionFrame
        title={t('settings.devices', undefined, { defaultValue: 'Devices' })}
        headingId={headingId}
        headerAddon={showHeaderCount || loading ? addon : undefined}
        className={className}
        dataMolId={dataMolId}
        variant={variant}
        collapsible={collapsible}
        defaultOpen={defaultOpen}
        open={open}
        onOpenChange={onOpenChange}
        summary={autoSummary}
      >
        {listedDevices.length > 0 ? (
          <Box as="ul" className={cm.stack(3)}>
            {listedDevices.map((device) => (
              <Box as="li" key={device.id} data-mol-id="device" data-device-id={device.id}>
                {stackedActions ? (
                  <Box as="div" className={cm.cn(cm.stack(2), cm.textSize('sm'), cm.sp('py', 1))}>
                    <Text as="span" className={cm.minW(0)}>
                      {device.name || device.platform}
                      {device.isCurrent ? (
                        <Text
                          as="span"
                          className={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2))}
                        >
                          {t('settings.thisDevice', undefined, { defaultValue: 'This Device' })}
                        </Text>
                      ) : null}
                      {showLastSeen && device.lastSeen ? (
                        <Text
                          as="span"
                          className={cm.cn(cm.display('block'), cm.textSize('xs'), cm.textMuted)}
                        >
                          {device.lastSeen}
                        </Text>
                      ) : null}
                    </Text>
                    {trailing(device)}
                  </Box>
                ) : (
                  <Flex
                    align="center"
                    justify="between"
                    gap="sm"
                    className={cm.cn(cm.textSize('sm'), cm.sp('py', 1))}
                  >
                    <Text as="span" className={cm.minW(0)}>
                      {device.name || device.platform}
                      {device.isCurrent ? (
                        <Text
                          as="span"
                          className={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2))}
                        >
                          {t('settings.thisDevice', undefined, { defaultValue: 'This Device' })}
                        </Text>
                      ) : null}
                      {showLastSeen && device.lastSeen ? (
                        <Text
                          as="span"
                          className={cm.cn(cm.display('block'), cm.textSize('xs'), cm.textMuted)}
                        >
                          {device.lastSeen}
                        </Text>
                      ) : null}
                    </Text>
                    {trailing(device)}
                  </Flex>
                )}
                {confirmingId === device.id ? (
                  <Text as="p" className={cm.cn(cm.textSize('xs'), cm.textMuted, cm.sp('mt', 2))}>
                    {t('settings.revokeDeviceWarning', undefined, {
                      defaultValue: "This device's access will be revoked shortly. Sign it out?",
                    })}
                  </Text>
                ) : null}
                {revokeErrors[device.id] ? (
                  <Text
                    as="p"
                    role="alert"
                    className={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))}
                  >
                    {revokeErrors[device.id]}
                  </Text>
                ) : null}
              </Box>
            ))}
          </Box>
        ) : (
          !loading && (
            <Text as="p" className={cm.cn(cm.textSize('sm'), cm.textMuted)}>
              {t('settings.noDevices', undefined, { defaultValue: 'No devices found' })}
            </Text>
          )
        )}
        {children ? (
          <Box as="div" className={cm.sp('mt', 3)}>
            {children}
          </Box>
        ) : null}
      </SettingsSectionFrame>

      {renameEnabled && (
        <Modal
          open={renamingDevice !== null}
          onClose={() => {
            setRenamingDevice(null)
            setRenameError('')
          }}
          title={t('settings.renameDeviceTitle', undefined, { defaultValue: 'Rename device' })}
        >
          {renameError ? (
            <Alert status="error" className={cm.sp('mb', 4)}>
              {renameError}
            </Alert>
          ) : null}
          <FormArea as="form" noValidate onSubmit={submitRename} className={cm.stack(4)}>
            <Box as="div">
              <Input
                id="rename-device-name"
                label={t('settings.deviceName', undefined, { defaultValue: 'Device name' })}
                type="text"
                value={renameValue}
                onChange={(e) => setRenameValue(readInputValue(e))}
                maxLength={100}
                required
                data-mol-id="device-rename-input"
              />
            </Box>
            <Button type="submit" fullWidth loading={renaming} data-mol-id="device-rename-save">
              {renaming
                ? t('settings.saving', undefined, { defaultValue: 'Saving...' })
                : t('settings.save', undefined, { defaultValue: 'Save' })}
            </Button>
          </FormArea>
        </Modal>
      )}
    </>
  )
}
