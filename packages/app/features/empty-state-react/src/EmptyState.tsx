import type { JSX, ReactElement, ReactNode } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link EmptyState}. */
export interface EmptyStateProps {
  /** Visual — typically an `<Icon>` or `<img>`. Rendered in a circular badge above the heading. */
  icon?: ReactNode
  /** Primary heading for a general, unselected collection. */
  title: ReactNode
  /** Supporting description shown below the heading. */
  description?: ReactNode
  /** Optional action for a general empty state. */
  action?: ReactNode
  /** Selected views use the component's view-owned props instead. */
  view?: never
  /** Visual scale tier. Defaults to `'lg'`. */
  size?: 'sm' | 'md' | 'lg'
  /** Semantic heading level (`h2`–`h6`). Defaults to `3`. */
  headingLevel?: 2 | 3 | 4 | 5 | 6
  /** `data-mol-id` for AI-agent selectors. */
  dataMolId?: string
  /** Override outer wrapper classes (for per-app dashed-border, background, padding, etc.). */
  className?: string
  /** Override the icon-badge wrapper classes. */
  iconWrapperClassName?: string
}

/** Selected-view content stays together, without changing the extendable public interface. */
type SelectedViewEmptyStateProps = Omit<
  EmptyStateProps,
  'title' | 'description' | 'action' | 'view'
> & {
  /** The selected view's translated message and required recovery element. */
  view: {
    title: ReactNode
    description?: ReactNode
    action: ReactElement
  }
  title?: never
  description?: never
  action?: never
}

/**
 * Generic centred empty-state panel for lists, feeds, boards, and tables.
 *
 * Renders a vertical stack of [icon, title, description, action]. Typography
 * and spacing come from the wired ClassMap; per-app accent chrome (dashed
 * borders, tinted backgrounds, gradient CTAs) is passed via `className`
 * on the outer element.
 *
 * @param props - Component props (see {@link EmptyStateProps}).
 * @example
 * ```tsx
 * <EmptyState
 *   icon={<Icon name="verified_user" size={40} />}
 *   title={t('comments.empty.title')}
 *   description={t('comments.empty.description')}
 *   action={<Link to="/new"><Button>Create one</Button></Link>}
 * />
 * ```
 */
export function EmptyState({
  icon: iconProp,
  title,
  description: descriptionProp,
  action: actionProp,
  view,
  size = 'lg',
  headingLevel = 3,
  dataMolId,
  className,
  iconWrapperClassName,
}: EmptyStateProps | SelectedViewEmptyStateProps): JSX.Element {
  const icon = slot(iconProp)
  const description = slot(descriptionProp)
  const action = slot(actionProp)
  const cm = getClassMap()
  const content = view ?? { title, description, action }
  const headingTag = `h${headingLevel}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
  return (
    <Box
      as="section"
      data-mol-id={dataMolId}
      className={cm.cn(
        cm.flex({ direction: 'col', align: 'center', justify: 'center' }),
        cm.textCenter,
        size === 'sm' ? cm.sp('p', 4) : size === 'md' ? cm.sp('p', 6) : cm.sp('p', 12),
        className,
      )}
    >
      {icon && (
        <Box
          as="div"
          className={cm.cn(
            size === 'sm' ? cm.w(8) : size === 'md' ? cm.w(12) : cm.w(20),
            size === 'sm' ? cm.h(8) : size === 'md' ? cm.h(12) : cm.h(20),
            cm.roundedFull,
            cm.flex({ align: 'center', justify: 'center' }),
            size === 'sm' ? cm.sp('mb', 2) : size === 'md' ? cm.sp('mb', 4) : cm.sp('mb', 6),
            iconWrapperClassName,
          )}
        >
          {icon}
        </Box>
      )}
      <Text
        as={headingTag}
        className={cm.cn(
          size === 'sm'
            ? cm.textSize('sm')
            : size === 'md'
              ? cm.textSize('lg')
              : cm.textSize('2xl'),
          size === 'sm' || size === 'md' ? cm.fontWeight('semibold') : cm.fontWeight('bold'),
          size === 'sm' || size === 'md' ? cm.sp('mb', 1) : cm.sp('mb', 2),
        )}
      >
        {content.title}
      </Text>
      {content.description && (
        <Text
          as="p"
          className={cm.cn(
            cm.maxW('md'),
            content.action
              ? size === 'sm'
                ? cm.sp('mb', 3)
                : size === 'md'
                  ? cm.sp('mb', 4)
                  : cm.sp('mb', 6)
              : cm.sp('mb', 0),
          )}
        >
          {content.description}
        </Text>
      )}
      {content.action}
    </Box>
  )
}
