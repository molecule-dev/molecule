import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Anchor, Box } from '@molecule/app-ui-react/elements'

/** A single navigable link rendered in the footer link row. */
export interface FooterLink {
  label: ReactNode
  to?: string
}

/** Props for {@link AppShellFooter}. */
export interface AppShellFooterProps {
  /** Content to compose directly inside the footer. */
  children?: ReactNode
  /** Optional brand / logo. */
  logo?: ReactNode
  /** Optional copyright text. */
  copyright?: ReactNode
  /** Footer links — rendered in a row. */
  links?: FooterLink[]
  /** Optional right-side slot (locale picker, social icons). */
  right?: ReactNode
  /** Extra classes. */
  className?: string
}

/** Props for {@link AppShellFooterBrand}. */
export interface AppShellFooterBrandProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link AppShellFooterCopyright}. */
export interface AppShellFooterCopyrightProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link AppShellFooterLinks}. */
export interface AppShellFooterLinksProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/** Props for {@link AppShellFooterActions}. */
export interface AppShellFooterActionsProps {
  /** Region content. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Identifier for the region element. */
  dataMolId?: string
}

/**
 * The left-side brand / copyright container of an {@link AppShellFooter}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function AppShellFooterBrand({
  children,
  className,
  dataMolId,
}: AppShellFooterBrandProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The copyright notice inside an {@link AppShellFooterBrand}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function AppShellFooterCopyright({
  children,
  className,
  dataMolId,
}: AppShellFooterCopyrightProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/**
 * The footer links navigation region of an {@link AppShellFooter}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function AppShellFooterLinks({
  children,
  className,
  dataMolId,
}: AppShellFooterLinksProps): JSX.Element {
  const { t } = useTranslation()
  const cm = getClassMap()
  return (
    <Box
      as="nav"
      aria-label={t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' })}
      className={cm.cn(cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * The right-side actions container of an {@link AppShellFooter}.
 * @param props - Content and attributes for the region.
 * @returns The rendered region.
 */
export function AppShellFooterActions({
  children,
  className,
  dataMolId,
}: AppShellFooterActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/**
 * Bottom page footer shell. All content is optional — apps mix and match
 * logo / copyright / links / right-slot as the design demands.
 * @param props - Component props (see {@link AppShellFooterProps}).
 */
export function AppShellFooter({
  children,
  logo: logoProp,
  copyright: copyrightProp,
  links,
  right,
  className,
}: AppShellFooterProps): JSX.Element {
  const logo = slot(logoProp)
  const copyright = slot(copyrightProp)
  const hasChildren = slot(children) != null
  const showLegacyBrand = !hasChildren || logo != null || copyright != null
  const { t } = useTranslation()
  const cm = getClassMap()
  return (
    <Box
      as="footer"
      className={cm.cn(
        cm.flex({ align: 'center', justify: 'between', gap: 'md', wrap: 'wrap' }),
        cm.sp('px', 4),
        cm.sp('py', 4),
        className,
      )}
    >
      {showLegacyBrand && (
        <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
          {logo}
          {copyright && (
            <Box as="span" className={cm.textSize('xs')}>
              {copyright}
            </Box>
          )}
        </Box>
      )}
      {links && links.length > 0 && (
        <Box
          as="nav"
          aria-label={t('navChrome.aria.footer', undefined, { defaultValue: 'Footer' })}
          className={cm.flex({ align: 'center', gap: 'md', wrap: 'wrap' })}
        >
          {links.map((l, i) => (
            <Anchor key={i} href={l.to ?? '#'} className={cm.cn(cm.textSize('sm'), cm.link)}>
              {l.label}
            </Anchor>
          ))}
        </Box>
      )}
      {right}
      {children}
    </Box>
  )
}
