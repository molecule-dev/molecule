import { type JSX, type ReactNode, useId, useState } from 'react'

import { getClassMap } from '@molecule/app-ui'
import { Flex, Icon } from '@molecule/app-ui-react'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

import type { SettingsSectionProps } from './SettingsSection.js'

/** Internal frame props extending {@link SettingsSectionProps} with a private header addon slot. */
export interface SettingsSectionFrameProps extends SettingsSectionProps {
  /** Internal inline content beside the title (e.g. saving spinner or item count). */
  headerAddon?: ReactNode
}

/**
 * Internal shared section card + collapsible chrome used by {@link SettingsSection}
 * and built-in sections that show an inline spinner or device count beside the heading.
 *
 * @param props - Section props plus optional internal header addon.
 * @returns The rendered `<section>` element.
 */
export function SettingsSectionFrame({
  title,
  headingId,
  headerAddon,
  description,
  children,
  className,
  dataMolId,
  variant = 'card',
  collapsible = false,
  defaultOpen = true,
  open: controlledOpen,
  onOpenChange,
  summary,
}: SettingsSectionFrameProps = {}): JSX.Element {
  const cm = getClassMap()
  const generatedHeadingId = useId()
  const contentId = useId()
  const resolvedHeadingId = headingId ?? (title ? generatedHeadingId : undefined)
  const [internalOpen, setInternalOpen] = useState(defaultOpen)
  const isOpen = collapsible ? (controlledOpen ?? internalOpen) : true

  const handleToggle = (): void => {
    const next = !isOpen
    if (controlledOpen === undefined) setInternalOpen(next)
    onOpenChange?.(next)
  }

  const cardClass =
    variant === 'card'
      ? cm.cn(cm.borderWidth(1), cm.borderColor('border'), cm.cornerRadius('xl'), cm.sp('p', 4))
      : undefined

  const canCollapse = collapsible && Boolean(title)

  return (
    <Box
      as="section"
      className={cm.cn(cardClass, className) || undefined}
      aria-labelledby={title && resolvedHeadingId ? resolvedHeadingId : undefined}
      data-mol-id={dataMolId}
    >
      {title ? (
        canCollapse ? (
          <Flex align="center" justify="between" gap="sm">
            <Pressable
              as="button"
              type="button"
              onClick={handleToggle}
              aria-expanded={isOpen}
              aria-controls={contentId}
              data-mol-id={dataMolId ? `${dataMolId}-toggle` : undefined}
              className={cm.cn(
                cm.flex({ align: 'center', gap: 'sm' }),
                cm.flex1,
                cm.minW(0),
                cm.sp('px', 2),
                cm.sp('py', 1),
                cm.sp('mx', -2),
                cm.sp('my', -1),
                cm.cornerRadius('lg'),
                cm.bgColor('transparent'),
                cm.borderWidth(0),
                cm.textAlign('left'),
                cm.cursorPointer,
                cm.transition('colors'),
                cm.when({ on: 'hover' }).bgColor('surface-secondary'),
                cm.when({ on: 'focus-visible' }).bgColor('surface-secondary'),
              )}
            >
              <Text as="h3" id={resolvedHeadingId} className={cm.cn(cm.sectionHeading, cm.minW(0))}>
                {title}
              </Text>
              <Icon
                name={isOpen ? 'chevron-down' : 'chevron-right'}
                size={16}
                aria-hidden
                className={cm.cn(cm.sp('ml', 'auto'), cm.shrink0, cm.textMuted)}
              />
            </Pressable>
            {headerAddon}
          </Flex>
        ) : headerAddon ? (
          <Flex align="center" justify="between" gap="sm" className={cm.sp('mb', 3)}>
            <Text as="h3" id={resolvedHeadingId} className={cm.cn(cm.sectionHeading)}>
              {title}
            </Text>
            {headerAddon}
          </Flex>
        ) : (
          <Text as="h3" id={resolvedHeadingId} className={cm.cn(cm.sectionHeading, cm.sp('mb', 3))}>
            {title}
          </Text>
        )
      ) : null}

      {canCollapse && !isOpen && summary ? (
        <Text as="div" className={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mt', 1.5))}>
          {summary}
        </Text>
      ) : null}

      {canCollapse ? (
        <Box
          as="div"
          id={contentId}
          role="region"
          aria-labelledby={resolvedHeadingId}
          aria-hidden={!isOpen || undefined}
          className={cm.sp('mt', 3)}
          webStyle={isOpen ? undefined : { display: 'none' }}
        >
          {description ? (
            <Text as="p" className={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))}>
              {description}
            </Text>
          ) : null}
          {children}
        </Box>
      ) : (
        <>
          {description ? (
            <Text as="p" className={cm.cn(cm.textSize('sm'), cm.textMuted, cm.sp('mb', 3))}>
              {description}
            </Text>
          ) : null}
          {children}
        </>
      )}
    </Box>
  )
}
