<!--
  AuthShellHeading: the Svelte counterpart of
  `@molecule/app-auth-shell-react`'s `AuthShellHeading` — centered heading block
  with optional eyebrow, h1 and subheading.
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'
  import { reactStyleText } from '@molecule/app-ui-svelte'

  import type { AuthShellHeadingProps } from './types.js'

  let {
    heading,
    subheading,
    eyebrow,
    headingClassName,
    headingStyle,
    className,
    children,
  }: AuthShellHeadingProps = $props()

  const cm = $derived(getClassMap())
</script>

<header class={cm.cn(cm.flex({ direction: 'col', align: 'center', gap: 'xs' }), className)}>
  {#if eyebrow}
    <span class={cm.cn(cm.textSize('xs'), cm.fontWeight('bold'), cm.authShellHeadingEyebrow)}>
      {eyebrow}
    </span>
  {/if}
  {#if heading !== undefined}
    <h1
      class={cm.cn(
        cm.textSize('2xl'),
        cm.fontWeight('bold'),
        cm.authShellHeadingTitle,
        headingClassName,
      )}
      style={reactStyleText(headingStyle)}
    >
      {heading}
    </h1>
  {/if}
  {#if subheading}
    <p class={cm.cn(cm.textSize('sm'), cm.authShellHeadingSub)}>{subheading}</p>
  {/if}
  {#if typeof children === 'function'}
    {@render children?.()}
  {:else if children !== undefined && children !== null}
    {children}
  {/if}
</header>
