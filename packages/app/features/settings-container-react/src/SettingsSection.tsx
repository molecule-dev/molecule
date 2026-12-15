import type { JSX, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-react'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props accepted by the {@link SettingsSectionHeader} component. */
export interface SettingsSectionHeaderProps {
  /** Header content (typically {@link SettingsSectionTitle} and {@link SettingsSectionDescription}). */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link SettingsSectionTitle} component. */
export interface SettingsSectionTitleProps {
  /** Section heading content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link SettingsSectionDescription} component. */
export interface SettingsSectionDescriptionProps {
  /** Supporting description content under the section heading. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link SettingsSectionFooter} component. */
export interface SettingsSectionFooterProps {
  /** Footer actions or status content. */
  children?: ReactNode
  /** Extra classes. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/** Props accepted by the {@link SettingsSection} component. */
export interface SettingsSectionProps {
  /** Section heading. Optional when composing with `children` (e.g. {@link SettingsSectionHeader}). */
  title?: ReactNode
  /** Optional description under the heading. */
  description?: ReactNode
  /** Section body, or composable sub-components ({@link SettingsSectionHeader}, {@link SettingsSectionFooter}). */
  children?: ReactNode
  /** Optional footer row (save button, last-saved indicator). */
  footer?: ReactNode
  /** Extra classes on the Card. */
  className?: string
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
}

/**
 * Header container for composing a {@link SettingsSection}.
 * @param props - Component props (see {@link SettingsSectionHeaderProps}).
 */
export function SettingsSectionHeader({
  children,
  className,
  dataMolId,
}: SettingsSectionHeaderProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="header" data-mol-id={dataMolId} className={cm.cn(cm.stack(1 as const), className)}>
      {children}
    </Box>
  )
}

/**
 * Heading element for composing a {@link SettingsSection}.
 * @param props - Component props (see {@link SettingsSectionTitleProps}).
 */
export function SettingsSectionTitle({
  children,
  className,
  dataMolId,
}: SettingsSectionTitleProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text
      as="h2"
      data-mol-id={dataMolId}
      className={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'), className)}
    >
      {children}
    </Text>
  )
}

/**
 * Description paragraph for composing a {@link SettingsSection}.
 * @param props - Component props (see {@link SettingsSectionDescriptionProps}).
 */
export function SettingsSectionDescription({
  children,
  className,
  dataMolId,
}: SettingsSectionDescriptionProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Text as="p" data-mol-id={dataMolId} className={cm.cn(cm.textSize('sm'), className)}>
      {children}
    </Text>
  )
}

/**
 * Footer action row for composing a {@link SettingsSection}.
 * @param props - Component props (see {@link SettingsSectionFooterProps}).
 */
export function SettingsSectionFooter({
  children,
  className,
  dataMolId,
}: SettingsSectionFooterProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="footer"
      data-mol-id={dataMolId}
      className={cm.cn(cm.flex({ justify: 'end', align: 'center', gap: 'sm' }), className)}
    >
      {children}
    </Box>
  )
}

/**
 * One configuration section inside a Settings page — Card-wrapped, with
 * title / description header, body slot, and optional footer action row.
 *
 * Also supports composable children without legacy slot props via
 * {@link SettingsSectionHeader}, {@link SettingsSectionTitle},
 * {@link SettingsSectionDescription}, and {@link SettingsSectionFooter}.
 * @param props - Component props (see {@link SettingsSectionProps}).
 */
export function SettingsSection({
  title: titleProp,
  description: descriptionProp,
  children,
  footer: footerProp,
  className,
  dataMolId,
}: SettingsSectionProps): JSX.Element {
  const title = slot(titleProp)
  const description = slot(descriptionProp)
  const footer = slot(footerProp)
  const hasLegacy =
    title !== undefined ||
    typeof titleProp === 'string' ||
    description !== undefined ||
    footer !== undefined
  const cm = getClassMap()
  return (
    <Card className={className} data-mol-id={dataMolId}>
      <Box as="div" className={cm.stack(4)}>
        {hasLegacy ? (
          <>
            <Box as="header" className={cm.stack(1 as const)}>
              <Text as="h2" className={cm.cn(cm.textSize('lg'), cm.fontWeight('semibold'))}>
                {title}
              </Text>
              {description && (
                <Text as="p" className={cm.textSize('sm')}>
                  {description}
                </Text>
              )}
            </Box>
            <Box as="div">{children}</Box>
            {footer && (
              <Box as="footer" className={cm.flex({ justify: 'end', align: 'center', gap: 'sm' })}>
                {footer}
              </Box>
            )}
          </>
        ) : (
          children
        )}
      </Box>
    </Card>
  )
}
