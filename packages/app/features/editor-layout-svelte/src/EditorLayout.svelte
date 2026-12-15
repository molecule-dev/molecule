<!--
  EditorLayout: the Svelte counterpart of `@molecule/app-editor-layout-react`'s
  `EditorLayout` — sticky top bar → main canvas → optional side panel. Same
  props, same DOM for the same input; the top bar, canvas and side panel are
  snippet slots, and composable `children` can be passed directly.
-->
<script lang="ts">
  import { PresentWhileContent } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import type { EditorLayoutProps } from './types.js'

  let {
    topBar,
    canvas,
    sidePanel,
    sidePanelPosition = 'right',
    sidePanelOpen = true,
    children,
    className,
    dataMolId,
  }: EditorLayoutProps = $props()

  const cm = $derived(getClassMap())
  const hasLegacy = $derived(Boolean(topBar || canvas || sidePanel))
  const hasChildrenProp = $derived(children !== undefined && children !== null && children !== '')

  let topBarEl: HTMLElement | undefined = $state()
  let bodyEl: HTMLElement | undefined = $state()
  let childrenRenders = $state(true)
  let syncChildren: (() => void) | undefined

  const trackChildren = (root: HTMLElement): { destroy: () => void } => {
    const sync = (): void => {
      if (hasLegacy) {
        childrenRenders = true
        return
      }
      childrenRenders = Array.from(root.childNodes).some((node) => {
        if (node === topBarEl || node === bodyEl) return false
        return (
          node.nodeType === 1 || (node.nodeType === 3 && (node.textContent ?? '').trim() !== '')
        )
      })
    }
    syncChildren = sync
    sync()
    const observer = new MutationObserver(sync)
    observer.observe(root, { childList: true, characterData: true, subtree: false })
    return {
      destroy: () => {
        observer.disconnect()
        syncChildren = undefined
      },
    }
  }
  $effect(() => {
    void children
    void hasLegacy
    syncChildren?.()
  })

  const showLegacy = $derived(hasLegacy || !hasChildrenProp || !childrenRenders)
</script>

<div
  use:trackChildren
  class={cm.cn(cm.flex({ direction: 'col' }), cm.h('screen'), className)}
  data-mol-id={dataMolId}
>
  {#if showLegacy}
    <div bind:this={topBarEl} style="position: sticky; top: 0px; z-index: 10">
      {#if topBar}{@render topBar?.()}{/if}
    </div>
    <div bind:this={bodyEl} class={cm.cn(cm.flex({ align: 'stretch' }), cm.flex1)}>
      {#if sidePanel && sidePanelOpen && sidePanelPosition === 'left'}
        <PresentWhileContent tag="aside" class={cm.shrink0}
          >{@render sidePanel?.()}</PresentWhileContent
        >
      {/if}
      <main class={cm.flex1}>
        {#if canvas}{@render canvas?.()}{/if}
      </main>
      {#if sidePanel && sidePanelOpen && sidePanelPosition === 'right'}
        <PresentWhileContent tag="aside" class={cm.shrink0}
          >{@render sidePanel?.()}</PresentWhileContent
        >
      {/if}
    </div>
  {/if}
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
