<!--
  DevicesSection: lists the user's registered devices, lets them rename
  devices (when `allowRename` / `onRename` is set), and lets them revoke
  (sign out) any device other than the one they're currently using.

  Revoking deletes the device row (`DELETE /api/devices/:id`). The API's
  authorization layer enforces server-side revocation: it rejects that
  device's session the next time it makes a request (within the device-exists
  cache TTL), so the removed device is actually signed out — not just hidden
  from the list. The current device is labelled "This device" and is not
  revocable here (use Sign out for the current session). Recreates molecule
  v1's device-revocation behaviour.

  Apps that want a different trailing element per row can pass a
  `renderRowIcon` snippet (which then replaces the built-in revoke control);
  render nothing in it to suppress it entirely.
-->
<script lang="ts">
  import { type HttpClient, serverErrorMessage } from '@molecule/app-http'
  import { useHttpClient, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Alert, Button, Flex, Icon, Input, Modal, Spinner } from '@molecule/app-ui-svelte'

  import SettingsSectionFrame from './SettingsSectionFrame.svelte'
  import type { Device, DevicesSectionProps } from './types.js'

  /**
   * Reads the current device list, or `null` when the endpoint is unavailable.
   *
   * GET /api/devices responds with the ARRAY itself (see the device resource's
   * query handler) — `response.data` IS the rows.
   */
  async function fetchDevices(client: HttpClient): Promise<Device[] | null> {
    try {
      const response = await client.get<Device[]>('/api/devices')
      return Array.isArray(response.data) ? response.data : []
    } catch (_error) {
      // Devices endpoint is optional; the section renders empty when unavailable.
      return null
    }
  }

  const {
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
  }: DevicesSectionProps = $props()

  const cm = $derived(getClassMap())
  const { t } = useTranslation()
  const http = useHttpClient()

  let fetchedDevices = $state<Device[]>([])
  let fetching = $state(true)
  const loading = $derived(controlledDevices === undefined && fetching)
  let confirmingId = $state<string | null>(null)
  let revokingId = $state<string | null>(null)
  let revokeErrors = $state<Record<string, string>>({})
  let revokedDevices = $state<Record<string, Device>>({})
  let renamingDevice = $state<Device | null>(null)
  let renameValue = $state('')
  let renaming = $state(false)
  let renameError = $state('')

  const renameEnabled = $derived(Boolean(allowRename || onRename))
  const buttonNoWrap = $derived(cm.cn(cm.shrink0, cm.whiteSpace('nowrap')))
  const stackedActions = $derived(renameEnabled && !renderRowIcon)

  const load = async (): Promise<void> => {
    if (controlledDevices !== undefined) return
    const rows = await fetchDevices(http)
    if (rows) fetchedDevices = rows
    fetching = false
  }

  $effect(() => {
    if (controlledDevices !== undefined) {
      fetching = false
      return
    }
    let ignore = false
    fetching = true
    void fetchDevices(http).then((rows) => {
      if (ignore) return
      if (rows) fetchedDevices = rows
      fetching = false
    })
    return () => {
      ignore = true
    }
  })

  const baseDevices = $derived(
    controlledDevices !== undefined ? [...controlledDevices] : fetchedDevices,
  )
  const listedDevices = $derived(
    keepRevokedVisible
      ? [...baseDevices.filter((d) => !revokedDevices[d.id]), ...Object.values(revokedDevices)]
      : baseDevices,
  )

  const countLabel = $derived(
    listedDevices.length === 1
      ? t('settings.deviceCountOne', undefined, { defaultValue: '1 device' })
      : t(
          'settings.deviceCount',
          { count: listedDevices.length },
          { defaultValue: '{{count}} devices' },
        ),
  )
  const showHeaderCount = $derived(showCount && !loading && !collapsible)

  const revoke = async (device: Device): Promise<void> => {
    revokingId = device.id
    if (revokeErrors[device.id]) {
      const next = { ...revokeErrors }
      delete next[device.id]
      revokeErrors = next
    }
    try {
      if (onRevoke) {
        await onRevoke(device)
      } else {
        await http.delete(`/api/devices/${device.id}`)
      }
      confirmingId = null
      if (keepRevokedVisible) {
        revokedDevices = { ...revokedDevices, [device.id]: device }
      }
      await load()
    } catch (err) {
      const message =
        serverErrorMessage(err) ??
        t('settings.revokeDeviceFailed', undefined, {
          defaultValue: 'Could not revoke device.',
        })
      revokeErrors = { ...revokeErrors, [device.id]: message }
    } finally {
      revokingId = null
    }
  }

  const openRename = (device: Device): void => {
    renamingDevice = device
    renameValue = device.name || device.platform
    renameError = ''
  }

  const submitRename = async (e: { preventDefault: () => void }): Promise<void> => {
    e.preventDefault()
    if (!renamingDevice || renaming) return
    const target = renamingDevice
    const nextName = renameValue.trim()
    if (!nextName) {
      renameError = t(
        'settings.fieldRequired',
        {
          field: t('settings.deviceName', undefined, { defaultValue: 'Device name' }),
        },
        { defaultValue: '{{field}} is required.' },
      )
      return
    }
    if (nextName === target.name) {
      renamingDevice = null
      return
    }
    renaming = true
    renameError = ''
    try {
      if (onRename) {
        await onRename(target, nextName)
      } else {
        await http.patch(`/api/devices/${target.id}`, { name: nextName })
      }
      if (controlledDevices === undefined) {
        fetchedDevices = fetchedDevices.map((d) =>
          d.id === target.id ? { ...d, name: nextName } : d,
        )
      }
      renamingDevice = null
    } catch (err) {
      renameError =
        serverErrorMessage(err) ??
        t('settings.renameDeviceFailed', undefined, {
          defaultValue: 'Could not rename device.',
        })
    } finally {
      renaming = false
    }
  }
</script>

{#snippet headerAddonSnippet()}
  {#if showHeaderCount}
    <span class={cm.cn(cm.textSize('xs'), cm.textSubtle)} data-mol-id="device-count"
      >{countLabel}</span
    >
  {/if}
  {#if loading}<Spinner size="xs" />{/if}
{/snippet}

{#snippet deviceInfo(device: Device, displayName: string)}
  <span class={cm.minW(0)}
    >{displayName}{#if device.isCurrent}<span
        class={cm.cn(cm.textSize('xs'), cm.textSubtle, cm.sp('ml', 2))}
      >
        {t('settings.thisDevice', undefined, { defaultValue: 'This Device' })}
      </span>{/if}{#if showLastSeen && device.lastSeen}<span
        class={cm.cn(cm.display('block'), cm.textSize('xs'), cm.textMuted)}
      >
        {device.lastSeen}
      </span>{/if}</span
  >
{/snippet}

{#snippet trailing(device: Device, displayName: string)}
  {#if renderRowIcon}
    {@render renderRowIcon?.(device)}
  {:else if revokedDevices[device.id]}
    <span class={cm.cn(cm.textSize('xs'), cm.textError)} data-mol-id="device-revoked">
      {t('settings.deviceRevoked', undefined, { defaultValue: 'Device Revoked' })}
    </span>
  {:else if confirmingId === device.id}
    <Flex align="center" gap="sm" wrap="wrap">
      <Button
        variant="ghost"
        size="sm"
        className={buttonNoWrap}
        disabled={revokingId === device.id}
        onClick={() => (confirmingId = null)}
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
  {:else if renameEnabled}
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
      {#if !device.isCurrent}
        <Button
          variant="ghost"
          size="sm"
          className={buttonNoWrap}
          aria-label={t(
            'settings.revokeDeviceNamed',
            { name: displayName },
            { defaultValue: 'Revoke {{name}}' },
          )}
          onClick={() => (confirmingId = device.id)}
          data-mol-id="device-revoke"
        >
          {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
        </Button>
      {/if}
    </Flex>
  {:else if device.isCurrent}
    <Icon name="chevron-right" size={16} className={cm.textSubtle} />
  {:else}
    <Button
      variant="ghost"
      size="sm"
      className={buttonNoWrap}
      aria-label={t(
        'settings.revokeDeviceNamed',
        { name: displayName },
        { defaultValue: 'Revoke {{name}}' },
      )}
      onClick={() => (confirmingId = device.id)}
      data-mol-id="device-revoke"
    >
      {t('settings.signOutDevice', undefined, { defaultValue: 'Sign out' })}
    </Button>
  {/if}
{/snippet}

<SettingsSectionFrame
  title={t('settings.devices', undefined, { defaultValue: 'Devices' })}
  {headingId}
  headerAddon={showHeaderCount || loading ? headerAddonSnippet : undefined}
  {className}
  {dataMolId}
  {variant}
  {collapsible}
  {defaultOpen}
  {open}
  {onOpenChange}
  summary={summary ?? (loading ? undefined : countLabel)}
>
  {#if listedDevices.length > 0}
    <ul class={cm.stack(3)}>
      {#each listedDevices as device (device.id)}
        {@const displayName = device.name || device.platform}
        <li data-mol-id="device" data-device-id={device.id}>
          {#if stackedActions}
            <div class={cm.cn(cm.stack(2), cm.textSize('sm'), cm.sp('py', 1))}>
              {@render deviceInfo(device, displayName)}
              {@render trailing(device, displayName)}
            </div>
          {:else}
            <Flex
              align="center"
              justify="between"
              gap="sm"
              className={cm.cn(cm.textSize('sm'), cm.sp('py', 1))}
            >
              {@render deviceInfo(device, displayName)}
              {@render trailing(device, displayName)}
            </Flex>
          {/if}
          {#if confirmingId === device.id}
            <p class={cm.cn(cm.textSize('xs'), cm.textMuted, cm.sp('mt', 2))}>
              {t('settings.revokeDeviceWarning', undefined, {
                defaultValue: "This device's access will be revoked shortly. Sign it out?",
              })}
            </p>
          {/if}
          {#if revokeErrors[device.id]}
            <p role="alert" class={cm.cn(cm.textSize('xs'), cm.textError, cm.sp('mt', 2))}>
              {revokeErrors[device.id]}
            </p>
          {/if}
        </li>
      {/each}
    </ul>
  {:else if !loading}
    <p class={cm.cn(cm.textSize('sm'), cm.textMuted)}>
      {t('settings.noDevices', undefined, { defaultValue: 'No devices found' })}
    </p>
  {/if}
  {#if typeof children === 'function'}
    <div class={cm.sp('mt', 3)}>{@render children?.()}</div>
  {:else if children !== undefined && children !== null}
    <div class={cm.sp('mt', 3)}>{children}</div>
  {/if}
</SettingsSectionFrame>

{#if renameEnabled}
  <Modal
    open={renamingDevice !== null}
    onClose={() => {
      renamingDevice = null
      renameError = ''
    }}
    title={t('settings.renameDeviceTitle', undefined, { defaultValue: 'Rename device' })}
  >
    {#if renameError}
      <Alert status="error" className={cm.sp('mb', 4)}>
        {renameError}
      </Alert>
    {/if}
    <form novalidate onsubmit={submitRename} class={cm.stack(4)}>
      <div>
        <Input
          id="rename-device-name"
          label={t('settings.deviceName', undefined, { defaultValue: 'Device name' })}
          type="text"
          value={renameValue}
          onValueChange={(value) => (renameValue = value)}
          maxLength={100}
          required
          data-mol-id="device-rename-input"
        />
      </div>
      <Button type="submit" fullWidth loading={renaming} data-mol-id="device-rename-save">
        {renaming
          ? t('settings.saving', undefined, { defaultValue: 'Saving...' })
          : t('settings.save', undefined, { defaultValue: 'Save' })}
      </Button>
    </form>
  </Modal>
{/if}
