<!--
  UserMenuPopoverSignOut: the sign-out nav item — closes the popover and
  calls auth.logout(); a logout failure does not crash the panel.
-->
<script lang="ts">
  import { getContext } from 'svelte'

  import { useAuth, useAuthClient, useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { UserMenuPopoverSignOutProps } from '../types.js'
  import {
    USER_MENU_POPOVER_CONTEXT,
    type UserMenuPopoverContextValue,
  } from '../user-menu-popover.svelte.js'

  let {
    children,
    labelKey = 'userMenu.signOut',
    labelDefault = 'Sign out',
    dataMolId = 'user-menu-sign-out',
    className,
  }: UserMenuPopoverSignOutProps = $props()

  const { t } = useTranslation()
  const cm = $derived(getClassMap())
  const { isAuthenticated } = useAuth()
  const client = useAuthClient()
  const ctx = getContext<UserMenuPopoverContextValue>(USER_MENU_POPOVER_CONTEXT)
  if (!ctx) {
    throw new Error('<UserMenuPopoverSignOut> must be rendered inside <UserMenuPopover>')
  }
</script>

{#if $isAuthenticated}
  <button
    type="button"
    data-mol-id={dataMolId}
    onclick={async () => {
      ctx.setOpen(false)
      try {
        await client.logout?.()
      } catch (_error) {
        // A logout failure should not crash the panel — the user is already
        // treated as signed-out from the UI perspective.
      }
    }}
    class={cm.cn(
      cm.sp('px', 3),
      cm.sp('py', 2),
      cm.textSize('sm'),
      cm.fontWeight('semibold'),
      cm.displayBlock,
      cm.w('full'),
      cm.textError,
      cm.userMenuPopoverSignOut,
      className,
    )}
  >
    {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{:else}{t(
        labelKey,
        {},
        { defaultValue: labelDefault },
      )}{/if}
  </button>
{/if}
