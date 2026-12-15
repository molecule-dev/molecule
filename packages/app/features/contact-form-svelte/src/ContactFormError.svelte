<!--
  ContactFormError: submission error alert for ContactForm.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { ContactFormErrorProps } from './types.js'

  let { children, className, dataMolId }: ContactFormErrorProps = $props()

  const cm = $derived(getClassMap())
</script>

<p role="alert" data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
