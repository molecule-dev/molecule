<!--
  NewsletterSignupTitle: heading sub-component for composing a NewsletterSignup.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { NewsletterSignupTitleProps } from './types.js'

  let { children, className, dataMolId }: NewsletterSignupTitleProps = $props()

  const cm = $derived(getClassMap())
</script>

<h4 data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</h4>
