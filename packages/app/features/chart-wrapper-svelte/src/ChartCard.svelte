<!--
  ChartCard: the Svelte counterpart of `@molecule/app-chart-wrapper-react`'s
  `ChartCard` — uniform chrome (title / description / actions / summary / body /
  footer) around a chart rendering. Same props (React names), same ClassMap
  tokens, same DOM. Node props (`title`, `description`, `actions`, `summary`,
  `footer`) are snippets, or plain strings.
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'
  import { Card } from '@molecule/app-ui-svelte'

  import type { ChartCardProps } from './types.js'

  let {
    title,
    description,
    actions,
    summary,
    children,
    footer,
    minChartHeight,
    className,
    dataMolId,
  }: ChartCardProps = $props()

  const cm = $derived(getClassMap())
  let titlePresent = $state<boolean | undefined>(undefined)
  let descriptionPresent = $state<boolean | undefined>(undefined)
  let actionsPresent = $state<boolean | undefined>(undefined)
  let summaryPresent = $state<boolean | undefined>(undefined)
  let footerPresent = $state<boolean | undefined>(undefined)

  const hasTitle = $derived(typeof title === 'function' ? titlePresent !== false : Boolean(title))
  const hasDescription = $derived(
    typeof description === 'function' ? descriptionPresent !== false : Boolean(description),
  )
  const hasActions = $derived(
    typeof actions === 'function' ? actionsPresent !== false : Boolean(actions),
  )
  const hasSummary = $derived(
    typeof summary === 'function' ? summaryPresent !== false : Boolean(summary),
  )
  const hasFooter = $derived(
    typeof footer === 'function' ? footerPresent !== false : Boolean(footer),
  )
  const hasHeader = $derived(hasTitle || hasDescription || hasActions)
  const hasLegacyChrome = $derived(
    hasHeader || hasSummary || hasFooter || minChartHeight !== undefined,
  )
  const resolvedMinHeight = $derived(minChartHeight ?? 240)
</script>

<Card {className} data-mol-id={dataMolId}>
  <div class={cm.stack(4)}>
    {#if title !== undefined || description !== undefined || actions !== undefined}
      <PresentWhileContent
        tag="header"
        class={cm.flex({ justify: 'between', align: 'start', gap: 'sm' })}
        present={hasHeader}
      >
        <div class={cm.stack(1)}>
          {#if title !== undefined}
            <PresentWhileContent
              tag="h3"
              class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}
              present={hasTitle}
            >
              {#if typeof title === 'function'}
                <ContentOrElse bind:present={titlePresent}>{@render title?.()}</ContentOrElse>
              {:else}
                {title}
              {/if}
            </PresentWhileContent>
          {/if}
          {#if description !== undefined}
            <PresentWhileContent tag="p" class={cm.textSize('sm')} present={hasDescription}>
              {#if typeof description === 'function'}
                <ContentOrElse bind:present={descriptionPresent}
                  >{@render description?.()}</ContentOrElse
                >
              {:else}
                {description}
              {/if}
            </PresentWhileContent>
          {/if}
        </div>
        {#if actions !== undefined}
          <PresentWhileContent
            tag="div"
            class={cm.flex({ align: 'center', gap: 'sm' })}
            present={hasActions}
          >
            {#if typeof actions === 'function'}
              <ContentOrElse bind:present={actionsPresent}>{@render actions?.()}</ContentOrElse>
            {:else}
              {actions}
            {/if}
          </PresentWhileContent>
        {/if}
      </PresentWhileContent>
    {/if}
    {#if summary !== undefined}
      <PresentWhileContent
        tag="div"
        class={cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' })}
        present={hasSummary}
      >
        {#if typeof summary === 'function'}
          <ContentOrElse bind:present={summaryPresent}>{@render summary?.()}</ContentOrElse>
        {:else}
          {summary}
        {/if}
      </PresentWhileContent>
    {/if}
    {#if hasLegacyChrome}
      <div style="min-height: {resolvedMinHeight}px">
        {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
      </div>
    {:else if typeof children === 'function'}
      {@render children?.()}
    {:else if children !== undefined && children !== null}
      {children}
    {/if}
    {#if footer !== undefined}
      <PresentWhileContent tag="div" present={hasFooter}>
        {#if typeof footer === 'function'}
          <ContentOrElse bind:present={footerPresent}>{@render footer?.()}</ContentOrElse>
        {:else}
          {footer}
        {/if}
      </PresentWhileContent>
    {/if}
  </div>
</Card>
