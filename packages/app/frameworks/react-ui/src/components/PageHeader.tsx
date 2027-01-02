/**
 * PageHeader component: consistent page title area (`<h1>`) with breadcrumbs and actions.
 *
 * @module
 */

import React, {
  forwardRef,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
} from 'react'

import { useTranslation } from '@molecule/app-react'
import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Link, Text } from '@molecule/app-ui-react/elements'

import type { PageHeaderProps } from '../types.js'

/**
 * PageHeader component.
 *
 * Renders `title` inside an `<h1>` heading element (`<Text as="h1" className={cm.pageHeaderTitle}>`)
 * when `title != null` (or when both `title` and `children` are omitted), renders
 * optional `description` inside a `<p>` element, and omits the `<h1>` when `title`
 * is omitted and custom `children` are supplied. Includes optional breadcrumb trail
 * (`<nav>`) and `actions` slot. Do not wrap or duplicate a second `<h1>` beside it.
 */
export const PageHeader: ForwardRefExoticComponent<
  PropsWithoutRef<PageHeaderProps> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, PageHeaderProps>(
  (
    {
      title,
      description,
      actions: actionsProp,
      breadcrumbs,
      children: childrenProp,
      className,
      style,
      testId,
      automationId,
    },
    ref,
  ) => {
    const actions = slot(actionsProp)
    const children = slot(childrenProp)
    const { t } = useTranslation()
    const cm = getClassMap()
    const showTitle = title != null || children == null
    const hasText = showTitle || !!description

    return (
      <Box
        as="div"
        ref={ref}
        className={cm.cn(cm.pageHeader, className)}
        webStyle={style}
        data-testid={testId}
        data-mol-id={automationId}
      >
        {breadcrumbs && breadcrumbs.length > 0 && (
          <Box
            as="nav"
            className={cm.pageHeaderBreadcrumbs}
            aria-label={t('ui.pageHeader.breadcrumbs', undefined, { defaultValue: 'Breadcrumb' })}
          >
            {breadcrumbs.map((crumb, index) => (
              <React.Fragment key={index}>
                {index > 0 && (
                  <Text as="span" className={cm.pageHeaderBreadcrumbSeparator} aria-hidden>
                    /
                  </Text>
                )}
                {crumb.href ? (
                  <Link to={crumb.href} className={cm.pageHeaderBreadcrumbItem}>
                    {crumb.label}
                  </Link>
                ) : (
                  <Text as="span" className={cm.pageHeaderBreadcrumbItem}>
                    {crumb.label}
                  </Text>
                )}
              </React.Fragment>
            ))}
          </Box>
        )}
        {(hasText || !!actions) && (
          <Box as="div" className={cm.cn(cm.flex({ justify: 'between', align: 'center' }))}>
            {hasText && (
              <Box as="div">
                {showTitle && (
                  <Text as="h1" className={cm.pageHeaderTitle}>
                    {title}
                  </Text>
                )}
                {description && (
                  <Text as="p" className={cm.pageHeaderDescription}>
                    {description}
                  </Text>
                )}
              </Box>
            )}
            {actions ? (
              <Box as="div" className={cm.pageHeaderActions}>
                {actions}
              </Box>
            ) : null}
          </Box>
        )}
        {children}
      </Box>
    )
  },
)

PageHeader.displayName = 'PageHeader'
