<!--
  UserMenu: avatar-style trigger that opens the app's settings panel in a
  drawer. The panel content is passed as children and dismisses the drawer
  via usePanelClose(); the drawer closes on route change.
-->
<script lang="ts">
  import { untrack } from 'svelte'

  import { useLocation, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { UserMenuProps } from '../types.js'
  import Button from './Button.svelte'
  import Icon from './Icon.svelte'
  import Modal from './Modal.svelte'
  import PanelCloseProvider from './PanelCloseProvider.svelte'

  let {
    children,
    ariaLabelKey = 'userMenu.open',
    ariaLabelDefault = 'Open user menu',
    triggerIcon = 'user',
    triggerIconSize = 20,
    dataMolId = 'user-menu',
    className,
    disabled,
    onClick,
    open: openProp,
    defaultOpen = false,
    onOpenChange,
    side = 'right',
    title,
  }: UserMenuProps = $props()

  const { t } = useTranslation()
  const location = useLocation()
  const cm = $derived(getClassMap())
  let uncontrolledOpen = $state(untrack(() => defaultOpen))
  const isControlled = $derived(openProp !== undefined)
  const open = $derived(openProp !== undefined ? openProp : uncontrolledOpen)
  const setOpen = (next: boolean): void => {
    if (!isControlled) uncontrolledOpen = next
    onOpenChange?.(next)
  }

  // Close an uncontrolled drawer whenever the route changes (in-app navigation
  // and back/forward both update the location). Mounting is not a route change,
  // and controlled hosts own `open` explicitly (e.g. a `/settings` route).
  let seenRoute: string | null = null
  $effect(() => {
    const route = `${$location.pathname}${$location.search}`
    if (route === seenRoute) return
    const mounting = seenRoute === null
    seenRoute = route
    if (!mounting && !untrack(() => isControlled)) uncontrolledOpen = false
  })
</script>

<Button
  variant="ghost"
  size="icon"
  onClick={onClick ?? (() => setOpen(true))}
  aria-label={t(ariaLabelKey, {}, { defaultValue: ariaLabelDefault })}
  data-mol-id={dataMolId}
  className={cm.cn(cm.minH(10), cm.minW(10), className)}
  {disabled}
>
  <Icon name={triggerIcon} size={triggerIconSize} />
</Button>
<Modal
  {open}
  onClose={() => setOpen(false)}
  title={title ?? t('nav.settings', {}, { defaultValue: 'Settings' })}
  className={side === 'left' ? cm.cn(cm.drawer, cm.drawerLeft) : cm.drawer}
>
  <PanelCloseProvider close={() => setOpen(false)}>{@render children?.()}</PanelCloseProvider>
</Modal>
