import { type JSX, type ReactNode, useEffect, useState } from 'react'

import type { HttpClient } from '@molecule/app-http'
import { useHttpClient, useTranslation } from '@molecule/app-react'
import { getClassMap } from '@molecule/app-ui'
import { Button, Flex, Icon, Spinner } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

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
export interface DevicesSectionProps {
  /** Additional content displayed after the device list. */
  children?: ReactNode
  /** Classes applied to the section. */
  className?: string
  /**
   * Custom trailing element per device row, replacing the built-in revoke
   * control. Render nothing to suppress the control entirely.
   */
  renderRowIcon?: (device: Device) => ReactNode
}

/**
 * Devices section — lists the user's registered devices and lets them
 * revoke (sign out) any device other than the one they're currently using.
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
  children,
  className,
}: DevicesSectionProps = {}): JSX.Element {
  const cm = getClassMap()
  const { t } = useTranslation()
  const http = useHttpClient()
  const [devices, setDevices] = useState<Device[]>([])
  const [loading, setLoading] = useState(true)
  const [confirmingId, setConfirmingId] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)

  const load = async (): Promise<void> => {
    const rows = await fetchDevices(http)
    if (rows) setDevices(rows)
    setLoading(false)
  }

  // The first read settles from the request's own continuation: the effect body
  // itself writes no state, and a response that arrives after unmount is
  // dropped.
  useEffect(() => {
    let ignore = false
    void fetchDevices(http).then((rows) => {
      if (ignore) return
      if (rows) setDevices(rows)
      setLoading(false)
    })
    return () => {
      ignore = true
    }
  }, [http])

  const revoke = async (id: string): Promise<void> => {
    setRevokingId(id)
    try {
      await http.delete(`/api/devices/${id}`)
      setConfirmingId(null)
      await load()
    } catch (_error) {
      // Best-effort — keep the row so the user can retry the revoke.
    } finally {
      setRevokingId(null)
    }
  }

  const trailing = (device: Device): ReactNode => {
    if (renderRowIcon) return renderRowIcon(device)
    if (device.isCurrent) return <Icon name="chevron-right" size={16} className={cm.textSubtle} />
    if (confirmingId === device.id) {
      return (
        <Flex align="center" gap="sm">
          <Button
            variant="ghost"
            size="sm"
            disabled={revokingId === device.id}
            onClick={() => setConfirmingId(null)}
          >
            {t('common.cancel', undefined, { defaultValue: 'Cancel' })}
          </Button>
          <Button
            color="error"
            size="sm"
            loading={revokingId === device.id}
            onClick={() => revoke(device.id)}
            data-mol-id="device-revoke-confirm"
          >
            {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
          </Button>
        </Flex>
      )
    }
    return (
      <Button
        variant="ghost"
        size="sm"
        onClick={() => setConfirmingId(device.id)}
        data-mol-id="device-revoke"
      >
        {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
      </Button>
    )
  }

  return (
    <Box as="section" className={cm.cn(className) || undefined}>
      <Flex align="center" gap="sm" className={cm.sp('mb', 3)}>
        <Text as="h3" className={cm.sectionHeading}>
          {t('settings.devices', undefined, { defaultValue: 'Devices' })}
        </Text>
        {loading && <Spinner size="xs" />}
      </Flex>
      {devices.length > 0 ? (
        <Box as="ul" className={cm.stack(2)}>
          {devices.map((device) => (
            <Box as="li" key={device.id}>
              <Flex
                align="center"
                justify="between"
                className={cm.cn(cm.textSize('sm'), cm.sp('py', 1))}
              >
                <Text as="span">
                  {device.name || device.platform}
                  {device.isCurrent ? (
                    <Text
                      as="span"
                      className={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2))}
                    >
                      {t('settings.thisDevice', undefined, { defaultValue: 'This Device' })}
                    </Text>
                  ) : null}
                </Text>
                {trailing(device)}
              </Flex>
              {confirmingId === device.id ? (
                <Text as="p" className={cm.cn(cm.textSize('xs'), cm.textMuted, cm.sp('mt', 1))}>
                  {t('settings.revokeDeviceWarning', undefined, {
                    defaultValue: "This device's access will be revoked shortly. Sign it out?",
                  })}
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
      {children}
    </Box>
  )
}
