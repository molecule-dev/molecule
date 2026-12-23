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

  /** Props for `WorkCard` — the React prop names, React's own contract. */
  export interface WorkCardProps {
    /** Status chips and work-tray controls (plan, background tasks, tests, updates, commit). */
    children?: Snippet
  }
</script>

<script lang="ts">
  import { setContext } from 'svelte'

  import { useThemeMode } from '@molecule/app-svelte'

  import { WorkTrayContext, type WorkTrayValue } from './DockStrip.svelte'

  let { children }: WorkCardProps = $props()

  const mode = useThemeMode()
  const isLight = $derived($mode === 'light')
  const border = $derived(isLight ? '#d0d7de' : '#3d444d')

  let chipsEl = $state<HTMLElement | null>(null)

  $effect(() => {
    const el = chipsEl
    if (!el) return
    const syncFade = (): void => {
      const canLeft = el.scrollLeft > 1
      const canRight = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
      const mask =
        canLeft && canRight
          ? 'linear-gradient(to right, transparent, #000 14px, #000 calc(100% - 14px), transparent)'
          : canLeft
            ? 'linear-gradient(to right, transparent, #000 14px, #000)'
            : canRight
              ? 'linear-gradient(to right, #000, #000 calc(100% - 14px), transparent)'
              : ''
      el.style.maskImage = mask
      el.style.webkitMaskImage = mask
    }
    const onWheel = (e: WheelEvent): void => {
      if (el.scrollWidth <= el.clientWidth) return
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        el.scrollLeft += e.deltaY
        e.preventDefault()
      }
    }
    syncFade()
    el.addEventListener('scroll', syncFade, { passive: true })
    el.addEventListener('wheel', onWheel, { passive: false })
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(syncFade) : null
    ro?.observe(el)
    const mo = typeof MutationObserver !== 'undefined' ? new MutationObserver(syncFade) : null
    mo?.observe(el, { childList: true, subtree: true, characterData: true })
    return () => {
      el.removeEventListener('scroll', syncFade)
      el.removeEventListener('wheel', onWheel)
      ro?.disconnect()
      mo?.disconnect()
    }
  })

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
</script>

<div
  data-mol-id="work-card"
  style={`flex-shrink: 0; position: relative; box-sizing: border-box; margin-bottom: -3px; padding-bottom: 3px; border-radius: 3px 3px 0 0; border: 1px solid ${border}; border-bottom: none; background: ${isLight ? '#f6f8fa' : 'rgba(255,255,255,0.04)'}`}
>
  <div
    bind:this={chipsEl}
    data-mol-id="work-card-chips"
    style="display: flex; flex-wrap: nowrap; align-items: center; gap: 6px; padding: 6px; overflow-x: auto; overflow-y: hidden; scrollbar-width: none"
  >
    {#if children}{@render children?.()}{/if}
  </div>
  <div bind:this={tray.detailEl} style="max-height: 220px; overflow-y: auto"></div>
</div>
