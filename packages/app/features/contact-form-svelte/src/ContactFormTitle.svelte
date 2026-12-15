<!--
  ContactFormTitle: form heading for ContactForm.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ContactFormTitleProps } from './types.js'

  let { children, className, dataMolId }: ContactFormTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h3 data-mol-id={dataMolId} class={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h3>
