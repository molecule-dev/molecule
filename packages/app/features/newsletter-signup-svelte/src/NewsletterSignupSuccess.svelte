<!--
  NewsletterSignupSuccess: success container sub-component for composing a NewsletterSignup.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { NewsletterSignupSuccessProps } from './types.js'

  let { children, className, dataMolId }: NewsletterSignupSuccessProps = $props()

  const cm = $derived(getClassMap())
</script>

<div data-mol-id={dataMolId} class={cm.cn(className) || undefined}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
