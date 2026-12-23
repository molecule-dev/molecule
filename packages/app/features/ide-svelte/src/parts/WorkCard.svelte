<!--
  The work tray: one full-width row of chips — plan, background tasks, tests,
  uncommitted files — that sits UNDER the composer's rounded top edge like a
  layer behind it. The row holds the sections: each is a `DockStrip` that
  draws its chip where it stands, so the chips keep the order the sections are
  given in, and, when its chip is open, its detail below the row; one section
  is open at a time. The tray has a top, left and right border and no bottom edge: the
  composer is drawn over its lower 8px.

  Svelte counterpart of `@molecule/app-ide-react`'s `WorkCard` (see that file
  for the design notes): the same DOM for the same input, the same tray state.
  The strips are the `children` snippet; the tray provides `WorkTrayContext`
  (one `$state` object, as the Svelte `DockStrip` reads it) and renders the
  header element (which holds the snippet) and the detail element inside one
  bordered frame. The component is a part (React renders it inside ChatPanel without
  exporting it), so it lives in `src/parts/`.

  Styling uses `getClassMap()` (`cm.*`); the only inline styles are layout the
  ClassMap can't express.
-->
<script module lang="ts">
  import type { Snippet } from 'svelte'

  /**
   * Collects visible chip elements, flattening `display: contents` portal wrappers.
   *
   * @param container - The chips container element.
   * @returns The visible chip elements in DOM order.
   */
  function collectVisibleChips(container: HTMLElement): HTMLElement[] {
    const out: HTMLElement[] = []
    for (const child of Array.from(container.children)) {
      if (!(child instanceof HTMLElement)) continue
      if (child.style.display === 'contents') {
        out.push(...collectVisibleChips(child))
        continue
      }
      if (child.getBoundingClientRect().width > 0) {
        out.push(child)
      }
    }
    return out
  }

  /** Props for `WorkCard` — the React prop names, React's own contract. */
  export interface WorkCardProps {
    /** Status chips (plan, background tasks, tests, package updates, etc.). */
    children?: Snippet
    /**
     * Optional primary action strip (the Commit split-button). Sits right-aligned
     * on the same row while everything fits cleanly, and drops into a dedicated
     * hairline-separated footer strip when the tray would otherwise wrap into a
     * jagged staircase.
     */
    action?: Snippet
    /** Quiet left-hand summary shown opposite `action` when the tray stacks into two rows. */
    actionSummary?: Snippet
  }
</script>

<script lang="ts">
  import { setContext, untrack } from 'svelte'

  import { useThemeMode } from '@molecule/app-svelte'

  import { WorkTrayContext, type WorkTrayValue } from './DockStrip.svelte'

  let { children, action, actionSummary }: WorkCardProps = $props()

  const mode = useThemeMode()
  const isLight = $derived($mode === 'light')
  const border = $derived(isLight ? '#d0d7de' : '#3d444d')
  const divider = $derived(isLight ? 'rgba(208,215,222,0.75)' : 'rgba(61,68,77,0.75)')

  let stacked = $state(false)
  let cardEl = $state<HTMLDivElement | null>(null)
  let chipsEl = $state<HTMLDivElement | null>(null)
  let actionEl = $state<HTMLDivElement | null>(null)

  // The tray's shared state: which section is open, and where the open strip
  // draws its detail. One `$state` object, so a change re-renders
  // every strip in it.
  const tray: WorkTrayValue = $state({
    detailEl: null,
    openId: null,
    toggle(id: string): void {
      tray.openId = tray.openId === id ? null : id
    },
  })
  setContext(WorkTrayContext, tray)

  $effect(() => {
    const hasAction = Boolean(action)
    void children
    if (!hasAction) {
      stacked = false
      return
    }
    const card = cardEl
    const chips = chipsEl
    const actionBox = actionEl
    if (!card || !chips || !actionBox) return

    const evaluate = (): void => {
      const available = card.clientWidth - 12 // 6px horizontal padding each side
      if (available <= 0) {
        if (untrack(() => stacked)) stacked = false
        return
      }
      const chipChildren = collectVisibleChips(chips)
      if (chipChildren.length === 0) {
        if (untrack(() => stacked)) stacked = false
        return
      }
      const chipsWidth =
        chipChildren.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0) +
        Math.max(0, chipChildren.length - 1) * 6
      const actionWidth = actionBox.getBoundingClientRect().width
      const needsStack = chipsWidth + 8 + actionWidth > available
      if (untrack(() => stacked) !== needsStack) {
        stacked = needsStack
      }
    }

    evaluate()
    const cleanups: Array<() => void> = []
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(evaluate)
      ro.observe(card)
      ro.observe(chips)
      ro.observe(actionBox)
      cleanups.push(() => ro.disconnect())
    }
    if (typeof MutationObserver !== 'undefined') {
      const mo = new MutationObserver(evaluate)
      mo.observe(chips, { childList: true, subtree: true, characterData: true })
      mo.observe(actionBox, { childList: true, subtree: true, characterData: true })
      cleanups.push(() => mo.disconnect())
    }
    return () => {
      for (const cleanup of cleanups) cleanup()
    }
  })
</script>

<div
  bind:this={cardEl}
  data-mol-id="work-card"
  data-stacked={stacked ? 'true' : undefined}
  style={`flex-shrink: 0; position: relative; box-sizing: border-box; margin-bottom: -3px; padding-bottom: 3px; border-radius: 3px 3px 0 0; border: 1px solid ${border}; border-bottom: none; background: ${isLight ? '#f6f8fa' : 'rgba(255,255,255,0.04)'}`}
>
  {#if action}
    {#if stacked}
      <div
        bind:this={chipsEl}
        data-mol-id="work-card-chips"
        style="display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; padding: 5px 6px"
      >
        {#if children}{@render children?.()}{/if}
      </div>
      <div
        data-mol-id="work-card-action-row"
        style={`display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 6px; border-top: 1px solid ${divider}`}
      >
        <div style="min-width: 0px; flex: 1">
          {#if actionSummary}{@render actionSummary?.()}{/if}
        </div>
        <div bind:this={actionEl} style="flex-shrink: 0; display: inline-flex">
          {@render action?.()}
        </div>
      </div>
    {:else}
      <div style="display: flex; flex-wrap: nowrap; align-items: center; gap: 6px; padding: 6px">
        <div
          bind:this={chipsEl}
          data-mol-id="work-card-chips"
          style="display: flex; flex-wrap: wrap; align-items: center; gap: 6px; min-width: 0px"
        >
          {#if children}{@render children?.()}{/if}
        </div>
        <div bind:this={actionEl} style="margin-left: auto; flex-shrink: 0; display: inline-flex">
          {@render action?.()}
        </div>
      </div>
    {/if}
  {:else}
    <div style="display: flex; flex-wrap: wrap; align-items: center; gap: 4px 6px; padding: 6px">
      {#if children}{@render children?.()}{/if}
    </div>
  {/if}
  <div bind:this={tray.detailEl} style="max-height: 220px; overflow-y: auto"></div>
</div>
