<!--
  AuthPageLayout: the Svelte counterpart of `@molecule/app-auth-ui-react`'s
  `AuthPageLayout` — standard centered auth page layout (`cm.authPageBody`
  wrapping `cm.authFormWrapper`), optional heading (screen-reader-only by
  default unless `showHeading` is true) / subheading, and composable children.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AuthPageLayoutProps } from './types.js'

  let {
    heading,
    showHeading = false,
    subheading,
    className,
    wrapperClassName,
    dataMolId,
    children,
  }: AuthPageLayoutProps = $props()

  const cm = $derived(getClassMap())
</script>

<section class={cm.cn(cm.authPageBody, className)} data-mol-id={dataMolId}>
  <div class={cm.cn(cm.authFormWrapper, wrapperClassName)}>
    {#if heading}
      <h1 class={showHeading ? cm.cn(cm.pageHeaderTitle, cm.authField) : cm.srOnly}>
        {heading}
      </h1>
    {/if}
    {#if subheading}
      <p class={cm.cn(cm.textMuted, cm.authField)}>
        {subheading}
      </p>
    {/if}
    {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
  </div>
</section>
