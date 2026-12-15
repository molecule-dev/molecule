<!--
  HeroSection: the Svelte counterpart of `@molecule/app-page-chrome-react`'s
  `HeroSection` — dashboard / landing hero with a text column on the left and
  optional media on the right. Same props (React names) and same DOM for the
  same input; node props are snippets (or plain text).
-->
<script lang="ts">
  import type { Snippet } from 'svelte'

  import { ContentOrElse, PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { HeroSectionProps } from './types.js'

  let {
    eyebrow,
    title,
    description,
    primaryAction,
    secondaryAction,
    media,
    children,
    align = 'start',
    className,
    dataMolId,
  }: HeroSectionProps = $props()

  const cm = $derived(getClassMap())

  let mediaRenders = $state<boolean>()
  let childrenRenders = $state<boolean>()
  const hasLegacy = $derived(
    Boolean(eyebrow || title || description || primaryAction || secondaryAction || media),
  )
  const hasChildrenProp = $derived(children !== undefined && children !== null && children !== '')
  const showLegacy = $derived(hasLegacy || !hasChildrenProp || childrenRenders === false)
</script>

{#snippet node(value: string | Snippet)}
  {#if typeof value === 'string'}{value}{:else}{@render value?.()}{/if}
{/snippet}

<section
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({
      align: 'center',
      justify: showLegacy && media && mediaRenders ? 'between' : 'start',
      gap: 'lg',
      wrap: 'wrap',
    }),
    cm.sp('py', 10),
    className,
  )}
>
  {#if showLegacy}
    <div class={cm.cn(cm.stack(4), cm.flex1, align === 'center' ? cm.textCenter : undefined)}>
      {#if eyebrow}
        <PresentWhileContent class={cm.cn(cm.textSize('sm'), cm.fontWeight('semibold'))}
          >{@render node(eyebrow)}</PresentWhileContent
        >
      {/if}
      <h1 class={cm.cn(cm.textSize('4xl'), cm.fontWeight('bold'))}>
        {#if title}{@render node(title)}{/if}
      </h1>
      {#if description}
        <PresentWhileContent tag="p" class={cm.cn(cm.textSize('lg'), cm.maxW('2xl'))}
          >{@render node(description)}</PresentWhileContent
        >
      {/if}
      {#if primaryAction || secondaryAction}
        <PresentWhileContent class={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}
          >{#if primaryAction}{@render node(primaryAction)}{/if}{#if secondaryAction}{@render node(
              secondaryAction,
            )}{/if}</PresentWhileContent
        >
      {/if}
    </div>
    {#if media}
      <PresentWhileContent present={mediaRenders} class={cm.shrink0}>
        <ContentOrElse bind:present={mediaRenders}>{@render node(media)}</ContentOrElse>
      </PresentWhileContent>
    {/if}
  {/if}
  {#if hasChildrenProp}
    <ContentOrElse bind:present={childrenRenders}>
      {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
    </ContentOrElse>
  {/if}
</section>
