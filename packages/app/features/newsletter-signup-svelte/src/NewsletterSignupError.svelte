<!--
  NewsletterSignupError: error alert sub-component for composing a NewsletterSignup.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { NewsletterSignupErrorProps } from './types.js'

  let { children, className, dataMolId }: NewsletterSignupErrorProps = $props()

  const cm = $derived(getClassMap())
</script>

<p role="alert" data-mol-id={dataMolId} class={cm.cn(cm.textSize('sm'), className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</p>
