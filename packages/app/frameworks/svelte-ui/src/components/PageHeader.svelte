<!--
  PageHeader: a page title area with breadcrumb trail, description and
  actions.
-->
<script lang="ts">
  import { PresentWhileContent, useTranslation } from '@molecule/app-svelte'
  import { Link } from '@molecule/app-svelte/link'
  import { getClassMap } from '@molecule/app-ui'

  import { reactStyle } from '../style.js'
  import type { PageHeaderProps } from '../types.js'

  let {
    children,
    ref = $bindable(null),
    title,
    description,
    actions,
    breadcrumbs,
    className,
    style,
    testId,
    automationId,
  }: PageHeaderProps = $props()

  const { t } = useTranslation()
  const cm = $derived(getClassMap())
  const showTitle = $derived(title != null || children == null)
  const breadcrumbLabel = $derived(
    t('ui.pageHeader.breadcrumbs', undefined, { defaultValue: 'Breadcrumb' }),
  )
</script>

<div
  bind:this={ref}
  class={cm.cn(cm.pageHeader, className)}
  use:reactStyle={style}
  data-testid={testId}
  data-mol-id={automationId}
>
  {#if breadcrumbs && breadcrumbs.length > 0}
    <nav class={cm.pageHeaderBreadcrumbs} aria-label={breadcrumbLabel}>
      {#each breadcrumbs as crumb, index (index)}
        {#if index > 0}
          <span class={cm.pageHeaderBreadcrumbSeparator} aria-hidden="true">/</span>
        {/if}
        {#if crumb.href}
          <Link to={crumb.href} class={cm.pageHeaderBreadcrumbItem}>{crumb.label}</Link>
        {:else}
          <span class={cm.pageHeaderBreadcrumbItem}>{crumb.label}</span>
        {/if}
      {/each}
    </nav>
  {/if}
  {#if showTitle || description || actions}
    <div class={cm.cn(cm.flex({ justify: 'between', align: 'center' }))}>
      {#if showTitle || description}
        <div>
          {#if showTitle}<h1 class={cm.pageHeaderTitle}>{title ?? ''}</h1>{/if}
          {#if description}<p class={cm.pageHeaderDescription}>{description}</p>{/if}
        </div>
      {/if}
      {#if actions}<PresentWhileContent class={cm.pageHeaderActions}
          >{@render actions?.()}</PresentWhileContent
        >{/if}
    </div>
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
</div>
