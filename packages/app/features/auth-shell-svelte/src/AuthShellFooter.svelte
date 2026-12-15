<!--
  AuthShellFooter: the Svelte counterpart of
  `@molecule/app-auth-shell-react`'s `AuthShellFooter` — small footer text with
  a top border inside the card.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AuthShellFooterProps } from './types.js'

  let { children, className }: AuthShellFooterProps = $props()

  const cm = $derived(getClassMap())
</script>

<footer class={cm.cn(cm.textCenter, cm.textSize('sm'), cm.authShellFooter, className)}>
  {@render children?.()}
</footer>
