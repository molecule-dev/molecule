/**
 * Layout components.
 *
 * @module
 */

import {
  forwardRef,
  type ForwardRefExoticComponent,
  type PropsWithoutRef,
  type RefAttributes,
} from 'react'

import type { ContainerClassOptions, CSSProperties, Size, SpacerProps } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'
import { Box, registerInline } from '@molecule/app-ui-react/elements'

import type { ContainerProps, FlexProps, GridProps } from '../types.js'
import { rootProps } from '../utilities/rootProps.js'

/** The sizes a ClassMap accepts. Other CSS lengths pass through as styles. */
function isSize(value: unknown): value is Size {
  return value === 'xs' || value === 'sm' || value === 'md' || value === 'lg' || value === 'xl'
}

/** Named container widths accepted by the ClassMap container recipe. */
function isContainerSize(value: unknown): value is NonNullable<ContainerClassOptions['size']> {
  return value === '2xl' || value === 'full' || isSize(value)
}

/** A gap also accepts the zero-spacing token. */
function isGap(value: unknown): value is Size | 'none' {
  return value === 'none' || isSize(value)
}

/**
 * Container component.
 */
export const Container: ForwardRefExoticComponent<
  PropsWithoutRef<ContainerProps> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, ContainerProps>(
  (
    {
      children,
      maxWidth = 'lg',
      centered = true,
      paddingX: _paddingX,
      className,
      style,
      testId,
      ...rest
    },
    ref,
  ) => {
    const cm = getClassMap()
    const namedWidth = isContainerSize(maxWidth) ? maxWidth : undefined
    const containerClasses = cm.cn(
      cm.container(namedWidth ? { size: namedWidth } : undefined),
      centered && cm.mxAuto,
      className,
    )
    const containerStyle: CSSProperties | undefined =
      namedWidth === undefined && maxWidth ? { maxWidth, ...style } : style

    return (
      <Box
        as="div"
        ref={ref}
        className={containerClasses}
        webStyle={containerStyle}
        data-testid={testId}
        {...rootProps(rest)}
      >
        {children}
      </Box>
    )
  },
)

Container.displayName = 'Container'

/**
 * Flex container component.
 */
export const Flex: ForwardRefExoticComponent<
  PropsWithoutRef<FlexProps> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, FlexProps>(
  (
    { children, direction = 'row', justify, align, wrap, gap, className, style, testId, ...rest },
    ref,
  ) => {
    const cm = getClassMap()

    // Map direction names to classMap API ('column' -> 'col', etc.)
    const dirMap: Record<string, 'row' | 'col' | 'row-reverse' | 'col-reverse'> = {
      row: 'row',
      column: 'col',
      'row-reverse': 'row-reverse',
      'column-reverse': 'col-reverse',
    }
    const cmDirection = dirMap[direction] || 'row'

    // Map gap to classMap accepted values
    const cmGap = isGap(gap) ? gap : undefined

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

    // If gap is a number or non-standard string, use inline style
    const gapStyle = gap !== undefined && cmGap === undefined ? { gap } : undefined

    return (
      <Box
        as="div"
        ref={ref}
        className={flexClasses}
        webStyle={{ ...style, ...gapStyle }}
        data-testid={testId}
        // Every element prop (role, tabIndex, onClick, onKeyDown…) is forwarded
        // as given, the way Grid and Container forward theirs: a Flex is a plain
        // box, and a consumer that makes one clickable gives it the role and keys
        // that go with the click.
        {...rootProps(rest)}
      >
        {children}
      </Box>
    )
  },
)

Flex.displayName = 'Flex'

/**
 * Grid container component.
 */
export const Grid: ForwardRefExoticComponent<
  PropsWithoutRef<GridProps> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, GridProps>(
  ({ children, columns, rows, gap, columnGap, rowGap, className, style, testId, ...rest }, ref) => {
    const cm = getClassMap()

    const cmCols = typeof columns === 'number' ? columns : undefined
    const cmGap = isGap(gap) ? gap : undefined

    const gridClasses = cm.cn(cm.grid({ cols: cmCols, gap: cmGap }), className)

    // Only the values this Grid sets. React writes an undefined style key as '' (removing that
    // property), so `columnGap: undefined` after `gap: 6` removed both gaps `gap` had just set and
    // a browser drew the class's gap instead of 6px, and an undefined key erased the same property
    // from the caller's `style`.
    const own: CSSProperties = {}
    if (typeof columns === 'string') own.gridTemplateColumns = columns
    if (typeof rows === 'string') own.gridTemplateRows = rows
    if (gap !== undefined && cmGap === undefined) own.gap = gap
    if (typeof columnGap === 'number' || typeof columnGap === 'string') own.columnGap = columnGap
    if (typeof rowGap === 'number' || typeof rowGap === 'string') own.rowGap = rowGap
    const gridStyle: CSSProperties = { ...style, ...own }

    return (
      <Box
        as="div"
        ref={ref}
        className={gridClasses}
        webStyle={gridStyle}
        data-testid={testId}
        {...rootProps(rest)}
      >
        {children}
      </Box>
    )
  },
)

Grid.displayName = 'Grid'

/**
 * Spacer component.
 */
export const Spacer: ForwardRefExoticComponent<
  PropsWithoutRef<SpacerProps> & RefAttributes<HTMLDivElement>
> = forwardRef<HTMLDivElement, SpacerProps>(
  ({ size = 'md', horizontal, className, style, testId, ...rest }, ref) => {
    const cm = getClassMap()

    const isNamedSize = isSize(size)

    const spacerClasses = cm.cn(
      isNamedSize
        ? cm.spacer({ size, horizontal: !!horizontal })
        : horizontal
          ? cm.displayInlineBlock
          : cm.displayBlock,
      className,
    )

    const sizeStyle: CSSProperties | undefined =
      typeof size === 'number'
        ? horizontal
          ? { width: size, height: '1px' }
          : { height: size, width: '1px' }
        : typeof size === 'string' && !isNamedSize
          ? horizontal
            ? { width: size }
            : { height: size }
          : undefined

    return (
      <Box
        as="div"
        ref={ref}
        className={spacerClasses}
        webStyle={{ ...style, ...sizeStyle }}
        data-testid={testId}
        {...rootProps(rest)}
      />
    )
  },
)

Spacer.displayName = 'Spacer'

// A horizontal spacer is inline-block, so it joins a line as an inline box does.
registerInline(Spacer, (props) => (props.horizontal ? 'box' : null))
