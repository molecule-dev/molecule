/**
 * Pagination component.
 *
 * @module
 */

import React, { forwardRef, useMemo } from 'react'

import { useTranslation } from '@molecule/app-react'
import type { ElementHandle, PaginationProps } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { KitComponent, KitHosts } from '../hosts.js'

/**
 * Generate pagination range with ellipsis.
 * @param currentPage - The currently active page number.
 * @param totalPages - The total number of pages.
 * @param siblings - The number of sibling pages to show around the current page.
 * @param boundaries - The number of boundary pages to always show at start and end.
 * @returns An array of page numbers and ellipsis markers.
 */
function generatePaginationRange(
  currentPage: number,
  totalPages: number,
  siblings: number,
  boundaries: number,
): (number | 'ellipsis')[] {
  if (totalPages <= 0) return []
  const clampedPage = Math.max(1, Math.min(currentPage, totalPages))
  const range: (number | 'ellipsis')[] = []

  // Always show first boundary pages
  for (let i = 1; i <= Math.min(boundaries, totalPages); i++) {
    range.push(i)
  }

  // Calculate sibling range
  const siblingStart = Math.max(boundaries + 1, clampedPage - siblings)
  const siblingEnd = Math.min(totalPages - boundaries, clampedPage + siblings)

  // Add ellipsis after boundary if needed
  if (siblingStart > boundaries + 1) {
    range.push('ellipsis')
  }

  // Add sibling pages
  for (let i = siblingStart; i <= siblingEnd; i++) {
    if (!range.includes(i)) {
      range.push(i)
    }
  }

  // Add ellipsis before end boundary if needed
  if (siblingEnd < totalPages - boundaries) {
    range.push('ellipsis')
  }

  // Always show last boundary pages
  for (let i = Math.max(totalPages - boundaries + 1, boundaries + 1); i <= totalPages; i++) {
    if (!range.includes(i)) {
      range.push(i)
    }
  }

  return range
}

/**
 * Creates the shared `Pagination` component bound to the renderer hosts.
 *
 * Default accessible labels (via `useTranslation()`, overridable with the `labels` prop):
 * - Navigation landmark (`<nav role="navigation">`): `"Pagination"` (`ui.pagination.nav`)
 * - Previous page button (`showPrevNext`, default `true`): `"Go to previous page"` (`ui.pagination.previous`)
 * - Next page button (`showPrevNext`, default `true`): `"Go to next page"` (`ui.pagination.next`)
 * - First page button (`showFirstLast`, default `false`): `"Go to first page"` (`ui.pagination.first`)
 * - Last page button (`showFirstLast`, default `false`): `"Go to last page"` (`ui.pagination.last`)
 * - Page number buttons: `"Go to page {{page}}"` (`ui.pagination.goToPage`, with `aria-current="page"` on the active page)
 *
 * Composes directly with `useListRoute` (`<Pagination page={list.page} totalPages={Math.ceil(total / list.pageSize)} onChange={list.setPage} />`)
 * for URL-retained navigation across the full collection. Render `<Pagination>` outside
 * `items.length > 0` (e.g. gated on `totalPages > 1 || list.page > 1`) so an out-of-range empty
 * page 2+ keeps Previous and First enabled to return to page 1. Do not wrap `<Pagination>`
 * inside another `<nav>`.
 *
 * @param hosts - Renderer `Box`, `Pressable`, and `renderIcon` hosts.
 * @returns The `Pagination` component.
 */
export function createPagination(
  hosts: Pick<KitHosts, 'Box' | 'Pressable' | 'renderIcon'>,
): KitComponent<PaginationProps> {
  const { Box, Pressable, renderIcon } = hosts
  /**
   * Ellipsis indicator.
   * @returns The ellipsis JSX element.
   */
  const Ellipsis = (): React.JSX.Element => {
    const cm = getClassMap()
    return (
      <Box as="span" className={cm.paginationEllipsis} aria-hidden>
        {renderIcon('ellipsis-horizontal', cm.iconSm)}
      </Box>
    )
  }

  const Pagination = forwardRef<ElementHandle, PaginationProps>(
    (
      {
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
        automationId,
        disabled,
      },
      ref,
    ) => {
      const { t } = useTranslation()
      const cm = getClassMap()

      const effectiveTotal = Math.max(1, totalPages)

      const range = useMemo(
        () => generatePaginationRange(page, totalPages, siblings, boundaries),
        [page, totalPages, siblings, boundaries],
      )

      const handlePageChange = (newPage: number): void => {
        if (disabled || newPage < 1) return
        const targetPage = Math.min(newPage, effectiveTotal)
        if (targetPage !== page && (newPage <= effectiveTotal || newPage < page)) {
          onChange(targetPage)
        }
      }

      const buttonClasses = (isActive: boolean): string =>
        cm.cn(cm.pagination({ active: isActive, size }), cm.paginationInteractive)

      return (
        <Box
          as="nav"
          ref={ref}
          role="navigation"
          aria-label={
            labels?.nav ?? t('ui.pagination.nav', undefined, { defaultValue: 'Pagination' })
          }
          className={cm.cn(cm.paginationRoot, className)}
          webStyle={style}
          data-testid={testId}
          data-mol-id={automationId}
        >
          <Box as="ul" className={cm.paginationContent}>
            {/* First page button */}
            {showFirstLast && (
              <Box as="li">
                <Pressable
                  as="button"
                  type="button"
                  className={buttonClasses(false)}
                  onClick={() => handlePageChange(1)}
                  disabled={page <= 1 || disabled}
                  aria-label={
                    labels?.first ??
                    t('ui.pagination.first', undefined, { defaultValue: 'Go to first page' })
                  }
                >
                  {renderIcon('chevrons-left', cm.iconSm)}
                </Pressable>
              </Box>
            )}

            {/* Previous page button */}
            {showPrevNext && (
              <Box as="li">
                <Pressable
                  as="button"
                  type="button"
                  className={buttonClasses(false)}
                  onClick={() => handlePageChange(page - 1)}
                  disabled={page <= 1 || disabled}
                  aria-label={
                    labels?.previous ??
                    t('ui.pagination.previous', undefined, { defaultValue: 'Go to previous page' })
                  }
                >
                  {renderIcon('chevron-left', cm.iconSm)}
                </Pressable>
              </Box>
            )}

            {/* Page numbers */}
            {range.map((item, index) =>
              item === 'ellipsis' ? (
                <Box as="li" key={`ellipsis-${index}`}>
                  <Ellipsis />
                </Box>
              ) : (
                <Box as="li" key={item}>
                  <Pressable
                    as="button"
                    type="button"
                    className={buttonClasses(item === page)}
                    onClick={() => handlePageChange(item)}
                    disabled={disabled}
                    aria-label={
                      labels?.goToPage?.(item) ??
                      t(
                        'ui.pagination.goToPage',
                        { page: item },
                        { defaultValue: 'Go to page {{page}}' },
                      )
                    }
                    aria-current={item === page ? 'page' : undefined}
                  >
                    {item}
                  </Pressable>
                </Box>
              ),
            )}

            {/* Next page button */}
            {showPrevNext && (
              <Box as="li">
                <Pressable
                  as="button"
                  type="button"
                  className={buttonClasses(false)}
                  onClick={() => handlePageChange(page + 1)}
                  disabled={page >= effectiveTotal || disabled}
                  aria-label={
                    labels?.next ??
                    t('ui.pagination.next', undefined, { defaultValue: 'Go to next page' })
                  }
                >
                  {renderIcon('chevron-right', cm.iconSm)}
                </Pressable>
              </Box>
            )}

            {/* Last page button */}
            {showFirstLast && (
              <Box as="li">
                <Pressable
                  as="button"
                  type="button"
                  className={buttonClasses(false)}
                  onClick={() => {
                    if (page < effectiveTotal) handlePageChange(effectiveTotal)
                  }}
                  disabled={page >= effectiveTotal || disabled}
                  aria-label={
                    labels?.last ??
                    t('ui.pagination.last', undefined, { defaultValue: 'Go to last page' })
                  }
                >
                  {renderIcon('chevrons-right', cm.iconSm)}
                </Pressable>
              </Box>
            )}
          </Box>
        </Box>
      )
    },
  )

  Pagination.displayName = 'Pagination'
  return Pagination
}
