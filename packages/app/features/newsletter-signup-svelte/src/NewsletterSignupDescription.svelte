<!--
  NewsletterSignupDescription: supporting copy sub-component for composing a NewsletterSignup.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { NewsletterSignupDescriptionProps } from './types.js'

  let { children, className, dataMolId }: NewsletterSignupDescriptionProps = $props()

  const cm = $derived(getClassMap())
</script>

<p data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
