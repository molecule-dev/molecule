<!--
  ContactFormSuccess: success state container for ContactForm.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ContactFormSuccessProps } from './types.js'

  let { children, className, dataMolId }: ContactFormSuccessProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(className) || undefined}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
