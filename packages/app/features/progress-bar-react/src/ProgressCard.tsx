import { type JSX, type ReactNode, useId } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Card } from '@molecule/app-ui-react'
import { Box } from '@molecule/app-ui-react/elements'

import { ProgressBar } from './ProgressBar.js'
import {
  ProgressCardDescription,
  ProgressCardHeader,
  ProgressCardHeading,
  ProgressCardTitle,
  ProgressCardValue,
} from './ProgressCardParts.js'

/** Props for {@link ProgressCard}. */
export interface ProgressCardProps {
  /** Card title (optional when composing with `children`). */
  title?: ReactNode
  /** Optional supporting description below the title. */
  description?: ReactNode
  /** Optional icon shown in the card header. */
  icon?: ReactNode
  /** Current value (optional when composing with `children`). */
  value?: number
  /** Maximum (defaults to 100). */
  max?: number
  /** Value display on the right of the header (e.g. "73%"). */
  valueLabel?: ReactNode
  /** ProgressBar color. */
  color?: 'primary' | 'success' | 'warning' | 'error' | 'info'
  /** Extra classes on the Card wrapper. */
  className?: string
  /** Custom card composition or additional content rendered below the bar. */
  children?: ReactNode
}

/**
 * `<Card>`-wrapped progress display with title, optional icon and description,
 * the progress bar itself, and an optional extras slot below. Useful for
 * budget/goal cards, storage-used panels, onboarding progress, etc.
 *
 * The bar is named by the title (`aria-labelledby`) and, when a description
 * renders, described by it (`aria-describedby`).
 * @param props - Component props (see {@link ProgressCardProps}).
 */
export function ProgressCard({
  title: titleProp,
  description: descriptionProp,
  icon: iconProp,
  value,
  max = 100,
  valueLabel: valueLabelProp,
  color = 'primary',
  className,
  children,
}: ProgressCardProps): JSX.Element {
  const title = slot(titleProp)
  const description = slot(descriptionProp)
  const icon = slot(iconProp)
  const valueLabel = slot(valueLabelProp)
  const showHeader = Boolean(title || description || icon || valueLabel)
  const cm = getClassMap()
  const titleId = useId()
  const descriptionId = useId()
  return (
    <Card className={className}>
      <Box as="div" className={cm.stack(3)}>
        {showHeader && (
          <ProgressCardHeader>
            <ProgressCardHeading>
              {icon}
              <Box as="div">
                <ProgressCardTitle id={titleId}>{title}</ProgressCardTitle>
                {description && (
                  <ProgressCardDescription id={descriptionId}>
                    {description}
                  </ProgressCardDescription>
                )}
              </Box>
            </ProgressCardHeading>
            {valueLabel && <ProgressCardValue>{valueLabel}</ProgressCardValue>}
          </ProgressCardHeader>
        )}
        {value !== undefined && (
          <ProgressBar
            value={value}
            max={max}
            color={color}
            labelledBy={showHeader ? titleId : undefined}
            describedBy={showHeader && description ? descriptionId : undefined}
          />
        )}
        {children}
      </Box>
    </Card>
  )
}
