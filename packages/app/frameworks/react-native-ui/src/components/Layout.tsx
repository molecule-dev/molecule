/**
 * Layout components for React Native.
 *
 * @module
 */

import React from 'react'
import { View } from 'react-native'

import { getClassMap } from '@molecule/app-ui'

import { nativeStyle } from '../elements/style.js'
import type { ContainerProps, FlexProps, GridProps, SpacerProps } from '../types.js'

const sizes = ['xs', 'sm', 'md', 'lg', 'xl'] as const
const gaps = ['none', ...sizes] as const
const widths = [...sizes, '2xl', 'full'] as const

/**
 * Renders a Container component.
 * @param root0 - Component props.
 * @param root0.children - Container content.
 * @param root0.maxWidth - Maximum width constraint.
 * @param root0.centered - Whether centered.
 * @param root0.className - CSS class name override.
 * @param root0.style - Inline style object.
 * @param root0.testId - Test identifier.
 * @returns The rendered Container element.
 */
export const Container: React.FC<ContainerProps> = ({
  children,
  maxWidth = 'lg',
  centered = true,
  className,
  style,
  testId,
}) => {
  const cm = getClassMap()
  const size = widths.find((width) => width === maxWidth)
  const containerClasses = cm.cn(cm.container({ size }), centered && cm.mxAuto, className)

  return (
    <View
      className={containerClasses}
      style={[size ? undefined : nativeStyle(undefined, { maxWidth }), style]}
      testID={testId}
    >
      {children}
    </View>
  )
}

/**
 * Renders a Flex component.
 * @param root0 - Component props.
 * @param root0.children - Flex content.
 * @param root0.direction - Flex direction.
 * @param root0.justify - Justify content.
 * @param root0.align - Align items.
 * @param root0.wrap - Flex wrap behavior.
 * @param root0.gap - Gap between items.
 * @param root0.className - CSS class name override.
 * @param root0.style - Inline style object.
 * @param root0.testId - Test identifier.
 * @param root0.onClick - Called on touch release.
 * @returns The rendered Flex element.
 */
export const Flex: React.FC<FlexProps> = ({
  children,
  direction = 'row',
  justify,
  align,
  wrap,
  gap,
  className,
  style,
  testId,
  onClick,
}) => {
  const cm = getClassMap()

  const dirMap: Record<string, 'row' | 'col' | 'row-reverse' | 'col-reverse'> = {
    row: 'row',
    column: 'col',
    'row-reverse': 'row-reverse',
    'column-reverse': 'col-reverse',
  }
  const cmDirection = dirMap[direction] || 'row'

  const cmGap = gaps.find((token) => token === gap)

  const flexClasses = cm.cn(
    cm.flex({
      direction: cmDirection,
      align,
      justify,
      wrap,
      gap: cmGap,
    }),
    className,
  )

  return (
    <View
      className={flexClasses}
      style={style}
      testID={testId}
      onTouchEnd={onClick ? () => onClick() : undefined}
    >
      {children}
    </View>
  )
}

/**
 * Renders a Grid component.
 * @param root0 - Component props.
 * @param root0.children - Grid content.
 * @param root0.columns - Number of columns.
 * @param root0.gap - Gap between items.
 * @param root0.className - CSS class name override.
 * @param root0.style - Inline style object.
 * @param root0.testId - Test identifier.
 * @returns The rendered Grid element.
 */
export const Grid: React.FC<GridProps> = ({ children, columns, gap, className, style, testId }) => {
  const cm = getClassMap()

  const cmCols = typeof columns === 'number' ? columns : undefined
  const cmGap = gaps.find((token) => token === gap)

  const gridClasses = cm.cn(cm.grid({ cols: cmCols, gap: cmGap }), className)

  return (
    <View className={gridClasses} style={style} testID={testId}>
      {children}
    </View>
  )
}

/**
 * Renders a Spacer component.
 * @param root0 - Component props.
 * @param root0.size - Spacer size.
 * @param root0.horizontal - Whether horizontal.
 * @param root0.className - CSS class name override.
 * @param root0.style - Inline style object.
 * @param root0.testId - Test identifier.
 * @returns The rendered Spacer element.
 */
export const Spacer: React.FC<SpacerProps> = ({
  size = 'md',
  horizontal,
  className,
  style,
  testId,
}) => {
  const cm = getClassMap()

  const preset = sizes.find((token) => token === size)

  const spacerClasses = cm.cn(
    preset ? cm.spacer({ size: preset, horizontal: !!horizontal }) : '',
    className,
  )

  const sizeStyle =
    typeof size === 'number' ? (horizontal ? { width: size } : { height: size }) : undefined

  return <View className={spacerClasses} style={{ ...style, ...sizeStyle }} testID={testId} />
}
