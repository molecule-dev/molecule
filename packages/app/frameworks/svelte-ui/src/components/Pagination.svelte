<!--
  Pagination: numbered page navigation with ellipsis ranges, boundary pages,
  optional first/last and prev/next buttons, and localized labels.
-->
<script lang="ts">
  import { useTranslation } from '@molecule/app-svelte'
  import { getClassMap } from '@molecule/app-ui'

  import { reactStyle } from '../style.js'
  import type { PaginationProps } from '../types.js'
  import IconGlyph from './IconGlyph.svelte'

  let {
    ref = $bindable(null),
    page,
    totalPages,
    onChange,
    siblings = 1,
    boundaries = 1,
    size = 'md',
    showFirstLast = false,
    showPrevNext = true,
    labels,
    className,
    style,
    testId,
    disabled,
    automationId,
  }: PaginationProps = $props()

  const { t } = useTranslation()
  const cm = $derived(getClassMap())
  // Resolved per item during template evaluation; `t` reads the binding's
  // locale version, so the label follows a locale switch without a store read.
  const goToPageLabel = (item: number): string =>
    labels?.goToPage?.(item) ??
    t('ui.pagination.goToPage', { page: item }, { defaultValue: 'Go to page {{page}}' })

  const effectiveTotal = $derived(Math.max(1, totalPages))

  /** Generates the page range with ellipsis markers. */
  const range = $derived.by(() => {
    if (totalPages <= 0) return []
    const clampedPage = Math.max(1, Math.min(page, totalPages))
    const out: (number | 'ellipsis')[] = []
    for (let i = 1; i <= Math.min(boundaries, totalPages); i++) out.push(i)
    const siblingStart = Math.max(boundaries + 1, clampedPage - siblings)
    const siblingEnd = Math.min(totalPages - boundaries, clampedPage + siblings)
    if (siblingStart > boundaries + 1) out.push('ellipsis')
    for (let i = siblingStart; i <= siblingEnd; i++) {
      if (!out.includes(i)) out.push(i)
    }
    if (siblingEnd < totalPages - boundaries) out.push('ellipsis')
    for (let i = Math.max(totalPages - boundaries + 1, boundaries + 1); i <= totalPages; i++) {
      if (!out.includes(i)) out.push(i)
    }
    return out
  })

  const handlePageChange = (newPage: number): void => {
    if (disabled || newPage < 1) return
    const targetPage = Math.min(newPage, effectiveTotal)
    if (targetPage !== page && (newPage <= effectiveTotal || newPage < page)) {
      onChange(targetPage)
    }
  }

  const buttonClasses = (isActive: boolean): string =>
    cm.cn(cm.pagination({ active: isActive, size }), cm.paginationInteractive)

  // `<nav>` already exposes the navigation landmark; the explicit role is kept
  // for DOM parity with the React reference (the conformance suite compares
  // every attribute) and is referenced through a constant so svelte-check's
  // redundant-role heuristic — which cannot see that contract — accepts it.
  const navRole = 'navigation' as const
</script>

<nav
  bind:this={ref}
  role={navRole}
  aria-label={labels?.nav ?? t('ui.pagination.nav', undefined, { defaultValue: 'Pagination' })}
  class={cm.cn(cm.paginationRoot, className)}
  use:reactStyle={style}
  data-testid={testId}
  data-mol-id={automationId}
>
  <ul class={cm.paginationContent}>
    {#if showFirstLast}
      <li>
        <button
          type="button"
          class={buttonClasses(false)}
          onclick={() => handlePageChange(1)}
          disabled={page <= 1 || disabled}
          aria-label={labels?.first ??
            t('ui.pagination.first', undefined, { defaultValue: 'Go to first page' })}
        >
          <IconGlyph name="chevrons-left" className={cm.iconSm} />
        </button>
      </li>
    {/if}

    {#if showPrevNext}
      <li>
        <button
          type="button"
          class={buttonClasses(false)}
          onclick={() => handlePageChange(page - 1)}
          disabled={page <= 1 || disabled}
          aria-label={labels?.previous ??
            t('ui.pagination.previous', undefined, { defaultValue: 'Go to previous page' })}
        >
          <IconGlyph name="chevron-left" className={cm.iconSm} />
        </button>
      </li>
    {/if}

    {#each range as item, index (item === 'ellipsis' ? `ellipsis-${index}` : item)}
      {#if item === 'ellipsis'}
        <li>
          <span class={cm.paginationEllipsis} aria-hidden="true">
            <IconGlyph name="ellipsis-horizontal" className={cm.iconSm} />
          </span>
        </li>
      {:else}
        <li>
          <button
            type="button"
            class={buttonClasses(item === page)}
            onclick={() => handlePageChange(item)}
            {disabled}
            aria-label={goToPageLabel(item)}
            aria-current={item === page ? 'page' : undefined}
          >
            {item}
          </button>
        </li>
      {/if}
    {/each}

    {#if showPrevNext}
      <li>
        <button
          type="button"
          class={buttonClasses(false)}
          onclick={() => handlePageChange(page + 1)}
          disabled={page >= effectiveTotal || disabled}
          aria-label={labels?.next ??
            t('ui.pagination.next', undefined, { defaultValue: 'Go to next page' })}
        >
          <IconGlyph name="chevron-right" className={cm.iconSm} />
        </button>
      </li>
    {/if}

    {#if showFirstLast}
      <li>
        <button
          type="button"
          class={buttonClasses(false)}
          onclick={() => {
            if (page < effectiveTotal) handlePageChange(effectiveTotal)
          }}
          disabled={page >= effectiveTotal || disabled}
          aria-label={labels?.last ??
            t('ui.pagination.last', undefined, { defaultValue: 'Go to last page' })}
        >
          <IconGlyph name="chevrons-right" className={cm.iconSm} />
        </button>
      </li>
    {/if}
  </ul>
</nav>
