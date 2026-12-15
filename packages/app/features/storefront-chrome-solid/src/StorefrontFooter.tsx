/**
 * Solid storefront footer: brand block + N columns of links + copyright row.
 *
 * Solid counterpart of `@molecule/app-storefront-chrome-react`'s
 * `StorefrontFooter` — the same props (React names), the same DOM for the same
 * input.
 *
 * @module
 */

import { type Component, For, type JSX, Show } from 'solid-js'

import { Link, rendersNode, resolveNode } from '@molecule/app-solid'
import { getClassMap } from '@molecule/app-ui'

import {
  StorefrontFooterBottom,
  StorefrontFooterBrand,
  StorefrontFooterColumn,
  StorefrontFooterColumnHeading,
  StorefrontFooterColumns,
  StorefrontFooterCopyright,
  StorefrontFooterTagline,
  StorefrontFooterTitle,
} from './StorefrontFooterParts.jsx'
import type { FooterColumn, StorefrontFooterProps } from './types.js'

/**
 * Storefront footer with brand block + columns + copyright.
 *
 * @param props - Component props (see {@link StorefrontFooterProps}).
 * @returns The rendered storefront footer.
 */
export const StorefrontFooter: Component<StorefrontFooterProps> = (props) => {
  const cm = getClassMap()
  const columns = (): FooterColumn[] => props.columns ?? []
  const children = resolveNode(() => props.children)
  const brand = resolveNode(() => props.brand)
  const tagline = resolveNode(() => props.tagline)
  const copyright = resolveNode(() => props.copyright)

  const showLegacy = (): boolean =>
    !rendersNode(children()) ||
    props.columns !== undefined ||
    [brand, tagline, copyright].some((node) => rendersNode(node()))

  return (
    <footer
      class={cm.cn(
        cm.w('full'),
        cm.sp('pt', 16),
        cm.sp('pb', 8),
        cm.storefrontChromeFooter,
        props.className,
      )}
    >
      <Show when={showLegacy()}>
        <StorefrontFooterColumns>
          <StorefrontFooterBrand>
            <StorefrontFooterTitle>{brand()}</StorefrontFooterTitle>
            <Show when={rendersNode(tagline())}>
              <StorefrontFooterTagline>{tagline()}</StorefrontFooterTagline>
            </Show>
          </StorefrontFooterBrand>
          <For each={columns()}>
            {(col): JSX.Element => (
              <StorefrontFooterColumn>
                <StorefrontFooterColumnHeading>{col.heading}</StorefrontFooterColumnHeading>
                <ul class={cm.stack(2)}>
                  <For each={col.links}>
                    {(link): JSX.Element => (
                      <li>
                        <Link
                          class={cm.cn(cm.textSize('sm'), cm.storefrontChromeFooterLink)}
                          to={link.to}
                        >
                          {link.label}
                        </Link>
                      </li>
                    )}
                  </For>
                </ul>
              </StorefrontFooterColumn>
            )}
          </For>
        </StorefrontFooterColumns>
        <StorefrontFooterBottom>
          <StorefrontFooterCopyright>{copyright()}</StorefrontFooterCopyright>
        </StorefrontFooterBottom>
      </Show>
      {children()}
    </footer>
  )
}

export default StorefrontFooter
