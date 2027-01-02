/**
 * Skeleton component.
 *
 * @module
 */

import React, {
  forwardRef,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
} from 'react'

import type { CSSProperties, SkeletonProps } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Box } from '@molecule/app-ui-react/elements'

/**
 * Skeleton component.
 */
export const Skeleton: ForwardRefExoticComponent<
  PropsWithoutRef<SkeletonProps> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, SkeletonProps>(
  (
    {
      width,
      height,
      circle,
      borderRadius,
      animation = 'pulse',
      className,
      style,
      testId,
      automationId,
    },
    ref,
  ) => {
    const cm = getClassMap()

    const skeletonClasses = cm.cn(
      cm.skeleton(),
      circle && cm.skeletonCircle,
      animation === 'none' && cm.skeletonNone,
      animation === 'wave' && cm.skeletonWave,
      className,
    )

    const computedStyle: CSSProperties = {
      ...style,
      width: typeof width === 'number' ? `${width}px` : width,
      height: typeof height === 'number' ? `${height}px` : height,
      borderRadius: circle
        ? '9999px'
        : typeof borderRadius === 'number'
          ? `${borderRadius}px`
          : borderRadius,
    }

    // If circle, make width and height equal
    if (circle && width && !height) {
      computedStyle.height = computedStyle.width
    }

    return (
      <Box
        as="div"
        ref={ref}
        className={skeletonClasses}
        webStyle={computedStyle}
        data-testid={testId}
        data-mol-id={automationId}
      />
    )
  },
)

Skeleton.displayName = 'Skeleton'

/**
 * Skeleton text line.
 */
export const SkeletonText: ForwardRefExoticComponent<
  PropsWithoutRef<{ lines?: number; className?: string }> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, { lines?: number; className?: string }>(
  ({ lines = 3, className }, ref) => {
    const cm = getClassMap()

    return (
      <Box as="div" ref={ref} className={cm.cn(cm.skeletonTextContainer, className)}>
        {Array.from({ length: lines }).map((_, i) => (
          <Skeleton key={i} height={16} width={i === lines - 1 ? '60%' : '100%'} />
        ))}
      </Box>
    )
  },
)

SkeletonText.displayName = 'SkeletonText'

/**
 * Skeleton circle (avatar placeholder).
 */
export const SkeletonCircle: ForwardRefExoticComponent<
  PropsWithoutRef<{ size?: number; className?: string }> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, { size?: number; className?: string }>(
  ({ size = 40, className }, ref) => (
    <Skeleton ref={ref} circle width={size} height={size} className={className} />
  ),
)

SkeletonCircle.displayName = 'SkeletonCircle'
