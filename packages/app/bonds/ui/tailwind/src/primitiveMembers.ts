/**
 * The style primitives of the Tailwind class map as the interface's members: one line each
 * over the table, and the same members under a condition.
 *
 * @remarks
 * The members are listed by hand, so the compiler holds them to the interface: a member the
 * interface gains fails to build until it is here, and an argument in the wrong order does
 * not type-check. The spelling of every class stays in the table.
 *
 * @module
 */

import type {
  AnimationEdge,
  Measure,
  NegativeSpacingScale,
  SafeAreaInset,
  SpacingOverrides,
  SpacingProperty,
  SpacingScale,
  StyleCondition,
  UIClassMapPrimitives,
} from '@molecule/app-ui'

import {
  checkSpacing,
  conditionAround,
  type Edge,
  EDGE_TAKES,
  emitPrimitive,
  type PrimitiveName,
  reject,
  rejected,
  writeEdge,
} from './primitives.js'
import { PRIMITIVE_SPECS } from './primitiveSpecs.js'

/** One spacing step in rem, for the style object `sp` returns from several values. */
const STEP_REM: Record<SpacingScale, string> = {
  0: '0px',
  0.5: '0.125rem',
  1: '0.25rem',
  1.5: '0.375rem',
  2: '0.5rem',
  2.5: '0.625rem',
  3: '0.75rem',
  3.5: '0.875rem',
  4: '1rem',
  4.5: '1.125rem',
  5: '1.25rem',
  5.5: '1.375rem',
  6: '1.5rem',
  6.5: '1.625rem',
  7: '1.75rem',
  7.5: '1.875rem',
  8: '2rem',
  8.5: '2.125rem',
  9: '2.25rem',
  9.5: '2.375rem',
  10: '2.5rem',
  10.5: '2.625rem',
  11: '2.75rem',
  11.5: '2.875rem',
  12: '3rem',
  14: '3.5rem',
  16: '4rem',
  20: '5rem',
  24: '6rem',
  28: '7rem',
  32: '8rem',
  36: '9rem',
  40: '10rem',
  44: '11rem',
  48: '12rem',
  52: '13rem',
  56: '14rem',
  60: '15rem',
  64: '16rem',
  72: '18rem',
  80: '20rem',
  96: '24rem',
}
const SPACING_CSS_PROP: Record<string, string> = {
  pt: 'paddingTop',
  pb: 'paddingBottom',
  pl: 'paddingLeft',
  pr: 'paddingRight',
  mt: 'marginTop',
  mb: 'marginBottom',
  ml: 'marginLeft',
  mr: 'marginRight',
  ms: 'marginInlineStart',
  me: 'marginInlineEnd',
}
type MarginProperty = 'm' | 'mx' | 'my' | 'mt' | 'mb' | 'ml' | 'mr' | 'ms' | 'me'

/**
 * `sp` with a condition in front of each class. The style object `sp` returns from several
 * values has no class to put a condition in front of, and comes back as it is.
 */
function spUnder(prefix: string): UIClassMapPrimitives['sp'] {
  function sp(property: SpacingProperty, scale: SpacingScale | Measure | SafeAreaInset): string
  function sp(
    property: MarginProperty,
    scale: SpacingScale | NegativeSpacingScale | Measure | SafeAreaInset | 'auto',
  ): string
  function sp(overrides: SpacingOverrides): Record<string, string>
  /**
   * The class for a property and a step, or the style object for several values.
   *
   * @param propertyOrOverrides - A property name, or several values.
   * @param scale - The spacing step, for a property name.
   * @returns The class, or the style object.
   */
  function sp(
    propertyOrOverrides: SpacingProperty | SpacingOverrides,
    scale?: SpacingScale | NegativeSpacingScale | Measure | SafeAreaInset | 'auto',
  ): string | Record<string, string> {
    if (typeof propertyOrOverrides !== 'string') return spStyle(propertyOrOverrides)
    checkSpacing(propertyOrOverrides, scale ?? 0)
    if (scale === 'auto') return `${prefix}${propertyOrOverrides}-auto`
    if (typeof scale === 'object') {
      // The room the system keeps clear at an edge, as the web reads it where the element sits.
      if ('safeArea' in scale)
        return `${prefix}${propertyOrOverrides}-[env(safe-area-inset-${scale.safeArea})]`
      const [unit] = Object.keys(scale)
      const amount = unit === undefined ? 0 : scale[unit as keyof Measure]
      // A minus stays inside the brackets, and no second one goes in front.
      return `${prefix}${propertyOrOverrides}-[${amount}${unit}]`
    }
    const step = scale ?? 0
    return `${prefix}${step < 0 ? '-' : ''}${propertyOrOverrides}-${Math.abs(step)}`
  }
  return sp
}

/** The style object for several spacing values: more specific sides override less specific ones. */
function spStyle(overrides: SpacingOverrides): Record<string, string> {
  type Side = 'pt' | 'pb' | 'pl' | 'pr' | 'mt' | 'mb' | 'ml' | 'mr' | 'ms' | 'me'
  const sides: Partial<Record<Side, SpacingScale | NegativeSpacingScale>> = {}
  const { p, px, py, pt, pb, pl, pr, m, mx, my, mt, mb, ml, mr, ms, me } = overrides
  // A side (`pr`) over a pair (`px`) over all of them (`p`), so the pairs and the whole come first.
  if (p !== undefined) sides.pt = sides.pb = sides.pl = sides.pr = p
  if (px !== undefined) sides.pl = sides.pr = px
  if (py !== undefined) sides.pt = sides.pb = py
  if (pt !== undefined) sides.pt = pt
  if (pb !== undefined) sides.pb = pb
  if (pl !== undefined) sides.pl = pl
  if (pr !== undefined) sides.pr = pr
  if (m !== undefined) sides.mt = sides.mb = sides.ml = sides.mr = m
  if (mx !== undefined) sides.ml = sides.mr = mx
  if (my !== undefined) sides.mt = sides.mb = my
  if (mt !== undefined) sides.mt = mt
  if (mb !== undefined) sides.mb = mb
  if (ml !== undefined) sides.ml = ml
  if (mr !== undefined) sides.mr = mr
  // A margin of a logical side is a side of its own, as the text's direction reads it.
  if (ms !== undefined) sides.ms = ms
  if (me !== undefined) sides.me = me
  const result: Record<string, string> = {}
  for (const [side, scale] of Object.entries(sides) as [
    Side,
    SpacingScale | NegativeSpacingScale,
  ][]) {
    const rem = STEP_REM[Math.abs(scale) as SpacingScale]
    if (rem) result[SPACING_CSS_PROP[side]] = scale < 0 ? `-${rem}` : rem
  }
  return result
}

/** The primitives written by hand, which a condition is put in front of. */
export interface HandWrittenPrimitives {
  stack(scale: SpacingScale): string
  hiddenBelow(breakpoint: 'sm' | 'md' | 'lg' | 'xl'): string
  hiddenFrom(breakpoint: 'sm' | 'md' | 'lg' | 'xl'): string
}

/**
 * The classes that leave a scrolling element without a scrollbar: the one CSS has for every
 * browser, and the one the browsers of WebKit and Blink keep beside it.
 */
const HIDE_SCROLLBAR = '[scrollbar-width:none] [&::-webkit-scrollbar]:hidden'

/**
 * The classes of an element entering or leaving by an edge, each one under the condition. A class
 * for an edge the member does not take gets no rule, so a development build says so.
 */
function edgeClasses(
  edge: Edge,
  value: AnimationEdge | undefined,
  every: (classes: string) => string,
): string {
  const written = writeEdge(edge, value)
  if (written !== null) return every(written)
  // As `reject` says: nothing outside a development build.
  return reject(edge, value === undefined ? [] : [value], 0, EDGE_TAKES)
}

/**
 * Builds the primitives for a class map.
 *
 * @param hand - The members whose classes are written out by hand.
 * @returns The primitives with no condition, which `when` narrows to those under one.
 */
export function createPrimitives(hand: HandWrittenPrimitives): UIClassMapPrimitives {
  // One view for each condition: what stands in front of the classes, and whether each wins.
  const views = new Map<string, UIClassMapPrimitives>()
  const under = (prefix: string, important: boolean): UIClassMapPrimitives => {
    const cached = views.get(`${prefix}\u0000${important}`)
    if (cached) return cached
    const suffix = important ? '!' : ''
    const emit = (method: PrimitiveName, ...args: unknown[]): string => {
      const written = emitPrimitive(PRIMITIVE_SPECS[method], args)
      // A class for an argument the member does not take gets no rule, so a development build says so.
      return written === null ? rejected(method, args) : prefix + written + suffix
    }
    // Several classes, each one under the condition.
    const every = (classes: string): string =>
      classes.replace(/\S+/g, (className) => prefix + className + suffix)
    const view: UIClassMapPrimitives = {
      when: (condition: StyleCondition) => {
        const around = conditionAround(condition)
        return under(prefix + around.prefix, important || around.important)
      },
      sp: spUnder(prefix),
      // The stack is several classes, and each one goes under the condition.
      stack: (scale) => every(hand.stack(scale)),
      hiddenBelow: (breakpoint) => every(hand.hiddenBelow(breakpoint)),
      hiddenFrom: (breakpoint) => every(hand.hiddenFrom(breakpoint)),
      // No scrollbar is drawn on a scrolling element, while it still scrolls.
      hideScrollbar: every(HIDE_SCROLLBAR),

      // ---- Colour ----

      textColor: (color, alpha) => emit('textColor', color, alpha),
      bgColor: (color, alpha) => emit('bgColor', color, alpha),
      borderColor: (color, side, alpha) => emit('borderColor', color, side, alpha),
      ringColor: (color, alpha) => emit('ringColor', color, alpha),
      ringOffsetColor: (color) => emit('ringOffsetColor', color),
      outlineColor: (color, alpha) => emit('outlineColor', color, alpha),
      shadowColor: (color, alpha) => emit('shadowColor', color, alpha),
      dividerColor: (color, alpha) => emit('dividerColor', color, alpha),
      decorationColor: (color, alpha) => emit('decorationColor', color, alpha),
      accentColor: (color) => emit('accentColor', color),
      caretColor: (color) => emit('caretColor', color),
      fillColor: (color) => emit('fillColor', color),
      fillNone: emit('fillNone'),
      strokeColor: (color, alpha) => emit('strokeColor', color, alpha),
      strokeWidth: (width) => emit('strokeWidth', width),
      gradientFrom: (color, alpha) => emit('gradientFrom', color, alpha),
      gradientVia: (color, alpha) => emit('gradientVia', color, alpha),
      gradientTo: (color, alpha) => emit('gradientTo', color, alpha),
      bgPosition: (value) => emit('bgPosition', value),

      // ---- Layout ----

      display: (value) => emit('display', value),
      displayBlock: emit('displayBlock'),
      displayInlineBlock: emit('displayInlineBlock'),
      displayContents: emit('displayContents'),
      flexDirection: (value) => emit('flexDirection', value),
      flexWrap: (value) => emit('flexWrap', value),
      alignItems: (value) => emit('alignItems', value),
      justifyContent: (value) => emit('justifyContent', value),
      alignSelf: (value) => emit('alignSelf', value),
      flexFactor: (value) => emit('flexFactor', value),
      flexShrink: (value) => emit('flexShrink', value),
      flexGrow: (value) => emit('flexGrow', value),
      gap: (scale) => emit('gap', scale),
      rowGap: (scale) => emit('rowGap', scale),
      columnGap: (scale) => emit('columnGap', scale),
      spaceBetween: (scale, axis) => emit('spaceBetween', scale, axis),
      gridColumns: (columns) => emit('gridColumns', columns),
      gridRows: (rows) => emit('gridRows', rows),
      gridTemplate: (tracks, axis) => emit('gridTemplate', tracks, axis),
      gridAutoTracks: (size, axis) => emit('gridAutoTracks', size, axis),
      tableBorders: (value) => emit('tableBorders', value),
      borderSpacing: (value) => emit('borderSpacing', value),
      snapType: (axis) => emit('snapType', axis),
      snapAlign: (edge) => emit('snapAlign', edge),
      snapStrictness: (value) => emit('snapStrictness', value),
      columnSpan: (columns) => emit('columnSpan', columns),
      rowSpan: (rows) => emit('rowSpan', rows),
      columnStart: (column) => emit('columnStart', column),
      columnEnd: (column) => emit('columnEnd', column),
      order: (value) => emit('order', value),
      placeItems: (value) => emit('placeItems', value),
      justifyItems: (value) => emit('justifyItems', value),
      justifySelf: (value) => emit('justifySelf', value),
      boxSizing: (value) => emit('boxSizing', value),
      visibility: (value) => emit('visibility', value),
      scrollBehavior: (value) => emit('scrollBehavior', value),
      mxAuto: emit('mxAuto'),

      // ---- Size ----

      w: (value) => emit('w', value),
      h: (value) => emit('h', value),
      minW: (value) => emit('minW', value),
      minH: (value) => emit('minH', value),
      maxW: (value) => emit('maxW', value),
      maxH: (value) => emit('maxH', value),
      flexBasis: (value) => emit('flexBasis', value),
      aspectRatio: (value) => emit('aspectRatio', value),
      shrink0: emit('shrink0'),

      // ---- Position ----

      position: (value) => emit('position', value),
      offset: (side, value) => emit('offset', side, value),
      inset: (value, axis) => emit('inset', value, axis),
      zIndex: (value) => emit('zIndex', value),
      inset0: emit('inset0'),
      scrollMargin: (scale, side) => emit('scrollMargin', scale, side),

      // ---- Typography ----

      textSize: (size) => emit('textSize', size),
      fontWeight: (weight) => emit('fontWeight', weight),
      fontFamily: (family) => emit('fontFamily', family),
      letterSpacing: (value) => emit('letterSpacing', value),
      lineHeight: (value) => emit('lineHeight', value),
      textAlign: (value) => emit('textAlign', value),
      textTransform: (value) => emit('textTransform', value),
      textDecoration: (value) => emit('textDecoration', value),
      underlineOffset: (value) => emit('underlineOffset', value),
      decorationThickness: (value) => emit('decorationThickness', value),
      whiteSpace: (value) => emit('whiteSpace', value),
      wordBreak: (value) => emit('wordBreak', value),
      lineClamp: (lines) => emit('lineClamp', lines),
      textTruncate: emit('textTruncate'),
      tabularNumbers: emit('tabularNumbers'),
      antialiased: emit('antialiased'),
      verticalAlign: (value) => emit('verticalAlign', value),
      notItalic: emit('notItalic'),
      textWrap: (value) => emit('textWrap', value),
      content: (text) => emit('content', text),

      // ---- Surfaces ----

      cornerRadius: (value, corners) => emit('cornerRadius', value, corners),
      cornerRadii: (radii) => emit('cornerRadii', radii),
      roundedFull: emit('roundedFull'),
      borderWidth: (width, side) => emit('borderWidth', width, side),
      borderStyle: (value) => emit('borderStyle', value),
      divider: (axis, width) => emit('divider', axis, width),
      shadow: (value) => emit('shadow', value),
      dropShadow: (value) => emit('dropShadow', value),
      ring: (width) => emit('ring', width),
      ringInset: emit('ringInset'),
      ringOffset: (width) => emit('ringOffset', width),
      outline: (value) => emit('outline', value),
      outlineStyle: (value) => emit('outlineStyle', value),
      outlineOffset: (width) => emit('outlineOffset', width),
      opacity: (percent) => emit('opacity', percent),
      mixBlend: (value) => emit('mixBlend', value),
      isolate: emit('isolate'),
      overflow: (value, axis) => emit('overflow', value, axis),

      // ---- Background ----

      gradientDirection: (value) => emit('gradientDirection', value),
      bgClip: (value) => emit('bgClip', value),
      bgSize: (value) => emit('bgSize', value),
      bgRepeat: (value) => emit('bgRepeat', value),
      bgAttachment: (value) => emit('bgAttachment', value),
      bgGradient: (gradient) => emit('bgGradient', gradient),
      bgImage: (url) => emit('bgImage', url),
      // A style of the app's own is its name, under a condition like any class.
      appStyle: (name) => prefix + name + suffix,

      // ---- Effects ----

      blur: (value) => emit('blur', value),
      backdropBlur: (value) => emit('backdropBlur', value),
      brightness: (percent) => emit('brightness', percent),
      grayscale: (percent) => emit('grayscale', percent),
      invert: emit('invert'),

      // ---- Motion ----

      transition: (value) => emit('transition', value),
      duration: (milliseconds) => emit('duration', milliseconds),
      ease: (value) => emit('ease', value),
      animation: (value) => emit('animation', value),
      enter: (edge) => edgeClasses('enter', edge, every),
      exit: (edge) => edgeClasses('exit', edge, every),
      scale: (value) => emit('scale', value),
      rotate: (degrees) => emit('rotate', degrees),
      rotateX: (degrees) => emit('rotateX', degrees),
      rotateY: (degrees) => emit('rotateY', degrees),
      skewX: (degrees) => emit('skewX', degrees),
      skewY: (degrees) => emit('skewY', degrees),
      preserve3d: emit('preserve3d'),
      translateX: (value) => emit('translateX', value),
      translateY: (value) => emit('translateY', value),
      transformOrigin: (value) => emit('transformOrigin', value),

      // ---- Interaction and media ----

      cursor: (value) => emit('cursor', value),
      cursorPointer: emit('cursorPointer'),
      pointerEvents: (value) => emit('pointerEvents', value),
      pointerEventsAuto: emit('pointerEventsAuto'),
      userSelect: (value) => emit('userSelect', value),
      touchAction: (value) => emit('touchAction', value),
      resize: (value) => emit('resize', value),
      appearance: emit('appearance'),
      objectFit: (value) => emit('objectFit', value),
      objectCover: emit('objectCover'),
      objectPosition: (value) => emit('objectPosition', value),
      listStyle: (value) => emit('listStyle', value),
    }
    views.set(`${prefix}\u0000${important}`, view)
    return view
  }
  return under('', false)
}
