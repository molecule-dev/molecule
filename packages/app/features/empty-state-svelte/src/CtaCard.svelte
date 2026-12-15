<!--
  CtaCard: the Svelte counterpart of `@molecule/app-empty-state-react`'s
  `CtaCard` — horizontal or vertical promotional card for "next-step" actions
  inside a page body. Same props, same DOM for the same input; node props are
  snippets, or plain strings.
-->
<script lang="ts">
  import type { Attachment } from 'svelte/attachments'

  import { PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { CtaCardProps } from './types.js'

  let {
    eyebrow,
    title,
    description,
    action,
    media,
    children,
    layout = 'vertical',
    dataMolId,
    className,
  }: CtaCardProps = $props()

  const cm = $derived(getClassMap())
  /** The layout direction (React's `layout === 'horizontal' ? 'row' : 'col'`). */
  const horizontal = $derived(layout === 'horizontal')
  const hasLegacy = $derived(Boolean(media || eyebrow || title || description || action))
  const hasChildrenProp = $derived(children !== undefined && children !== null && children !== '')

  let bodyEl: HTMLElement | undefined = $state()
  let childrenRenders = $state(true)
  let syncChildren: (() => void) | undefined

  const trackChildren: Attachment<HTMLElement> = (section) => {
    const sync = (): void => {
      if (hasLegacy) {
        childrenRenders = true
        return
      }
      childrenRenders = Array.from(section.childNodes).some((node) => {
        if (node === bodyEl) return false
        return (
          node.nodeType === 1 || (node.nodeType === 3 && (node.textContent ?? '').trim() !== '')
        )
      })
    }
    syncChildren = sync
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(section, { childList: true, characterData: true, subtree: false })
    return () => {
      observer.disconnect()
      syncChildren = undefined
    }
  }
  $effect(() => {
    void children
    void hasLegacy
    syncChildren?.()
  })

  const showLegacy = $derived(hasLegacy || !hasChildrenProp || !childrenRenders)
</script>

<section
  {@attach trackChildren}
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({
      direction: horizontal ? 'row' : 'col',
      align: horizontal ? 'center' : 'stretch',
      gap: 'md',
    }),
    cm.sp('p', 6),
    className,
  )}
>
  {#if showLegacy}
    {#if media}
      <PresentWhileContent tag="div" class={cm.shrink0}>
        {#if typeof media === 'function'}{@render media?.()}{:else}{media}{/if}
      </PresentWhileContent>
    {/if}
    <div bind:this={bodyEl} class={cm.cn(cm.flex1, cm.stack(2))}>
      {#if eyebrow}
        <PresentWhileContent tag="div" class={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
          {#if typeof eyebrow === 'function'}{@render eyebrow?.()}{:else}{eyebrow}{/if}
        </PresentWhileContent>
      {/if}
      <h3 class={cm.cn(cm.textSize('xl'), cm.fontWeight('bold'))}>
        {#if typeof title === 'function'}{@render title?.()}{:else}{title}{/if}
      </h3>
      {#if description}
        <PresentWhileContent tag="p">
          {#if typeof description === 'function'}{@render description?.()}{:else}{description}{/if}
        </PresentWhileContent>
      {/if}
      {#if action}
        <PresentWhileContent tag="div" class={cm.sp('mt', 2)}>
          {#if typeof action === 'function'}{@render action?.()}{:else}{action}{/if}
        </PresentWhileContent>
      {/if}
    </div>
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</section>
