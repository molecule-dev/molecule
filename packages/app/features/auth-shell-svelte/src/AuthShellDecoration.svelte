<!--
  AuthShellDecoration: the Svelte counterpart of
  `@molecule/app-auth-shell-react`'s `AuthShellDecoration` — absolute-positioned
  background decoration (orbs, mesh gradients, radial glows).
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AuthShellDecorationProps } from './types.js'

  let { children, className }: AuthShellDecorationProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.authShellDecoration, className)}>{@render children?.()}</div>
