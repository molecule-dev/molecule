<!--
  DetailPageLayout: the Svelte counterpart of `@molecule/app-detail-page-layout-react`'s
  `DetailPageLayout` — two- or three-row detail-page scaffold: breadcrumb +
  top bar + [main column + optional sidebar on either side]. Same props, same
  DOM for the same input; all regions are snippet slots.
-->
<script lang="ts">
  import { ContentOrElse, PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { DetailPageLayoutProps } from './types.js'

  const SIDEBAR_WIDTH = { sm: 64, md: 80, lg: 96 } as const

  let {
    breadcrumb,
    topBar,
    main,
    sidebar,
    sidebarPosition = 'right',
    sidebarWidth = 'md',
    children,
    className,
    dataMolId,
  }: DetailPageLayoutProps = $props()

  const cm = $derived(getClassMap())
  const sidebarStyle = $derived(`flex-basis: ${SIDEBAR_WIDTH[sidebarWidth] * 4}px; flex-shrink: 0`)
  let mainPresent = $state<boolean | undefined>(undefined)
  let sidebarPresent = $state<boolean | undefined>(undefined)
  const hasLegacyProp = $derived(main !== undefined || sidebar !== undefined)
  const bodyPresent = $derived(
    (main !== undefined && mainPresent === true) ||
      (sidebar !== undefined && sidebarPresent === true),
  )
</script>

<div class={cm.cn(cm.stack(4), className)} data-mol-id={dataMolId}>
  {#if breadcrumb}{@render breadcrumb?.()}{/if}
  {#if topBar}{@render topBar?.()}{/if}
  {#if hasLegacyProp}
    <PresentWhileContent
      tag="div"
      present={bodyPresent}
      class={cm.cn(
        cm.flex({
          align: 'start',
          gap: 'lg',
          direction: sidebarPosition === 'left' ? 'row' : 'row',
        }),
      )}
    >
      {#if sidebar && sidebarPosition === 'left'}
        <PresentWhileContent tag="aside" style={sidebarStyle}
          ><ContentOrElse bind:present={sidebarPresent}>{@render sidebar?.()}</ContentOrElse
          ></PresentWhileContent
        >
      {/if}
      <main class={cm.flex1}>
        <div class={cm.stack(4)}>
          <ContentOrElse bind:present={mainPresent}>{@render main?.()}</ContentOrElse>
        </div>
      </main>
      {#if sidebar && sidebarPosition === 'right'}
        <PresentWhileContent tag="aside" style={sidebarStyle}
          ><ContentOrElse bind:present={sidebarPresent}>{@render sidebar?.()}</ContentOrElse
          ></PresentWhileContent
        >
      {/if}
    </PresentWhileContent>
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
