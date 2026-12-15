/**
 * Storefront footer: brand block + N columns of links + copyright row.
 *
 * @module
 */

import type { ReactElement, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Link } from '@molecule/app-ui-react/elements'

import {
  StorefrontFooterBottom,
  StorefrontFooterBrand,
  StorefrontFooterColumn,
  StorefrontFooterColumnHeading,
  StorefrontFooterColumns,
  StorefrontFooterCopyright,
  StorefrontFooterTagline,
  StorefrontFooterTitle,
} from './StorefrontFooterParts.js'
import type { FooterColumn } from './types.js'

/** Props for the {@link StorefrontFooter} component. */
export interface StorefrontFooterProps {
  /** Brand mark. Optional when composing freely with `children`. */
  brand?: ReactNode
  tagline?: ReactNode
  columns?: FooterColumn[]
  /** Copyright line. Optional when composing freely with `children`. */
  copyright?: ReactNode
  /** Custom or additional footer content rendered inside the footer element. */
  children?: ReactNode
  className?: string
}

/** Storefront footer with brand block + columns + copyright. */
export function StorefrontFooter({
  brand,
  tagline,
  columns,
  copyright,
  children,
  className,
}: StorefrontFooterProps): ReactElement {
  const cm = getClassMap()
  const hasLegacy =
    slot(brand) != null || slot(tagline) != null || columns !== undefined || slot(copyright) != null
  const showLegacy = slot(children) == null || hasLegacy
  return (
    <Box
      as="footer"
      className={cm.cn(
        cm.w('full'),
        cm.sp('pt', 16),
        cm.sp('pb', 8),
        cm.storefrontChromeFooter,
        className,
      )}
    >
      {showLegacy && (
        <>
          <StorefrontFooterColumns>
            <StorefrontFooterBrand>
              <StorefrontFooterTitle>{brand}</StorefrontFooterTitle>
              {tagline ? <StorefrontFooterTagline>{tagline}</StorefrontFooterTagline> : null}
            </StorefrontFooterBrand>
            {(columns ?? []).map((col, i) => (
              <StorefrontFooterColumn key={i}>
                <StorefrontFooterColumnHeading>{col.heading}</StorefrontFooterColumnHeading>
                <Box as="ul" className={cm.stack(2)}>
                  {col.links.map((link) => (
                    <Box as="li" key={link.to}>
                      <Link
                        className={cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterLink)}
                        to={link.to}
                      >
                        {link.label}
                      </Link>
                    </Box>
                  ))}
                </Box>
              </StorefrontFooterColumn>
            ))}
          </StorefrontFooterColumns>
          <StorefrontFooterBottom>
            <StorefrontFooterCopyright>{copyright}</StorefrontFooterCopyright>
          </StorefrontFooterBottom>
        </>
      )}
      {children}
    </Box>
  )
}

export default StorefrontFooter
