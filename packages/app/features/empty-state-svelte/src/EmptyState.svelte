<!--
  EmptyState: the Svelte counterpart of `@molecule/app-empty-state-react`'s
  `EmptyState` — centred icon + title + description + action for lists, feeds,
  boards, or tables that have no rows to render yet. Same props, same DOM for
  the same input; node props are snippets, or plain strings.
-->
<script lang="ts">
  import type { Attachment } from 'svelte/attachments'

  import { PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { EmptyStateComponentProps } from './props.js'

  let {
    icon,
    title,
    description,
    action,
    children,
    view,
    size = 'lg',
    headingLevel = 3,
    dataMolId,
    className,
    iconWrapperClassName,
  }: EmptyStateComponentProps = $props()

  const cm = $derived(getClassMap())
  /** The message to render: the selected view, or the general props. */
  const content = $derived(view ?? { title, description, action })
  const hasLegacy = $derived(Boolean(view || icon || title || description || action))
  const hasChildrenProp = $derived(children !== undefined && children !== null && children !== '')

  // React reads the action and children through `slot()`, so both the description's bottom margin
  // and legacy fallback follow what actually rendered (an `{#each}` over no rows leaves nothing).
  let titleEl: HTMLElement | undefined = $state()
  let actionRenders = $state(false)
  let childrenRenders = $state(true)
  let syncAction: (() => void) | undefined
  const trackAction: Attachment<HTMLElement> = (section) => {
    const sync = (): void => {
      const descriptionEl = section.querySelector(':scope > p')
      // The template's own indentation is whitespace text nodes; only real content counts.
      const nodes = Array.from(section.childNodes).filter(
        (node) =>
          node.nodeType === 1 || (node.nodeType === 3 && (node.textContent ?? '').trim() !== ''),
      )
      actionRenders =
        Boolean(content.action) &&
        descriptionEl !== null &&
        nodes[nodes.length - 1] !== descriptionEl
      childrenRenders = hasLegacy || nodes.some((node) => node !== titleEl)
    }
    syncAction = sync
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(section, { childList: true, characterData: true, subtree: true })
    return () => {
      observer.disconnect()
      syncAction = undefined
    }
  }
  $effect(() => {
    void content.action
    void children
    void hasLegacy
    syncAction?.()
  })

  const showLegacy = $derived(hasLegacy || !hasChildrenProp || !childrenRenders)
</script>

<section
  {@attach trackAction}
  data-mol-id={dataMolId}
  class={cm.cn(
    cm.flex({ direction: 'col', align: 'center', justify: 'center' }),
    cm.textCenter,
    size === 'sm' ? cm.sp('p', 4) : size === 'md' ? cm.sp('p', 6) : cm.sp('p', 12),
    className,
  )}
>
  {#if showLegacy}
    {#if icon}
      <PresentWhileContent
        tag="div"
        class={cm.cn(
          size === 'sm' ? cm.w(8) : size === 'md' ? cm.w(12) : cm.w(20),
          size === 'sm' ? cm.h(8) : size === 'md' ? cm.h(12) : cm.h(20),
          cm.roundedFull,
          cm.flex({ align: 'center', justify: 'center' }),
          size === 'sm' ? cm.sp('mb', 2) : size === 'md' ? cm.sp('mb', 4) : cm.sp('mb', 6),
          iconWrapperClassName,
        )}
      >
        {#if typeof icon === 'function'}{@render icon?.()}{:else}{icon}{/if}
      </PresentWhileContent>
    {/if}
    <svelte:element
      this={`h${headingLevel}`}
      bind:this={titleEl}
      class={cm.cn(
        size === 'sm' ? cm.textSize('sm') : size === 'md' ? cm.textSize('lg') : cm.textSize('2xl'),
        size === 'sm' || size === 'md' ? cm.fontWeight('semibold') : cm.fontWeight('bold'),
        size === 'sm' || size === 'md' ? cm.sp('mb', 1) : cm.sp('mb', 2),
      )}
    >
      {#if typeof content.title === 'function'}{@render content.title?.()}{:else}{content.title}{/if}
    </svelte:element>
    {#if content.description}
      <PresentWhileContent
        tag="p"
        class={cm.cn(
          cm.maxW('md'),
          actionRenders
            ? size === 'sm'
              ? cm.sp('mb', 3)
              : size === 'md'
                ? cm.sp('mb', 4)
                : cm.sp('mb', 6)
            : cm.sp('mb', 0),
        )}
      >
        {#if typeof content.description === 'function'}{@render content.description?.()}{:else}{content.description}{/if}
      </PresentWhileContent>
    {/if}
    {#if typeof content.action === 'function'}{@render content.action?.()}{:else}{content.action}{/if}
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</section>
