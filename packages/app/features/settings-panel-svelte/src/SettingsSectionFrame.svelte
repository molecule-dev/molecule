<script lang="ts">
  import type { Snippet } from 'svelte'
  import { untrack } from 'svelte'

  import { getClassMap } from '@molecule/app-ui'
  import { Flex, Icon } from '@molecule/app-ui-svelte'

  import { nextSectionId } from './section-id.js'
  import type { SettingsSectionProps } from './types.js'

  const {
    title,
    headingId,
    headerAddon,
    description,
    children,
    className,
    dataMolId,
    variant = 'card',
    collapsible = false,
    defaultOpen = true,
    open: controlledOpen,
    onOpenChange,
    summary,
  }: SettingsSectionProps & { headerAddon?: Snippet | string } = $props()

  const cm = $derived(getClassMap())
  const generatedHeadingId = nextSectionId()
  const contentId = nextSectionId()
  const resolvedHeadingId = $derived(headingId ?? (title ? generatedHeadingId : undefined))
  let internalOpen = $state(untrack(() => defaultOpen))
  const isOpen = $derived(collapsible ? (controlledOpen ?? internalOpen) : true)

  const handleToggle = (): void => {
    const next = !isOpen
    if (controlledOpen === undefined) internalOpen = next
    onOpenChange?.(next)
  }

  const cardClass = $derived(
    variant === 'card'
      ? cm.cn(cm.borderWidth(1), cm.borderColor('border'), cm.cornerRadius('xl'), cm.sp('p', 4))
      : undefined,
  )

  const canCollapse = $derived(collapsible && Boolean(title))
</script>

<section
  class={cm.cn(cardClass, className) || undefined}
  aria-labelledby={title && resolvedHeadingId ? resolvedHeadingId : undefined}
  data-mol-id={dataMolId}
>
  {#if title}
    {#if canCollapse}
      <Flex align="center" justify="between" gap="sm">
        <button
          type="button"
          onclick={handleToggle}
          aria-expanded={isOpen}
          aria-controls={contentId}
          data-mol-id={dataMolId ? `${dataMolId}-toggle` : undefined}
          class={cm.cn(
            cm.flex({ align: 'center', gap: 'sm' }),
            cm.flex1,
            cm.minW(0),
            cm.sp('px', 2),
            cm.sp('py', 1),
            cm.sp('mx', -2),
            cm.sp('my', -1),
            cm.cornerRadius('lg'),
            cm.bgColor('transparent'),
            cm.borderWidth(0),
            cm.textAlign('left'),
            cm.cursorPointer,
            cm.transition('colors'),
            cm.when({ on: 'hover' }).bgColor('surface-secondary'),
            cm.when({ on: 'focus-visible' }).bgColor('surface-secondary'),
          )}
        >
          <h3 id={resolvedHeadingId} class={cm.cn(cm.sectionHeading, cm.minW(0))}>{title}</h3>
          <Icon
            name={isOpen ? 'chevron-down' : 'chevron-right'}
            size={16}
            aria-hidden
            className={cm.cn(cm.sp('ml', 'auto'), cm.shrink0, cm.textMuted)}
          />
        </button>
        {#if typeof headerAddon === 'function'}{@render headerAddon?.()}{:else if headerAddon !== undefined && headerAddon !== null}{headerAddon}{/if}
      </Flex>
    {:else if headerAddon}
      <Flex align="center" justify="between" gap="sm" className={cm.sp('mb', 3)}>
        <h3 id={resolvedHeadingId} class={cm.cn(cm.sectionHeading)}>{title}</h3>
        {#if typeof headerAddon === 'function'}{@render headerAddon?.()}{:else}{headerAddon}{/if}
      </Flex>
    {:else}
      <h3 id={resolvedHeadingId} class={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>{title}</h3>
    {/if}
  {/if}

  {#if canCollapse && !isOpen && summary}
    <div class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mt', 1.5))}>{summary}</div>
  {/if}

  {#if canCollapse}
    <div
      id={contentId}
      role="region"
      aria-labelledby={resolvedHeadingId}
      aria-hidden={!isOpen || undefined}
      class={cm.sp('mt', 3)}
      style={isOpen ? undefined : 'display: none;'}
    >
      {#if description}
        <p class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))}>{description}</p>
      {/if}
      {#if typeof children === 'function'}
        {@render children?.()}
      {:else if children !== undefined && children !== null}
        {children}
      {/if}
    </div>
  {:else}
    {#if description}
      <p class={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))}>{description}</p>
    {/if}
    {#if typeof children === 'function'}
      {@render children?.()}
    {:else if children !== undefined && children !== null}
      {children}
    {/if}
  {/if}
</section>
