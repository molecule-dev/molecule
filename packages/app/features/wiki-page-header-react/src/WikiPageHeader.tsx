import type { JSX, ReactNode } from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Button } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for the {@link WikiPageHeader} component. */
export interface WikiPageHeaderProps {
  /** Page title. Optional when composing custom `children`. */
  title?: ReactNode
  /** Optional breadcrumb trail above the title. */
  breadcrumb?: ReactNode
  /** Version label ("v23", "rev. 2025-04-12"). */
  version?: ReactNode
  /** Last-updated display (relative or absolute). */
  updatedAt?: ReactNode
  /** Updated-by author display. */
  updatedBy?: ReactNode
  /** Tag chips. */
  tags?: ReactNode
  /** Called when the user clicks Edit. */
  onEdit?: () => void
  /** Called when the user clicks History. */
  onHistory?: () => void
  /** Optional extra right-side actions. */
  extraActions?: ReactNode
  /** Composed header content (e.g. {@link WikiPageHeaderMain}, {@link WikiPageHeaderTitle}, {@link WikiPageHeaderActions}, {@link WikiPageHeaderMeta}, {@link WikiPageHeaderTags}). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
}

/** Props for {@link WikiPageHeaderMain}. */
export interface WikiPageHeaderMainProps {
  /** Main row content (title and actions). */
  children?: ReactNode
  /** Extra classes on the main row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link WikiPageHeaderTitle}. */
export interface WikiPageHeaderTitleProps {
  /** Heading content. */
  children?: ReactNode
  /** Extra classes on the `<h1>` element. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link WikiPageHeaderActions}. */
export interface WikiPageHeaderActionsProps {
  /** Action controls (Edit, History, extra buttons). */
  children?: ReactNode
  /** Extra classes on the actions group. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link WikiPageHeaderMeta}. */
export interface WikiPageHeaderMetaProps {
  /** Metadata row content (version, updated info, tags). */
  children?: ReactNode
  /** Extra classes on the meta row. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props for {@link WikiPageHeaderTags}. */
export interface WikiPageHeaderTagsProps {
  /** Tag chip elements. */
  children?: ReactNode
  /** Extra classes on the tags group. */
  className?: string
  /** Optional `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Top flex row pairing title and actions for a composed {@link WikiPageHeader}.
 * @param props - Component props (see {@link WikiPageHeaderMainProps}).
 * @returns The rendered main row.
 */
export function WikiPageHeaderMain({
  children,
  className,
  dataMolId,
}: WikiPageHeaderMainProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ justify: 'between', align: 'start', gap: 'md', wrap: 'wrap' }),
        className,
      )}
    >
      {children}
    </Box>
  )
}

/**
 * Primary heading for a composed {@link WikiPageHeader}.
 * @param props - Component props (see {@link WikiPageHeaderTitleProps}).
 * @returns The rendered `<h1>` heading.
 */
export function WikiPageHeaderTitle({
  children,
  className,
  dataMolId,
}: WikiPageHeaderTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h1"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'), className)}
    >
      {children}
    </Text>
  )
}

/**
 * Right-aligned action controls group for a composed {@link WikiPageHeader}.
 * @param props - Component props (see {@link WikiPageHeaderActionsProps}).
 * @returns The rendered actions group.
 */
export function WikiPageHeaderActions({
  children,
  className,
  dataMolId,
}: WikiPageHeaderActionsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Metadata row (version, updated info, tags) for a composed {@link WikiPageHeader}.
 * @param props - Component props (see {@link WikiPageHeaderMetaProps}).
 * @returns The rendered meta row.
 */
export function WikiPageHeaderMeta({
  children,
  className,
  dataMolId,
}: WikiPageHeaderMetaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Tag chips container for a composed {@link WikiPageHeader}.
 * @param props - Component props (see {@link WikiPageHeaderTagsProps}).
 * @returns The rendered tags span.
 */
export function WikiPageHeaderTags({
  children,
  className,
  dataMolId,
}: WikiPageHeaderTagsProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ align: 'center', gap: 'xs' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * Wiki / docs / knowledge-base page header — breadcrumb +
 * title + meta row (version, updated time/by, tags) + Edit/History
 * action buttons.
 * @param props - Component props (see {@link WikiPageHeaderProps}).
 * @returns The rendered header.
 */
export function WikiPageHeader({
  title: titleProp,
  breadcrumb: breadcrumbProp,
  version: versionProp,
  updatedAt: updatedAtProp,
  updatedBy: updatedByProp,
  tags: tagsProp,
  onEdit,
  onHistory,
  extraActions: extraActionsProp,
  children,
  className,
}: WikiPageHeaderProps): JSX.Element {
  const title = slot(titleProp)
  const breadcrumb = slot(breadcrumbProp)
  const version = slot(versionProp)
  const updatedAt = slot(updatedAtProp)
  const updatedBy = slot(updatedByProp)
  const tags = slot(tagsProp)
  const extraActions = slot(extraActionsProp)
  const hasLegacy =
    title !== undefined ||
    breadcrumb !== undefined ||
    version !== undefined ||
    updatedAt !== undefined ||
    updatedBy !== undefined ||
    tags !== undefined ||
    onEdit !== undefined ||
    onHistory !== undefined ||
    extraActions !== undefined
  const cm = getClassMap()
  const { t } = useTranslation()
  return (
    <Box as="header" className={cm.cn(cm.stack(2), className)}>
      {hasLegacy && (
        <>
          {breadcrumb}
          <Box
            as="div"
            className={cm.flex({ justify: 'between', align: 'start', gap: 'md', wrap: 'wrap' })}
          >
            <Text as="h1" className={cm.cn(cm.textSize('3xl'), cm.fontWeight('bold'))}>
              {title}
            </Text>
            <Box as="div" className={cm.flex({ align: 'center', gap: 'sm' })}>
              {onEdit && (
                <Button variant="ghost" size="sm" onClick={onEdit}>
                  {t('wiki.edit', {}, { defaultValue: 'Edit' })}
                </Button>
              )}
              {onHistory && (
                <Button variant="ghost" size="sm" onClick={onHistory}>
                  {t('wiki.history', {}, { defaultValue: 'History' })}
                </Button>
              )}
              {extraActions}
            </Box>
          </Box>
          <Box as="div" className={cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' })}>
            {version && (
              <Text as="span" className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}>
                {version}
              </Text>
            )}
            {updatedAt && (
              <Text as="span" className={cm.textSize('xs')}>
                {t('wiki.updatedAt', {}, { defaultValue: 'Updated' })} {updatedAt}
              </Text>
            )}
            {updatedBy && (
              <Text as="span" className={cm.textSize('xs')}>
                · {updatedBy}
              </Text>
            )}
            {tags && (
              <Box as="span" className={cm.flex({ align: 'center', gap: 'xs' })}>
                {tags}
              </Box>
            )}
          </Box>
        </>
      )}
      {children}
    </Box>
  )
}
