/**
 * Layout components.
 *
 * @module
 */

import { splitProps } from 'solid-js'

import type { ContainerClassOptions, SpacerProps } from '@molecule/app-ui'
import { getClassMap } from '@molecule/app-ui'

import type { ContainerProps, FlexProps, GridProps } from '../types.js'
import { reactDomProps, toStyleProps, type WithRef } from '../utilities/dom.js'
import { withDisplayName } from './displayName.js'

/** The gap tokens the ClassMap's `flex`/`grid` recipes accept. */
const GAP_SIZES = ['none', 'xs', 'sm', 'md', 'lg', 'xl'] as const

/** The named spacer sizes. */
const SPACER_SIZES = ['xs', 'sm', 'md', 'lg', 'xl'] as const

/** Named container widths accepted by the ClassMap container recipe. */
const CONTAINER_SIZES = ['xs', 'sm', 'md', 'lg', 'xl', '2xl', 'full'] as const

/**
 * Checks whether a container width value is a named ClassMap token.
 *
 * @param value - The width value to test.
 * @returns True when the value is a named container size.
 */
function isContainerSize(value: unknown): value is NonNullable<ContainerClassOptions['size']> {
  return typeof value === 'string' && (CONTAINER_SIZES as readonly string[]).includes(value)
}

/**
 * Renders the Container component.
 * @param props - The component props.
 * @returns The rendered component element.
 */
export const Container = withDisplayName<WithRef<ContainerProps, HTMLDivElement>>((props) => {
  const [local, rest] = splitProps(props, [
    'children',
    'maxWidth',
    'centered',
    'paddingX',
    'className',
    'style',
    'testId',
  ])

  const cm = getClassMap()
  const resolvedWidth = (): string => local.maxWidth ?? 'lg'
  const containerClasses = (): string => {
    const width = resolvedWidth()
    return cm.cn(
      cm.container(isContainerSize(width) ? { size: width } : undefined),
      (local.centered ?? true) && cm.mxAuto,
      local.className,
    )
  }
  const containerStyle = (): ReturnType<typeof toStyleProps> => {
    const width = resolvedWidth()
    const base = toStyleProps(local.style)
    if (isContainerSize(width) || !width) return base
    return { 'max-width': width, ...base }
  }

  return (
    <div
      class={containerClasses()}
      style={containerStyle()}
      data-testid={local.testId}
      {...reactDomProps(rest)}
    >
      {local.children}
    </div>
  )
}, 'Container')

/**
 * Renders the Flex container component.
 * @param props - The component props.
 * @returns The rendered component element.
 */
export const Flex = withDisplayName<WithRef<FlexProps, HTMLDivElement>>((props) => {
  const [local, rest] = splitProps(props, [
    'children',
    'direction',
    'justify',
    'align',
    'wrap',
    'gap',
    'className',
    'style',
    'testId',
  ])

  const cm = getClassMap()

  // Map direction names to classMap API ('column' -> 'col', etc.)
  const dirMap: Record<string, 'row' | 'col' | 'row-reverse' | 'col-reverse'> = {
    row: 'row',
    column: 'col',
    'row-reverse': 'row-reverse',
    'column-reverse': 'col-reverse',
  }
  const cmDirection = (): 'row' | 'col' | 'row-reverse' | 'col-reverse' =>
    dirMap[local.direction ?? 'row'] || 'row'

  const flexClasses = (): string =>
    cm.cn(
      cm.flex({
        direction: cmDirection(),
        align: local.align,
        justify: local.justify,
        wrap: local.wrap,
        gap: GAP_SIZES.find((size) => size === local.gap),
      }),
      local.className,
    )

  // If gap is a number or non-standard string, use inline style
  const gapStyle = (): Record<string, string | number> | undefined =>
    typeof local.gap === 'number'
      ? { gap: local.gap }
      : typeof local.gap === 'string' && !GAP_SIZES.some((size) => size === local.gap)
        ? { gap: local.gap }
        : undefined

  return (
    <div
      class={flexClasses()}
      style={toStyleProps({ ...local.style, ...gapStyle() })}
      data-testid={local.testId}
      // Every element prop (role, tabindex, onClick, onKeyDown…) is forwarded
      // as given, the way Grid and Container forward theirs: a Flex is a plain
      // box, and a consumer that makes one clickable gives it the role and keys
      // that go with the click.
      {...reactDomProps(rest)}
    >
      {local.children}
    </div>
  )
}, 'Flex')

/**
 * Renders the Grid container component.
 * @param props - The component props.
 * @returns The rendered component element.
 */
export const Grid = withDisplayName<WithRef<GridProps, HTMLDivElement>>((props) => {
  const [local, rest] = splitProps(props, [
    'children',
    'columns',
    'rows',
    'gap',
    'columnGap',
    'rowGap',
    'className',
    'style',
    'testId',
  ])

  const cm = getClassMap()

  const gridClasses = (): string =>
    cm.cn(
      cm.grid({
        cols: typeof local.columns === 'number' ? local.columns : undefined,
        gap: GAP_SIZES.find((size) => size === local.gap),
      }),
      local.className,
    )

  // Only the values this Grid sets, as React's Grid does: an undefined key would erase the same
  // property from the caller's `style`.
  const gridStyle = (): Record<string, string | number | undefined> => {
    const own: Record<string, string | number> = {}
    if (typeof local.columns === 'string') own.gridTemplateColumns = local.columns
    if (typeof local.rows === 'string') own.gridTemplateRows = local.rows
    if (
      typeof local.gap === 'number' ||
      (typeof local.gap === 'string' && !GAP_SIZES.some((size) => size === local.gap))
    )
      own.gap = local.gap
    if (typeof local.columnGap === 'number' || typeof local.columnGap === 'string')
      own.columnGap = local.columnGap
    if (typeof local.rowGap === 'number' || typeof local.rowGap === 'string')
      own.rowGap = local.rowGap
    return { ...local.style, ...own }
  }

  return (
    <div
      class={gridClasses()}
      style={toStyleProps(gridStyle())}
      data-testid={local.testId}
      {...reactDomProps(rest)}
    >
      {local.children}
    </div>
  )
}, 'Grid')

/**
 * Renders the Spacer component.
 * @param props - The component props.
 * @returns The rendered component element.
 */
export const Spacer = withDisplayName<WithRef<SpacerProps, HTMLDivElement>>((props) => {
  const [local, rest] = splitProps(props, ['size', 'horizontal', 'className', 'style', 'testId'])

  const cm = getClassMap()
  const size = (): string | number => local.size ?? 'md'

  const namedSize = (): (typeof SPACER_SIZES)[number] | undefined =>
    SPACER_SIZES.find((token) => token === size())

  const spacerClasses = (): string =>
    cm.cn(
      namedSize()
        ? cm.spacer({ size: namedSize(), horizontal: !!local.horizontal })
        : local.horizontal
          ? cm.displayInlineBlock
          : cm.displayBlock,
      local.className,
    )

  const sizeStyle = (): Record<string, string | number> | undefined => {
    const s = size()
    if (typeof s === 'number') {
      return local.horizontal ? { width: s, height: '1px' } : { height: s, width: '1px' }
    }
    if (typeof s === 'string' && !namedSize()) {
      return local.horizontal ? { width: s } : { height: s }
    }
    return undefined
  }

  return (
    <div
      class={spacerClasses()}
      style={toStyleProps({ ...local.style, ...sizeStyle() })}
      data-testid={local.testId}
      {...reactDomProps(rest)}
    />
  )
}, 'Spacer')
