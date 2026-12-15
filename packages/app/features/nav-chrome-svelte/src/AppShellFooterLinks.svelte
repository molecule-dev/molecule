<script lang="ts">
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { AppShellFooterLinksProps } from './types.js'

  let { children, className, dataMolId }: AppShellFooterLinksProps = $props()
  const { t } = useTranslation()
  const cm = $derived(getClassMap())
  const navLabel = $derived(t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' }))
</script>

<nav
  aria-label={navLabel}
  data-mol-id={dataMolId}
  class={cm.cn(cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }), className)}
>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</nav>
