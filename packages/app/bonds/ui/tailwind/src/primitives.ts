/**
 * The style primitives of the Tailwind class map: the table of {@link PRIMITIVE_SPECS} as
 * functions, and the same functions under a condition.
 *
 * @remarks
 * `emitPrimitive` writes typed values into a class and `parsePrimitive` reads a class back
 * into the call that emits it, so a class moved into a ClassMap call can be checked to come
 * out identical. A condition is written in front of the class, in the order its keys are
 * given.
 *
 * @module
 */

import type { ElementState, Measure, SafeAreaInset, StyleCondition } from '@molecule/app-ui'

import {
  type ArgSpec,
  COLOR_NAMES,
  CONDITION_VALUES,
  FRACTIONS,
  MARGIN_PROPERTIES,
  type OptionalArg,
  PADDING_PROPERTIES,
  PALETTE_SAMPLE,
  PRIMITIVE_SPECS,
  type PrimitiveSpec,
  SPACING_STEPS,
  THEME_COLORS,
} from './primitiveSpecs.js'

/** A member the table provides. */
export type PrimitiveName = keyof typeof PRIMITIVE_SPECS

/** The colours the table reads by name; a caller may know of more, which it passes along. */
const COLOR_SET = new Set<string>(COLOR_NAMES)

/** Not a value of the kind that was asked for. */
export const INVALID = Symbol('invalid')

/** The most columns, rows or lines a count names: a grid of more is not one a class lists. */
export const MOST_COUNT = 12

/**
 * Whether the bundler calls this a development build. Vite fills `import.meta.env.DEV` in; a
 * bundler without it leaves the property out, and nothing is checked.
 */
/** Read when a check needs it, so a test can switch it. */
const isDevelopment = (): boolean => {
  try {
    if (typeof process !== 'undefined' && process.env && 'DEV' in process.env) {
      const val: unknown = process.env.DEV
      return val !== false && val !== 'false' && val !== '' && val !== '0' && val !== undefined
    }
    // Access `import.meta.env.DEV` directly (without aliasing `import.meta` or `?.` on `env`)
    // so Vite 8's SSR module runner recognizes the static property access instead of throwing.
    return (
      (import.meta as ImportMeta & { readonly env: { readonly DEV?: boolean } }).env.DEV === true
    )
  } catch (_error) {
    // Plain Node (outside Vite) has no `import.meta.env`.
    return false
  }
}

const isOptional = (spec: ArgSpec): spec is OptionalArg =>
  'optional' in spec && spec.optional === true

/** A written value: its text after any minus, and whether that minus goes in front of the class. */
interface Written {
  readonly text: string
  readonly negative: boolean
}

const UNITS = { px: 'px', rem: 'rem', em: 'em', percent: '%', vh: 'vh', vw: 'vw' } as const
type Unit = keyof typeof UNITS
/** The corners of an element, in the order a class writes their roundness: round from top left. */
const CORNERS = ['top-left', 'top-right', 'bottom-right', 'bottom-left'] as const
const LENGTH_UNIT = /^\[(-?\d+(?:\.\d+)?)(px|rem|em|%|vh|vw)\]$/
const NUMBER = /^-?\d+(?:\.\d+)?$/

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Whether a bare number is a value of this argument. It is a spacing step, unless the class takes
 * any number (a width may be 13 steps).
 */
/** Whether a value in brackets is still accepted here, where a type of the interface has it. */
const takesBrackets = (spec: ArgSpec): boolean => spec.kind === 'length' && spec.brackets === true

/** Whether a bare number is a value of this argument: a spacing step, or any number where the class takes one. */
function isStep(spec: ArgSpec, text: string): boolean {
  return spec.kind === 'length' && spec.anyNumber === true
    ? /^\d+(?:\.\d+)?$/.test(text)
    : SPACING_STEPS.has(text)
}

/** Writes a length: a spacing step, a fraction, a keyword, or a number with its unit. */
function writeLength(spec: ArgSpec, value: unknown, keywords: readonly string[]): Written | null {
  const signed = spec.kind === 'signedLength'
  if (typeof value === 'number') {
    const text = String(Math.abs(value))
    if (!isStep(spec, text) || (value < 0 && !signed)) return null
    return { text, negative: value < 0 }
  }
  if (typeof value === 'string') {
    // A value written in brackets, which the width and height types still accept, is written as given.
    if (takesBrackets(spec) && value.startsWith('[') && value.endsWith(']')) {
      return { text: value, negative: false }
    }
    const negative = value.startsWith('-')
    const bare = negative ? value.slice(1) : value
    if (negative && !signed) return null
    // A length that may point the other way also takes the whole of the parent, either way.
    if (FRACTIONS.has(bare) || (signed && bare === 'full')) return { text: bare, negative }
    if (!negative && keywords.includes(value)) return { text: value, negative: false }
    return null
  }
  if (isRecord(value)) {
    const [unit] = Object.keys(value)
    if (!unit || !(unit in UNITS)) return null
    const amount = value[unit]
    if (typeof amount !== 'number' || !Number.isFinite(amount)) return null
    // A minus stays inside the brackets: `left-[-10%]`, never `-left-[10%]`.
    return { text: `[${amount}${UNITS[unit as Unit]}]`, negative: false }
  }
  return null
}

/** Reads a length back into what `writeLength` accepts for it. */
function readLength(spec: ArgSpec, text: string, keywords: readonly string[]): unknown {
  const signed = spec.kind === 'signedLength'
  let negative = false
  let bare = text
  if (bare.startsWith('-')) {
    if (!signed) return INVALID
    negative = true
    bare = bare.slice(1)
  }
  if (isStep(spec, bare)) return negative ? -Number(bare) : Number(bare)
  if (FRACTIONS.has(bare)) return negative ? `-${bare}` : bare
  if (signed && bare === 'full') return negative ? '-full' : 'full'
  if (keywords.includes(bare)) return bare
  const bracket = text.match(LENGTH_UNIT)
  if (!bracket) {
    // Any other value in brackets is given back as it is, where a type still has it.
    return takesBrackets(spec) && text.startsWith('[') && text.endsWith(']') ? text : INVALID
  }
  const unit = (Object.entries(UNITS) as [Unit, string][]).find(
    ([, suffix]) => suffix === bracket[2],
  )
  return unit ? { [unit[0]]: Number(bracket[1]) } : INVALID
}

/** A colour an app adds: a name spelled as the theme's are, known to the app alone. */
const COLOR_NAME = /^[a-z][a-z0-9-]*$/
/** The name of a CSS variable a colour is read from. */
const CSS_VARIABLE = /^--[\w-]+$/
/** A class that reads its colour from a CSS variable: `bg-[var(--chart-color)]`, with or without the type hint, and with the colour shown where the variable names nothing (`text-[var(--color-on-warning,#2a1c00)]`). */
const CSS_VARIABLE_CLASS = /^\[(?:color:)?var\((--[\w-]+)(?:,([^\]]+))?\)\]$/

/** Whether a value is a colour read from a CSS variable. */
function colorVariableOf(value: unknown): string | undefined {
  return typeof value === 'object' &&
    value !== null &&
    'var' in value &&
    typeof value.var === 'string' &&
    CSS_VARIABLE.test(value.var)
    ? value.var
    : undefined
}

/** The sizes of a track that are one word: sized by what it holds, or by what there is room for. */
const TRACK_WORDS = new Set(['auto', 'min-content', 'max-content'])

/**
 * A grid track as the class writes it: `auto`, a share of the free room (`1.5fr`), a number with
 * its unit (`320px`, `30%`), the least and most it may take (`minmax(0,1fr)`); `null` for anything
 * else.
 */
function writeTrack(track: unknown): string | null {
  if (typeof track === 'string') return TRACK_WORDS.has(track) ? track : null
  if (!isRecord(track)) return null
  if ('min' in track || 'max' in track) {
    const min = writeTrackBound(track.min)
    const max = writeTrackBound(track.max)
    return min !== null && max !== null ? `minmax(${min},${max})` : null
  }
  const [key] = Object.keys(track)
  const amount = key === undefined ? undefined : track[key]
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null
  if (key === 'fr') return `${amount}fr`
  return key !== undefined && key in UNITS ? `${amount}${UNITS[key as Unit]}` : null
}

/**
 * The least or the most a track may take, as the class writes it: nothing (`0`), so that the
 * track may shrink below what it holds.
 */
function writeTrackBound(bound: unknown): string | null {
  if (typeof bound === 'number') return bound === 0 ? '0' : null
  if (bound === 'auto' || bound === 'min-content' || bound === 'max-content') return bound
  return writeTrack(bound)
}

/** A grid track as the class writes it inside a template: `1.5fr`, `320px`, `30%`, `auto`. */
const TRACK = /^(-?\d+(?:\.\d+)?)(fr|%|px|rem|em)$/

/**
 * A grid track as the class writes it, read back into what {@link writeTrack} takes: in
 * brackets when it stands alone; else {@link INVALID}.
 */
function readTrack(text: string): unknown {
  const inner = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text
  const range = inner.match(/^minmax\(([^,]+),([^,]+)\)$/)
  if (range) {
    const min = readTrackBound(range[1])
    const max = readTrackBound(range[2])
    return min === INVALID || max === INVALID ? INVALID : { min, max }
  }
  if (TRACK_WORDS.has(inner)) return inner
  const track = inner.match(TRACK)
  if (!track) return INVALID
  if (track[2] === 'fr') return { fr: Number(track[1]) }
  const unit = (Object.entries(UNITS) as [Unit, string][]).find(([, suffix]) => suffix === track[2])
  return unit ? { [unit[0]]: Number(track[1]) } : INVALID
}

/** The least or the most a track may take, read back into what {@link writeTrackBound} takes. */
function readTrackBound(text: string): unknown {
  return text === '0' ? 0 : readTrack(text)
}

/** A name the theme writes a family after (`font-handwriting`). */
const FAMILY_NAME = /^[a-z][a-z0-9-]*$/

/**
 * What a workspace declares beside the theme, as `src/app-colors.d.ts`, `src/app-fonts.d.ts` and
 * `src/app-styles.d.ts` declare them for the type checker: {@link appNamesIn} reads them.
 */
export interface AppNames {
  readonly colours?: ReadonlySet<string>
  readonly fonts?: ReadonlySet<string>
  readonly styles?: ReadonlySet<string>
}

/** The colours that are the same in any theme, written as they are named. */
const SAME_COLOURS: readonly string[] = ['black', 'white', 'transparent', 'current', 'inherit']

/**
 * A CSS variable's fallback colour as the class writes it: a hex number and the colours that are
 * the same in any theme as they are named, any other by the theme's variable for it; `null` for a
 * value that is no colour.
 */
function fallbackColorText(color: unknown): string | null | undefined {
  if (color === undefined) return undefined
  if (typeof color !== 'string') return null
  if (color.startsWith('#')) return color
  if (SAME_COLOURS.includes(color)) return color
  return COLOR_NAME.test(color) ? `var(--color-${color})` : null
}

/**
 * A colour a shadow or a gradient stop takes, as the class writes it: as red, green and blue, a
 * hex number, the colours that are the same in any theme, or the theme's variable for one of its
 * roles or for a colour the app adds; and a variable read where the element sits.
 */
function writeEffectColor(color: unknown): string | null {
  if (typeof color === 'string')
    return color.startsWith('#')
      ? color
      : SAME_COLOURS.includes(color)
        ? color
        : // A colour the app adds is known to the app alone, spelled as the theme's are.
          COLOR_NAME.test(color)
          ? `var(--color-${color})`
          : null
  if (!isRecord(color)) return null
  if ('var' in color) {
    if (typeof color.var !== 'string' || !CSS_VARIABLE.test(color.var)) return null
    const fallback = fallbackColorText(color.fallback)
    return fallback === null
      ? null
      : `var(${color.var}${fallback === undefined ? '' : `,${fallback}`})`
  }
  if ('rgb' in color && Array.isArray(color.rgb)) {
    const [red, green, blue] = color.rgb
    if (![red, green, blue].every((share) => typeof share === 'number' && Number.isFinite(share)))
      return null
    return typeof color.alpha === 'number' && Number.isFinite(color.alpha)
      ? `rgba(${red},${green},${blue},${color.alpha})`
      : `rgb(${red},${green},${blue})`
  }
  return null
}

/** A colour written by its name, a hex number or the theme's variable for it, read back as the call gives it. */
function readNamedColor(text: string, app?: AppNames): unknown {
  if (SAME_COLOURS.includes(text)) return text
  if (/^#[\da-fA-F]{3,8}$/.test(text)) return text
  const variable = text.match(/^var\(\s*(--[\w-]+)\s*\)$/)
  if (!variable) return INVALID
  // The theme's variable for one of its roles, or for a colour the app adds, names that colour; any other is read as it is.
  const name = variable[1].replace(/^--color-/, '')
  return name !== variable[1] &&
    ((THEME_COLORS as readonly string[]).includes(name) || app?.colours?.has(name) === true)
    ? name
    : { var: variable[1] }
}

/** The same colour, read back into what {@link writeEffectColor} takes; else {@link INVALID}. */
function readEffectColor(text: string, app?: AppNames): unknown {
  const written = text.trim()
  const named = readNamedColor(written, app)
  if (named !== INVALID) return named
  // As commas or as spaces between the numbers, as a class writes its underscores.
  const rgb = written.match(
    /^rgba?\(\s*(\d+)\s*[, ]\s*(\d+)\s*[, ]\s*(\d+)\s*(?:[, ]\s*([\d.]+)\s*)?\)$/,
  )
  if (rgb) {
    const color: { rgb: [number, number, number]; alpha?: number } = {
      rgb: [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])],
    }
    if (rgb[4] !== undefined) color.alpha = Number(rgb[4])
    return color
  }
  // A variable with the colour shown where it names nothing: `var(--chart-color,#1a1a2e)`.
  const withFallback = written.match(/^var\(\s*(--[\w-]+)\s*,\s*(.+?)\s*\)$/)
  if (!withFallback) return INVALID
  const fallback = readNamedColor(withFallback[2], app)
  return fallback === INVALID ? INVALID : { var: withFallback[1], fallback }
}

/** A shadow's length as the class writes it: a number of pixels, and nothing for zero. */
const writePx = (value: unknown): string | null | undefined =>
  value === undefined
    ? undefined
    : typeof value === 'number' && Number.isFinite(value)
      ? value === 0
        ? '0'
        : `${value}px`
      : null

/**
 * One shadow as the class writes it inside `shadow-[…]`: `0_12px_40px_rgba(15,15,35,0.06)`.
 *
 * @remarks
 * The two offsets are always written, as zero when left out. A colour at a share of a whole is
 * the colour mixed towards transparent, as the build writes a share of a colour.
 */
function writeShadowLayer(shadow: unknown): string | null {
  if (!isRecord(shadow)) return null
  const x = writePx(shadow.x)
  const y = writePx(shadow.y)
  const blur = writePx(shadow.blur)
  const spread = writePx(shadow.spread)
  if (x === null || y === null || blur === null || spread === null) return null
  // A spread without a blur before it is no shadow the class can write.
  if (spread !== undefined && blur === undefined) return null
  const parts: string[] = []
  if (shadow.inset === true) parts.push('inset')
  parts.push(`${x ?? '0'}_${y ?? '0'}`)
  if (blur !== undefined) parts.push(blur)
  if (spread !== undefined) parts.push(spread)
  if (shadow.color !== undefined) {
    const color = writeEffectColor(shadow.color)
    if (color === null) return null
    if (shadow.alpha === undefined) parts.push(color)
    else {
      if (!isAlpha(shadow.alpha)) return null
      parts.push(`color-mix(in_srgb,${color}_${shadow.alpha}%,transparent)`)
    }
  } else if (shadow.alpha !== undefined) return null
  return parts.join('_')
}

/** A number of pixels, or zero with no unit; else {@link INVALID}. */
const readPx = (text: string): number | typeof INVALID =>
  /^-?\d+(?:\.\d+)?(?:px)?$/.test(text) ? Number(text.replace(/px$/, '')) : INVALID

/** A colour mixed towards transparent, as a class writes it: the colour, and its share of a whole. */
const MIX_TOWARDS_TRANSPARENT = /^color-mix\(in [\w-]+,\s*(.*?) (\d+(?:\.\d+)?)%,\s*transparent\)$/

/**
 * One shadow as the class writes it, read back into what {@link writeShadowLayer} takes: the two
 * offsets always, the blur and the spread when the class has them, the colour when it names one.
 */
function readShadowLayer(text: string, app?: AppNames): unknown {
  const parts = text.split('_')
  const inset = parts[0] === 'inset'
  if (inset) parts.shift()
  const lengths: number[] = []
  while (lengths.length < 4) {
    const length = readPx(parts[0])
    if (length === INVALID) break
    lengths.push(length)
    parts.shift()
  }
  if (lengths.length < 2) return INVALID
  const [x, y, blur, spread] = lengths
  const layer: Record<string, unknown> = {}
  if (inset) layer.inset = true
  layer.x = x
  layer.y = y
  if (blur !== undefined) layer.blur = blur
  if (spread !== undefined) layer.spread = spread
  // The underscores inside the colour are the spaces of the colour's own text.
  const colorText = parts.join(' ')
  if (colorText !== '') {
    const mix = colorText.match(MIX_TOWARDS_TRANSPARENT)
    const color = readEffectColor(mix ? mix[1] : colorText, app)
    if (color === INVALID) return INVALID
    layer.color = color
    if (mix) {
      if (!/^\d+$/.test(mix[2])) return INVALID
      layer.alpha = Number(mix[2])
    }
  }
  return layer
}

/**
 * A list's text split where a top-level comma separates two items, not two numbers of one colour:
 * the stops of a gradient, or the shadows of one `shadow-[…]`.
 */
function splitTopLevel(text: string): string[] {
  const items: string[] = []
  let depth = 0
  let at = 0
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '(') depth++
    else if (char === ')') depth--
    else if (char === ',' && depth === 0) {
      items.push(text.slice(at, index))
      at = index + 1
    }
  }
  items.push(text.slice(at))
  return items
}

/** The space the web mixes a gradient stop's colour towards transparent in. */
const STOP_MIX_SPACE = 'oklab'

/** A stop's colour mixed towards transparent, as a class writes it: the colour, and its share of a whole. */
const STOP_TOWARDS_TRANSPARENT = /^color-mix\(in [\w-]+,\s*(.*?) (\d+(?:\.\d+)?)%,\s*transparent\)$/

/**
 * A gradient along a line as the class writes it: `linear-gradient(135deg,#667eea_0%,#764ba2_100%)`,
 * by its angle or by the side it runs to.
 */
function writeGradient(gradient: unknown): string | null {
  if (!isRecord(gradient) || !Array.isArray(gradient.stops) || !gradient.stops.length) return null
  const { angle, to } = gradient
  let line: string | null = null
  if (typeof angle === 'number' && Number.isFinite(angle)) line = `${angle}deg`
  // The spaces of the gradient's own text are underscores inside a class.
  else if (typeof to === 'string' && GRADING_SIDE.test(to)) line = `to_${to.replaceAll('-', '_')}`
  if (line === null) return null
  const stops = gradient.stops.map((stop: unknown) => {
    if (!isRecord(stop)) return null
    const color = writeEffectColor(stop.color)
    if (color === null) return null
    const shown =
      stop.alpha === undefined
        ? color
        : isAlpha(stop.alpha)
          ? `color-mix(in_${STOP_MIX_SPACE},${color}_${stop.alpha}%,transparent)`
          : null
    if (shown === null) return null
    return typeof stop.at === 'number' && Number.isFinite(stop.at) ? `${shown}_${stop.at}%` : shown
  })
  if (stops.some((stop) => stop === null)) return null
  return `linear-gradient(${line},${stops.join(',')})`
}

/** The same gradient, read back into what {@link writeGradient} takes; else {@link INVALID}. */
function readGradient(text: string, app?: AppNames): unknown {
  // With the type written out (`[image:linear-gradient(…)]`) or left to the build to see.
  const outer = text.match(/^\[(?:image:)?linear-gradient\((.+)\)\]$/)
  if (!outer) return INVALID
  // The underscores inside the class are the spaces of the gradient's own text.
  const [line, ...rest] = splitTopLevel(outer[1].replaceAll('_', ' ')).map((part) => part.trim())
  let gradient: { angle: number } | { to: string }
  const degrees = line.match(/^(-?\d+(?:\.\d+)?)deg$/)
  if (degrees) gradient = { angle: Number(degrees[1]) }
  else {
    // `to`, then the side the line runs to, or the two it runs between (`to bottom right`).
    const side = line.match(/^to (?<sides>[a-z ]+)$/)
    const sides = side?.groups?.sides.split(/\s+/) ?? []
    const to = sides.join('-')
    if (!side || !GRADING_SIDE.test(to)) return INVALID
    gradient = { to }
  }
  if (!rest.length) return INVALID
  const stops = rest.map((stop) => {
    const at = stop.match(/^(.*) (-?\d+(?:\.\d+)?)%$/)
    const written = (at ? at[1] : stop).match(STOP_TOWARDS_TRANSPARENT)
    const color = readEffectColor(written ? written[1] : at ? at[1] : stop, app)
    if (color === INVALID) return INVALID
    const read: Record<string, unknown> = { color }
    if (written) {
      if (!/^\d+$/.test(written[2])) return INVALID
      read.alpha = Number(written[2])
    }
    if (at) read.at = Number(at[2])
    return read
  })
  if (stops.some((stop) => stop === INVALID)) return INVALID
  return { ...gradient, stops }
}

// ---- An element entering or leaving ----

/** Which way an element crosses the edge of the view: in, or out. */
export type Edge = 'enter' | 'exit'

/**
 * One part of an animation's edge: the key of the argument it stands for, and the class that says
 * it, around its value (`fade-in-0`, `slide-in-from-bottom-full`).
 */
export interface EdgePart {
  readonly key: string
  /** The class before its value. */
  readonly prefix: string
  /** The class after its value. */
  readonly suffix: string
  /** The names the value takes, where it is not a whole percentage. */
  readonly names?: readonly string[]
}

/** The sides an element is a whole element's size away from. */
export const EDGE_SIDES: readonly string[] = ['top', 'bottom', 'left', 'right']

/** The parts of each edge, in the order the class map writes their classes. */
export const EDGE_PARTS: Readonly<Record<Edge, readonly EdgePart[]>> = {
  enter: [
    { key: 'opacity', prefix: 'fade-in-', suffix: '' },
    { key: 'scale', prefix: 'zoom-in-', suffix: '' },
    { key: 'side', prefix: 'slide-in-from-', suffix: '-full', names: EDGE_SIDES },
  ],
  exit: [
    { key: 'opacity', prefix: 'fade-out-', suffix: '' },
    { key: 'scale', prefix: 'zoom-out-', suffix: '' },
    { key: 'side', prefix: 'slide-out-to-', suffix: '-full', names: EDGE_SIDES },
  ],
}

/** The class that runs the animation of an edge. */
export const edgeAnimation = (edge: Edge): string =>
  edge === 'enter' ? 'animate-in' : 'animate-out'

/** What an edge takes, for a message. */
export const EDGE_TAKES = "where the element is as { opacity: 0, scale: 95, side: 'bottom' }"

const isWhole = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100

/**
 * The classes of an element entering or leaving by an edge: the animation, then one class for each
 * part of the edge in the order of {@link EDGE_PARTS}, or the animation alone where none is given.
 *
 * @param edge - Which way the element crosses the edge of the view.
 * @param value - The edge, or `undefined` for the animation alone.
 * @returns The classes, or `null` for a value the edge does not take.
 */
export function writeEdge(edge: Edge, value: unknown): string | null {
  const parts = EDGE_PARTS[edge]
  if (value === undefined) return edgeAnimation(edge)
  if (!isRecord(value)) return null
  // A key the edge has no part for would say nothing.
  if (!Object.keys(value).every((key) => parts.some((part) => part.key === key))) return null
  const classes = [edgeAnimation(edge)]
  for (const part of parts) {
    const given: unknown = value[part.key]
    if (given === undefined) continue
    if (part.names ? typeof given !== 'string' || !part.names.includes(given) : !isWhole(given))
      return null
    classes.push(`${part.prefix}${String(given)}${part.suffix}`)
  }
  return classes.join(' ')
}

/**
 * The classes that stand with the animation of an edge, read into the edge that gives them, its
 * keys in the order of {@link EDGE_PARTS}.
 *
 * @param edge - Which way the element crosses the edge of the view.
 * @param classes - The classes after the animation's own.
 * @returns The edge; an empty object where there is none. `null` where one is not the class of a
 *   part of this edge, or where a part is given twice.
 */
export function readEdge(edge: Edge, classes: readonly string[]): Record<string, unknown> | null {
  const value: Record<string, unknown> = {}
  for (const className of classes) {
    const read = EDGE_PARTS[edge].flatMap((part) => {
      if (!className.startsWith(part.prefix)) return []
      const rest = className.slice(part.prefix.length)
      const given = part.names
        ? part.names.find((name) => `${name}${part.suffix}` === rest)
        : /^\d+$/.test(rest) && Number(rest) <= 100
          ? Number(rest)
          : undefined
      return given === undefined ? [] : [{ part, given }]
    })
    // One class is the class of one part, or of none.
    const [one, ...more] = read
    if (more.length || one === undefined || Object.hasOwn(value, one.part.key)) return null
    value[one.part.key] = one.given
  }
  return Object.fromEntries(
    EDGE_PARTS[edge].flatMap((part) =>
      Object.hasOwn(value, part.key) ? [[part.key, value[part.key]]] : [],
    ),
  )
}

/** The side or corner a gradient line runs to, as {@link GradientSide} names it. */
const GRADING_SIDE = /^(?:(?:top|bottom|left|right)|(?:top|bottom)-(?:right|left))$/

/** A number in brackets, as the class writes it (`[1.5]`, `[12.5%]`, `[320px]`). */
const IN_BRACKETS = /^\[(-?\d+(?:\.\d+)?)(%|px|rem|em|fr)?\]$/

/** A colour written as a hex number, as a class holds it: `text-[#1a1a2e]`. */
const HEX_COLOR = /^#([\da-fA-F]{3,4}|[\da-fA-F]{6}|[\da-fA-F]{8})$/

/**
 * Writes a colour: one the table names, one the app adds, one read from a CSS variable, or one
 * written as a hex number.
 *
 * @param value - The colour.
 * @returns The text the class holds, or `null` for a value that is no colour.
 */
function writeColor(value: unknown): Written | null {
  const variable = colorVariableOf(value)
  if (variable !== undefined) {
    const fallback = fallbackColorText(isRecord(value) ? value.fallback : undefined)
    return fallback === null
      ? null
      : {
          text: `[var(${variable}${fallback === undefined ? '' : `,${fallback}`})]`,
          negative: false,
        }
  }
  // An app's own colour is known to the app alone (`AppColors` declares it to the compiler);
  // any name spelled as the theme's are is written, for a bond to answer with its own class.
  if (typeof value !== 'string') return null
  if (HEX_COLOR.test(value)) return { text: `[${value}]`, negative: false }
  return COLOR_NAME.test(value) ? { text: value, negative: false } : null
}

/** Writes one argument. A `side` is written as its infix text; an `alpha` is not written here. */
function write(spec: ArgSpec, value: unknown): Written | null {
  switch (spec.kind) {
    case 'enum': {
      const key = String(value)
      return Object.hasOwn(spec.options, key) ? { text: spec.options[key], negative: false } : null
    }
    case 'spacing':
    case 'signedSpacing': {
      if (typeof value !== 'number' || !Number.isFinite(value)) return null
      const text = String(Math.abs(value))
      if (!SPACING_STEPS.has(text) || (value < 0 && spec.kind !== 'signedSpacing')) return null
      return { text, negative: value < 0 }
    }
    case 'integer':
    case 'signedInteger': {
      if (typeof value !== 'number' || !Number.isInteger(value)) return null
      if (value < 0 && spec.kind !== 'signedInteger') return null
      return { text: String(Math.abs(value)), negative: value < 0 }
    }
    case 'number':
      // A fraction is written in brackets: the utility's bare numbers are whole (`flex-1`, `flex-[1.5]`).
      return typeof value === 'number' && Number.isFinite(value)
        ? Number.isInteger(value)
          ? { text: String(Math.abs(value)), negative: value < 0 }
          : { text: `[${value}]`, negative: false }
        : null
    case 'percent':
      // As a percentage of a whole: a whole number bare (`opacity-50`), a fraction in brackets
      // (`opacity-[12.5%]`), never as a bare fraction, which the build reads as that percent.
      return typeof value === 'number' && Number.isFinite(value)
        ? Number.isInteger(value)
          ? { text: String(value), negative: false }
          : { text: `[${value}%]`, negative: false }
        : null
    case 'bracket':
      return typeof value === 'number' && Number.isFinite(value)
        ? { text: `[${value}]`, negative: false }
        : null
    case 'fr':
      return isRecord(value) && typeof value.fr === 'number' && Number.isFinite(value.fr)
        ? { text: `${value.fr}fr`, negative: false }
        : null
    case 'track': {
      const track = writeTrack(value)
      // One track of its own is in brackets, unless it is the one word the utility takes bare.
      return track === null
        ? null
        : { text: track === 'auto' ? track : `[${track}]`, negative: false }
    }
    case 'tracks': {
      if (!Array.isArray(value) || !value.length) return null
      const tracks = value.map(writeTrack)
      return tracks.every((track) => track !== null)
        ? { text: `[${tracks.join('_')}]`, negative: false }
        : null
    }
    case 'quoted': {
      // The text as it is, in brackets and in quotes; a quote inside is escaped the way the class escapes it.
      if (typeof value !== 'string' || /['\\]/.test(value)) return null
      return { text: `['${value}']`, negative: false }
    }
    case 'url': {
      // The address as it is, in brackets and in quotes; whitespace in it would end the class.
      if (typeof value !== 'string' || /['\\\s]/.test(value) || !value) return null
      return { text: `[url('${value}')]`, negative: false }
    }
    case 'font': {
      // A family the theme names is written as the theme writes one; one loaded by name, in
      // quotes, with a space in its name as the underscore a class takes in place of one.
      if (typeof value !== 'string' || /['\\]/.test(value)) return null
      const text = FAMILY_NAME.test(value) ? value : `['${value.replaceAll(' ', '_')}']`
      return { text, negative: false }
    }
    case 'boxShadow': {
      const layers = (Array.isArray(value) ? value : [value]).map(writeShadowLayer)
      if (!layers.length || layers.some((layer) => layer === null)) return null
      return { text: `[${layers.join(',')}]`, negative: false }
    }
    case 'gradient': {
      const gradient = writeGradient(value)
      return gradient === null ? null : { text: `[${gradient}]`, negative: false }
    }
    case 'radii': {
      if (!isRecord(value)) return null
      // From the top left round to the bottom left, as the web writes them; a corner left out is square.
      const radii = CORNERS.map((corner) => {
        const measure: unknown = value[corner]
        if (measure === undefined) return '0'
        if (!isRecord(measure)) return null
        const [unit] = Object.keys(measure)
        const amount = unit === undefined ? undefined : measure[unit]
        return unit !== undefined &&
          (UNITS as Record<string, string>)[unit] !== undefined &&
          ['px', 'rem', 'em'].includes(unit) &&
          typeof amount === 'number' &&
          Number.isFinite(amount)
          ? amount === 0
            ? '0'
            : `${amount}${unit}`
          : null
      })
      return radii.some((radius) => radius === null)
        ? null
        : { text: `[${radii.join('_')}]`, negative: false }
    }
    case 'length':
    case 'signedLength':
      return writeLength(spec, value, spec.kind === 'length' ? (spec.keywords ?? []) : [])
    case 'color':
      return writeColor(value)
    // Opacity is written after the value, by `emitPrimitive`.
    case 'alpha':
      return null
    case 'measure': {
      if (!isRecord(value)) return null
      const [unit] = Object.keys(value)
      const amount = unit === undefined ? undefined : value[unit]
      return unit !== undefined &&
        ['px', 'rem', 'em'].includes(unit) &&
        typeof amount === 'number' &&
        Number.isFinite(amount)
        ? { text: `[${amount}${unit}]`, negative: false }
        : null
    }
    case 'count':
      return typeof value === 'number' &&
        Number.isInteger(value) &&
        value >= 1 &&
        value <= MOST_COUNT
        ? { text: String(value), negative: false }
        : null
    case 'ratio': {
      if (!Array.isArray(value) || value.length !== 2) return null
      const [width, height] = value
      return typeof width === 'number' && typeof height === 'number'
        ? { text: `[${width}/${height}]`, negative: false }
        : null
    }
    case 'bracketNumber': {
      if (!isRecord(value) || typeof value.ratio !== 'number') return null
      return { text: `[${value.ratio}]`, negative: false }
    }
    case 'em': {
      if (!isRecord(value) || typeof value.em !== 'number') return null
      return { text: `[${value.em}em]`, negative: false }
    }
    case 'side': {
      if (value === '') return { text: '', negative: false }
      const key = String(value)
      return Object.hasOwn(spec.options, key) ? { text: spec.options[key], negative: false } : null
    }
    case 'one':
      for (const inner of spec.of) {
        const written = write(inner, value)
        if (written) return written
      }
      return null
  }
}

/** Reads one argument back. A `side` is read from its infix text. */
function read(spec: ArgSpec, text: string, colours?: ReadonlySet<string>, app?: AppNames): unknown {
  switch (spec.kind) {
    case 'enum':
      return Object.entries(spec.options).find(([, option]) => option === text)?.[0] ?? INVALID
    case 'spacing':
    case 'signedSpacing':
    case 'integer':
    case 'signedInteger':
    case 'number': {
      const negative = text.startsWith('-')
      const bare = negative ? text.slice(1) : text
      const integral = spec.kind === 'integer' || spec.kind === 'signedInteger'
      const numeric = integral
        ? /^\d+$/.test(bare)
        : NUMBER.test(text) ||
          // A fraction of a number the class writes in brackets.
          (spec.kind === 'number' &&
            IN_BRACKETS.test(text) &&
            !text.includes('%') &&
            !/[a-z]/.test(text))
      if (!numeric) return INVALID
      if (negative && !(spec.kind === 'signedSpacing' || spec.kind === 'signedInteger')) {
        return INVALID
      }
      if ((spec.kind === 'spacing' || spec.kind === 'signedSpacing') && !SPACING_STEPS.has(bare)) {
        return INVALID
      }
      if (spec.kind === 'number' && text.startsWith('[')) return Number(IN_BRACKETS.exec(text)?.[1])
      return negative ? -Number(bare) : Number(bare)
    }
    case 'percent': {
      if (/^\d+$/.test(text)) return Number(text)
      const bracket = text.match(IN_BRACKETS)
      return bracket?.[2] === '%' ? Number(bracket[1]) : INVALID
    }
    case 'bracket': {
      const bracket = text.match(IN_BRACKETS)
      return bracket && bracket[2] === undefined ? Number(bracket[1]) : INVALID
    }
    case 'fr': {
      const bracket = text.match(IN_BRACKETS)
      return bracket?.[2] === 'fr' ? { fr: Number(bracket[1]) } : INVALID
    }
    case 'track': {
      const track = readTrack(text)
      return track === INVALID ? INVALID : track
    }
    case 'tracks': {
      if (!text.startsWith('[') || !text.endsWith(']')) return INVALID
      const tracks = text.slice(1, -1).split('_').map(readTrack)
      return tracks.some((track) => track === INVALID) ? INVALID : tracks
    }
    case 'quoted': {
      const match = text.match(/^\['([^'\\]*)'\]$/)
      return match ? match[1] : INVALID
    }
    case 'url': {
      const match = text.match(/^\[url\('([^'\\\s]+)'\)\]$/)
      return match ? match[1] : INVALID
    }
    case 'font': {
      const quoted = text.match(/^\['([^'\\]*)'\]$/)
      // A family in quotes may have a space in its name, which the class writes as an underscore.
      const family = quoted
        ? quoted[1].replaceAll('_', ' ')
        : FAMILY_NAME.test(text)
          ? text
          : INVALID
      // A family the workspace declares alone: the build compiles any name, and the app says which it has.
      return family !== INVALID && app?.fonts?.has(family) ? family : INVALID
    }
    case 'boxShadow': {
      if (!text.startsWith('[') || !text.endsWith(']')) return INVALID
      // A colour of a shadow has commas of its own, so the layers are split between them only.
      const layers = splitTopLevel(text.slice(1, -1)).map((layer) => readShadowLayer(layer, app))
      if (!layers.length || layers.some((layer) => layer === INVALID)) return INVALID
      return layers.length === 1 ? layers[0] : layers
    }
    case 'gradient':
      return readGradient(text, app)
    case 'radii': {
      const inner = text.match(/^\[(\S+)_(\S+)_(\S+)_(\S+)\]$/)
      if (!inner) return INVALID
      const radii: Record<string, unknown> = {}
      for (const [index, corner] of CORNERS.entries()) {
        // Zero needs no unit, as anywhere a length is written.
        if (inner[index + 1] === '0') {
          radii[corner] = { px: 0 }
          continue
        }
        const radius = inner[index + 1].match(/^(\d+(?:\.\d+)?)(px|rem|em)$/)
        if (!radius) return INVALID
        radii[corner] = { [radius[2]]: Number(radius[1]) }
      }
      return radii
    }
    case 'length':
    case 'signedLength':
      return readLength(spec, text, spec.kind === 'length' ? (spec.keywords ?? []) : [])
    case 'color': {
      // `bg-[var(--chart-color)]` and `bg-[color:var(--chart-color)]` read from a variable.
      const variable = text.match(CSS_VARIABLE_CLASS)
      if (variable) {
        if (variable[2] === undefined) return { var: variable[1] }
        const fallback = readNamedColor(variable[2], app)
        return fallback === INVALID ? INVALID : { var: variable[1], fallback }
      }
      // `text-[#1a1a2e]` is a colour written out.
      const hex = text.match(/^\[#([\da-fA-F]{3,8})\]$/)
      return hex
        ? `#${hex[1]}`
        : COLOR_SET.has(text) || colours?.has(text) || app?.colours?.has(text) === true
          ? text
          : INVALID
    }
    case 'ratio': {
      const match = text.match(/^\[(\d+)\/(\d+)\]$/)
      return match ? [Number(match[1]), Number(match[2])] : INVALID
    }
    case 'bracketNumber': {
      const match = text.match(/^\[(-?\d+(?:\.\d+)?)\]$/)
      return match ? { ratio: Number(match[1]) } : INVALID
    }
    case 'em': {
      const match = text.match(/^\[(-?\d+(?:\.\d+)?)em\]$/)
      return match ? { em: Number(match[1]) } : INVALID
    }
    case 'measure': {
      const match = text.match(/^\[(-?\d+(?:\.\d+)?)(px|rem|em)\]$/)
      return match ? { [match[2]]: Number(match[1]) } : INVALID
    }
    case 'count': {
      const count = /^[1-9]\d*$/.test(text) ? Number(text) : 0
      return count >= 1 && count <= MOST_COUNT ? count : INVALID
    }
    case 'side':
      return Object.entries(spec.options).find(([, option]) => option === text)?.[0] ?? INVALID
    case 'one':
      for (const inner of spec.of) {
        const value = read(inner, text, colours, app)
        if (value !== INVALID) return value
      }
      return INVALID
  }
}

/** The option that is not written, for an argument whose default the class leaves out. */
function defaultOption(arg: ArgSpec): string | undefined {
  const enums =
    arg.kind === 'enum'
      ? [arg]
      : arg.kind === 'one'
        ? arg.of.filter((inner) => inner.kind === 'enum')
        : []
  for (const inner of enums) {
    if (inner.kind !== 'enum') continue
    // The option that is the whole class has an empty name; one that is the theme's default has empty text.
    if (Object.hasOwn(inner.options, '')) return ''
    const key = Object.entries(inner.options).find(([, text]) => text === '')?.[0]
    if (key !== undefined) return key
  }
  return undefined
}

/** Whether a number is a percentage of opacity Tailwind writes: a whole number from 0 to 100. */
const isAlpha = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100

/** A call written into its class, or the argument that is not a value the primitive takes. */
type WrittenCall = { readonly className: string } | { readonly invalid: number }

/** Writes one primitive's arguments into its class. */
function writeCall(spec: PrimitiveSpec, args: readonly unknown[]): WrittenCall {
  let utility = spec.utility
  let infix = ''
  let value = ''
  let alpha = ''
  let negative = false
  for (const [index, arg] of spec.args.entries()) {
    let given: unknown = args[index]
    // An argument the call leaves out is not written, even where giving its value would write it.
    const leftOut = given === undefined
    if (leftOut) {
      given = isOptional(arg) ? arg.fallback : defaultOption(arg)
      if (given === undefined) return { invalid: index }
    }
    if (arg.kind === 'side') {
      // A side the call leaves out may be every side together, which is a text of its own.
      const written =
        leftOut && arg.omitted !== undefined
          ? { text: arg.omitted, negative: false }
          : write(arg, given)
      if (!written) return { invalid: index }
      if (arg.place === 'utility') utility = written.text
      // A side left out adds nothing: `scroll-m-4`, not `scroll--4`.
      else if (arg.place === 'suffix')
        utility = written.text ? `${utility}-${written.text}` : utility
      else infix = written.text ? `-${written.text}` : ''
    } else if (arg.kind === 'alpha') {
      if (!isAlpha(given)) return { invalid: index }
      // Opacity the call leaves out is not written: `bg-primary`, never `bg-primary/0`.
      alpha = leftOut ? '' : `/${given}`
    } else {
      const written = write(arg, given)
      if (!written) return { invalid: index }
      // The class is the whole text for a primitive whose options are whole class names.
      const whole = spec.utility === '' && !spec.args.some((other) => other.kind === 'side')
      // A value the call leaves out is not written, so `ring` is a one-pixel ring; `ring(1)` writes `ring-1`.
      const omitted = written.text === '' || (leftOut && isOptional(arg))
      if (written.negative && (!spec.negative || whole)) return { invalid: index }
      negative = written.negative
      value = omitted ? '' : `${whole ? '' : '-'}${written.text}`
    }
  }
  return { className: `${negative ? '-' : ''}${utility}${infix}${value}${alpha}` }
}

/**
 * Writes one primitive's arguments into its class.
 *
 * @param spec - The primitive's entry in the table.
 * @param args - The arguments, in the interface's order.
 * @returns The class, or `null` when an argument is not a value the primitive takes.
 */
export function emitPrimitive(spec: PrimitiveSpec, args: readonly unknown[]): string | null {
  const written = writeCall(spec, args)
  return 'className' in written ? written.className : null
}

/** A value as a call writes it, for a message. */
const show = (value: unknown): string => {
  if (typeof value === 'string') return `'${value}'`
  if (Array.isArray(value)) return `[${value.map(show).join(', ')}]`
  if (typeof value === 'object' && value !== null) {
    return `{ ${Object.entries(value)
      .map(([key, inner]) => `${key}: ${show(inner)}`)
      .join(', ')} }`
  }
  return String(value)
}

/** What an argument takes, for a message. */
function takes(arg: ArgSpec | OptionalArg): string {
  switch (arg.kind) {
    case 'spacing':
      return `a step of the spacing scale: ${[...SPACING_STEPS].join(', ')}`
    case 'signedSpacing':
      return 'a step of the spacing scale, negative to go the other way'
    case 'integer':
      return 'a whole number from 0'
    case 'signedInteger':
      return 'a whole number, negative to go the other way'
    case 'number':
      return 'a number: whole as a step of the utility, a fraction in brackets'
    case 'percent':
      return 'a whole percentage, such as 50'
    case 'bracket':
      return 'a number'
    case 'fr':
      return 'a share of the free room as { fr: 1 }'
    case 'track':
      return "a grid track: 'auto', a share of the free room as { fr: 1 }, or a number with its unit as { px: 320 }"
    case 'tracks':
      return "a list of grid tracks: 'auto', { fr: 1 }, { px: 320 }"
    case 'quoted':
      return 'text with no quote and no backslash in it'
    case 'url':
      return "the address of a picture, with no whitespace, quote or backslash in it: 'https://example.com/a.png'"
    case 'font':
      return "a font family the app declares in AppFonts, such as 'Inter' or 'handwriting'"
    case 'boxShadow':
      return 'a shadow as { y: 12, blur: 40, color: { rgb: [15, 15, 35], alpha: 0.06 } }, or a list of them'
    case 'gradient':
      return "a gradient as { angle: 135, stops: [{ color: '#667eea', at: 0 }, { color: '#764ba2', at: 100 }] }"
    case 'radii':
      return "the roundness of each corner as { 'top-left': { px: 4 }, 'top-right': { px: 16 } }"
    case 'length':
    case 'signedLength': {
      const keywords = arg.kind === 'length' ? (arg.keywords ?? []) : []
      return [
        'a bare number that is a step of the spacing scale',
        "a fraction such as '1/2'",
        'a number with its unit such as { px: 12 }',
        keywords.length ? `one of: ${keywords.join(', ')}` : '',
        arg.kind === 'signedLength' ? 'each of them negative to go the other way' : '',
      ]
        .filter(Boolean)
        .join(', or ')
    }
    case 'measure':
      return 'a number with its unit: { px: 12 }, { rem: 1.5 } or { em: 0.5 }'
    case 'count':
      return `a whole number from 1 to ${MOST_COUNT}`
    case 'color':
      return "a colour such as 'primary', 'on-primary', 'surface', 'emerald-500', one the app declares in AppColors, a hex number such as '#1a1a2e', or a CSS variable as { var: '--name' }"
    case 'alpha':
      return 'a whole percentage from 0 to 100'
    case 'ratio':
      return 'a width and a height as [4, 3]'
    case 'bracketNumber':
      return 'a number as { ratio: 0.98 }'
    case 'em':
      return 'a number of ems as { em: 0.2 }'
    case 'enum':
      return `one of: ${Object.keys(arg.options).join(', ')}`
    case 'side':
      return `one of: ${Object.keys(arg.options).join(', ')}`
    case 'one':
      // Each kind of value says what it is, so the whole needs no introduction.
      return arg.of.map(takes).join('; ')
  }
}

/**
 * What a member returns for an argument it does not take. Nothing renders for such a class,
 * so in a development build the call throws instead: the stack names the line, and the message
 * names the value and what the member takes. A production build returns an empty string.
 *
 * @param method - The member.
 * @param args - The arguments the member was called with.
 * @param index - The argument that is not a value the member takes.
 * @param accepted - What that argument takes.
 * @returns An empty string, outside a development build.
 */
export function reject(
  method: string,
  args: readonly unknown[],
  index: number,
  accepted: string,
): string {
  if (!isDevelopment()) return ''
  const given = args.slice(0, Math.max(index + 1, args.length))
  while (given.length > 0 && given[given.length - 1] === undefined) given.pop()
  const among = given.length > 1 ? ` (argument ${index + 1} of ${given.length})` : ''
  throw new Error(
    `cm.${method}(${given.map(show).join(', ')}): ${show(given[index])} is not a value it takes${among}. It takes ${accepted}.`,
  )
}

/**
 * What a member of the table returns for an argument it does not take, as {@link reject} says.
 */
export function rejected(method: PrimitiveName, args: readonly unknown[]): string {
  if (!isDevelopment()) return ''
  const spec = PRIMITIVE_SPECS[method]
  const written = writeCall(spec, args)
  const index = 'invalid' in written ? written.invalid : -1
  return reject(method, args, index, index === -1 ? 'fewer arguments' : takes(spec.args[index]))
}

/**
 * In a development build, stops `sp` for a property it does not have, a step off the spacing
 * scale, or `'auto'` on a padding. A number with its unit is written as it is given.
 */
export function checkSpacing(
  property: string,
  scale: number | 'auto' | Measure | SafeAreaInset,
): void {
  if (!isDevelopment()) return
  const accepted = `a padding (${PADDING_PROPERTIES.map((name) => `'${name}'`).join(', ')}) or a margin (${MARGIN_PROPERTIES.map((name) => `'${name}'`).join(', ')})`
  if (!PADDING_PROPERTIES.includes(property) && !MARGIN_PROPERTIES.includes(property)) {
    reject('sp', [property, scale], 0, accepted)
  }
  if (typeof scale === 'object' && 'safeArea' in scale) {
    // The room the system keeps clear is one edge's, so a property of one side takes it.
    if (ONE_SIDE_PROPERTIES.includes(property)) return
    reject(
      'sp',
      [property, scale],
      1,
      "a number with its unit, or the room kept clear at an edge for one side of it (such as 'pb' or 'mt')",
    )
  }
  if (typeof scale === 'object') {
    const [unit] = Object.keys(scale)
    const amount = unit === undefined ? undefined : (scale as Record<string, unknown>)[unit]
    if (
      unit &&
      ['px', 'rem', 'em'].includes(unit) &&
      typeof amount === 'number' &&
      Number.isFinite(amount)
    ) {
      // A padding never pulls the other way.
      if (!MARGIN_PROPERTIES.includes(property) && (amount < 0 || Object.is(amount, -0)))
        reject('sp', [property, scale], 1, 'a number with its unit, positive on a padding')
      return
    }
    reject(
      'sp',
      [property, scale],
      1,
      'a number with its unit: { px: 12 }, { rem: 1.5 } or { em: 0.5 }',
    )
    return
  }
  const step =
    scale === 'auto'
      ? !MARGIN_PROPERTIES.includes(property)
      : !SPACING_STEPS.has(String(Math.abs(scale)))
  if (step)
    reject('sp', [property, scale], 1, "a step of the spacing scale; a margin also takes 'auto'")
}

// ---- Conditions ----

/** The value of a condition's key as the class writes it: a name, a switch, several states, or a width. */
type ConditionValue = string | boolean | readonly string[] | { readonly px: number }

/** The name an app gives a group, or the tag of an element its children or descendants have (`button`). */
const GROUP_NAME = /^[\w-]+$/
const ELEMENT_TAG = /^[a-z][a-z0-9-]*$/

/** A screen width as a class writes it: from it up (`min-[480px]:`), or below it (`max-[480px]:`). */
function widthPrefix(value: string | { readonly px: number }, below: boolean): string {
  return typeof value === 'string'
    ? `${below ? 'max-' : ''}${value}:`
    : `${below ? 'max' : 'min'}-[${value.px}px]:`
}

/** The name of the group or the peer a condition is written for, where it has one. */
const withName = (condition: StyleCondition): string =>
  condition.name === undefined ? '' : `/${condition.name}`

/** Writes a condition key's value in front of a class. A key that is written elsewhere says nothing here. */
const WRITE_CONDITION: Record<
  keyof StyleCondition,
  (value: ConditionValue, condition: StyleCondition) => string
> = {
  // Several states all hold at once: `disabled:hover:`.
  on: (value) =>
    [value]
      .flat()
      .map((state) => `${state}:`)
      .join(''),
  // The group is the one marked with the condition's name, where groups sit inside one another.
  group: (value, condition) => `group-${value}${withName(condition)}:`,
  // Written with `group` or `peer`.
  name: () => '',
  peer: (value, condition) => `peer-${value}${withName(condition)}:`,
  first: () => 'first:',
  last: () => 'last:',
  dark: () => 'dark:',
  rtl: () => 'rtl:',
  print: () => 'print:',
  from: (value) => widthPrefix(value as string | { readonly px: number }, false),
  below: (value) => widthPrefix(value as string | { readonly px: number }, true),
  part: (value) => `${value}:`,
  // Every direct child, or only the children of that kind.
  children: (value) => (value === true ? '[&>*]:' : `[&>${value}]:`),
  descendants: (value) => `[&_${value}]:`,
  // Written after the class.
  important: () => '',
}

/** The values each key of a condition takes, by key. */
const CONDITION_OPTIONS: Readonly<Record<string, readonly string[]>> = CONDITION_VALUES
/** The keys that are switches. */
const CONDITION_FLAGS = new Set(['first', 'last', 'dark', 'rtl', 'print', 'important'])
/** A width of the app's own: a number of pixels. */
const isWidth = (value: unknown): value is { readonly px: number } =>
  isRecord(value) &&
  Object.keys(value).length === 1 &&
  typeof value.px === 'number' &&
  Number.isFinite(value.px) &&
  value.px > 0

/** What a key of a condition takes, for a message. */
function conditionTakes(key: keyof StyleCondition): string {
  const options = CONDITION_OPTIONS[key]
  if (options === undefined)
    return key === 'name'
      ? "a name, such as 'reaction', beside 'group' or 'peer'"
      : key === 'children' || key === 'descendants'
        ? "true, or the tag of an element, such as 'button'"
        : 'true'
  const names = options.map((name) => `'${name}'`).join(', ')
  return key === 'from' || key === 'below'
    ? `${names}, or a width of the app's own as { px: 480 }`
    : names
}

/**
 * Whether a key of a condition is one, and its value one it takes: `true` where both are; `'value'`
 * where the key is a condition and the value is not one it takes; `false` where the key is not a
 * condition at all.
 */
function conditionHolds(key: string, value: unknown): true | 'value' | false {
  if (!Object.hasOwn(WRITE_CONDITION, key)) return false
  if (CONDITION_FLAGS.has(key)) return typeof value === 'boolean' ? true : 'value'
  if (value === true) return key === 'children' ? true : 'value'
  const taken = conditionValueHolds(key, value)
  return taken === true ? true : 'value'
}

/**
 * Whether a value is one its key takes, where the key is one of names, states, widths or tags;
 * `null` where it is not.
 */
function conditionValueHolds(key: string, value: unknown): boolean | null {
  switch (key) {
    case 'on':
      return Array.isArray(value)
        ? // Several states, each one the key takes.
          value.length > 0 &&
            value.every(
              (state) => typeof state === 'string' && CONDITION_OPTIONS.on.includes(state),
            )
        : typeof value === 'string' && CONDITION_OPTIONS.on.includes(value)
    case 'group':
    case 'peer':
    case 'part':
      return typeof value === 'string' && CONDITION_OPTIONS[key].includes(value)
    case 'from':
    case 'below':
      return typeof value === 'string' ? CONDITION_OPTIONS[key].includes(value) : isWidth(value)
    case 'name':
      return typeof value === 'string' && GROUP_NAME.test(value)
    case 'children':
    case 'descendants':
      return typeof value === 'string' && ELEMENT_TAG.test(value)
  }
  return null
}

/** In a development build, a key or a value the interface does not have stops the call. */
function checkCondition(condition: StyleCondition): void {
  if (!isDevelopment()) return
  for (const [key, value] of Object.entries(condition)) {
    // A key that is missing or false says nothing, the same as in the class.
    if (value === undefined || value === false) continue
    const holds = conditionHolds(key, value)
    if (holds === true) continue
    throw new Error(
      holds === false
        ? `cm.when({ ${key}: ${show(value)} }): '${key}' is not a condition. A condition has ${listed(Object.keys(WRITE_CONDITION))}.`
        : `cm.when({ ${key}: ${show(value)} }): ${show(value)} is not a value '${key}' takes. It takes ${conditionTakes(key as keyof StyleCondition)}.`,
    )
  }
  // A name marks the group or the peer it is written with; alone, nothing would carry it.
  if (
    condition.name !== undefined &&
    condition.group === undefined &&
    condition.peer === undefined
  ) {
    throw new Error(
      `cm.when({ name: ${show(condition.name)} }): a name is written with 'group' or 'peer'. It takes a name beside one of them.`,
    )
  }
}

/** A list of names as a sentence writes it: `a, b and c`. */
const listed = (names: readonly string[]): string =>
  names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]

/**
 * Writes a condition around a class, in the order its keys are given.
 *
 * @param condition - The situation the style applies in.
 * @returns What is written in front of the class, and whether it is written as the one that wins.
 */
export function conditionAround(condition: StyleCondition): {
  readonly prefix: string
  readonly important: boolean
} {
  checkCondition(condition)
  let prefix = ''
  const entries = Object.entries(condition) as [keyof StyleCondition, ConditionValue][]
  for (const [key, value] of entries) {
    if (value === undefined || value === false) continue
    prefix += WRITE_CONDITION[key](value, condition)
  }
  return { prefix, important: condition.important === true }
}

/**
 * Writes a condition in front of a class, in the order its keys are given.
 *
 * @param condition - The situation the style applies in.
 * @returns The class prefix, empty for no condition.
 */
export function conditionPrefix(condition: StyleCondition): string {
  return conditionAround(condition).prefix
}

/** The names of a key of a condition, the longer first, so `focus-within` is read before `focus`. */
const longestFirst = (values: readonly string[]): string =>
  [...values].sort((a, b) => b.length - a.length).join('|')

/**
 * A condition at the start of a class, as {@link CONDITION_VALUES} names its keys' values. Each
 * part is named after the key of the condition it is written under.
 */
const named = (key: keyof typeof CONDITION_VALUES): string => longestFirst(CONDITION_VALUES[key])
/** A screen width of the app's own, as a class writes it: `[480px]`. */
const WIDTH = String.raw`\[\d+(?:\.\d+)?px\]`
/** The same, as a whole class part. */
const WIDTH_PART = new RegExp(`^${WIDTH}$`)
/** The tag of an element, as a class names the children or the descendants it picks out. */
const TAG = '[a-z][a-z0-9-]*'
const CONDITION = new RegExp(
  `^(?:(?:group-(?<group>${named('group')})(?:\\/(?<groupName>[\\w-]+))?)` +
    `|(?:peer-(?<peer>${named('peer')})(?:\\/(?<peerName>[\\w-]+))?)` +
    `|(?:max-(?<below>${named('below')}|${WIDTH}))` +
    `|(?<children>\\[&>\\*\\]|\\[&>(?<child>${TAG})\\]|\\[&_(?<descendant>${TAG})\\])` +
    `|(?<state>first|last|dark|rtl|print|${named('on')}|${named('part')})` +
    `|(?<from>${named('from')}|min-(?<fromWidth>${WIDTH}))):`,
)
/** The keys that are read from a state written in the class. */
const FLAG_STATES = new Set(['first', 'last', 'dark', 'rtl', 'print'])
/** One key a condition prefix is written under, and its value. */
type ReadCondition = [keyof StyleCondition, string | boolean | { readonly px: number }]
/** A step of the theme's scale as it was read, or a width of the app's own as a number of pixels. */
function widthOf(written: string): string | { readonly px: number } {
  return WIDTH_PART.test(written) ? { px: Number(written.slice(1, -3)) } : written
}
/** The keys each condition prefix is written under, and their values: a named group writes two. */
function readCondition(match: RegExpMatchArray): ReadCondition[] {
  const {
    group,
    groupName,
    peer,
    peerName,
    below,
    children,
    child,
    descendant,
    state,
    from,
    fromWidth,
  } = match.groups ?? {}
  if (group)
    return groupName === undefined
      ? [['group', group]]
      : [
          ['group', group],
          ['name', groupName],
        ]
  if (peer)
    return peerName === undefined
      ? [['peer', peer]]
      : [
          ['peer', peer],
          ['name', peerName],
        ]
  if (below) return [['below', widthOf(below)]]
  if (descendant) return [['descendants', descendant]]
  if (children) return child === undefined ? [['children', true]] : [['children', child]]
  if (state && FLAG_STATES.has(state)) return [[state as 'first', true]]
  if (state && CONDITION_OPTIONS.part.includes(state)) return [['part', state]]
  if (fromWidth) return [['from', widthOf(fromWidth)]]
  return from ? [['from', from]] : [['on', state ?? '']]
}

/**
 * Splits the conditions off the front of a class.
 *
 * @param className - The class.
 * @returns The condition, with its keys in the order written, and the class without it; or
 *   `null` when a prefix is not a condition this interface has. A class written as the one that
 *   wins, by a `!` after it or, as Tailwind 3 wrote it, in front of it, has `important`.
 */
export function splitCondition(className: string): {
  readonly condition: StyleCondition
  readonly rest: string
  readonly important: boolean
} | null {
  const condition: StyleCondition = {}
  let rest = className
  for (;;) {
    const match = rest.match(CONDITION)
    if (!match) break
    for (const [key, value] of readCondition(match)) {
      if (Object.hasOwn(condition, key)) {
        // An element may be in two states at once (`disabled:hover:`): `on` holds both, in order.
        if (key !== 'on') return null
        condition.on = [[condition.on as string].flat(), value as string].flat() as ElementState[]
      } else Object.assign(condition, { [key]: value })
    }
    rest = rest.slice(match[0].length)
  }
  let important = false
  if (rest.startsWith('!')) {
    important = true
    rest = rest.slice(1)
  }
  // A prefix that is left over, such as `[&:nth-child(2)]:`, is not a condition of this interface.
  if (/^(\w[\w-]*|\[[^\]]*\]):/.test(rest)) return null
  if (rest.endsWith('!')) {
    important = true
    rest = rest.slice(0, -1)
  }
  if (important) condition.important = true
  return { condition, rest, important }
}

// ---- Reading a class back ----

type Side = Extract<ArgSpec, { kind: 'side' }>
const isSide = (arg: ArgSpec): arg is Side => arg.kind === 'side'

/** One argument as the class gives it: its value, and whether the class writes it. */
interface Slot {
  readonly value: unknown
  readonly present: boolean
}

/** A value with its sign the other way, or {@link INVALID} when it has none. */
function negate(value: unknown): unknown {
  if (typeof value === 'number') return -value
  if (typeof value === 'string' && (/^\d+\/\d+$/.test(value) || value === 'full'))
    return `-${value}`
  return INVALID
}

/** Whether what is left of a class is `text`, or `text` followed by a value or a bracket. */
const endsHere = (rest: string, text: string): boolean =>
  rest === text || rest.startsWith(`${text}-`) || rest.startsWith(`${text}[`)

/** The key a side's left-out text is read under: every side together, written as the entry says. */
const LEFT_OUT = ''

/**
 * The side a class writes and how many characters it takes, the longest text first. A side left
 * out, which the entry writes as a text of its own (`scroll-m`), is read under {@link LEFT_OUT}.
 */
function matchSide(
  arg: Side,
  work: string,
  utility: string,
): readonly [key: string, length: number] | null {
  const options: [string, string][] = Object.entries(arg.options)
  if (arg.omitted !== undefined) options.push([LEFT_OUT, arg.omitted])
  for (const [key, text] of options.sort((a, b) => b[1].length - a[1].length)) {
    if (text === '') continue
    if (arg.place === 'infix') {
      const dash = work.startsWith('-') ? 1 : 0
      if (endsHere(work.slice(dash), text)) return [key, text.length + dash]
    } else {
      const head = arg.place === 'utility' ? text : `${utility}-${text}`
      if (work === head || work.startsWith(`${head}-`)) return [key, head.length]
    }
  }
  return null
}

/** Reads what follows the utility and its side: the value, with its alpha if there is one. */
function readValue(
  spec: PrimitiveSpec,
  rest: string,
  negative: boolean,
  colours?: ReadonlySet<string>,
  app?: AppNames,
): Slot | null {
  const arg = spec.args.find((candidate) => !isSide(candidate) && candidate.kind !== 'alpha')
  if (!arg) return rest === '' ? ABSENT : null
  let value: unknown
  let present = true
  if (rest === '') {
    if (isOptional(arg)) {
      value = arg.fallback
      present = false
    } else {
      // A default the class leaves out: `shadow` is the shadow primitive with its default size.
      value = read(arg, rest, colours, app)
      if (value === INVALID) return null
      present = false
    }
  } else {
    value = read(arg, rest, colours, app)
    if (value === INVALID) return null
    if (negative) value = negate(value)
    if (value === INVALID) return null
  }
  return { value, present }
}

/** An argument the class does not write. */
const ABSENT: Slot = { value: undefined, present: false }

/** Reads a class as one primitive, without its conditions. */
function readSpec(
  spec: PrimitiveSpec,
  token: string,
  colours?: ReadonlySet<string>,
  app?: AppNames,
): readonly unknown[] | null {
  // A primitive whose options are whole class names is read by its text alone.
  if (spec.utility === '' && !spec.args.some(isSide)) {
    const key = read(spec.args[0], token, colours, app)
    return key === INVALID ? null : key === '' ? [] : [key]
  }
  let negative = false
  let work = token
  if (spec.negative && work.startsWith('-')) {
    negative = true
    work = work.slice(1)
  }
  const slots = new Map<ArgSpec, Slot>()
  const outer = spec.args.find((arg): arg is Side => isSide(arg) && arg.place !== 'infix')
  // Whether a side took the utility with it: a side that was matched, or every side together.
  let utilityTaken = false
  if (outer) {
    const matched = matchSide(outer, work, spec.utility)
    if (matched) {
      work = work.slice(matched[1])
      utilityTaken = true
      // A side the call leaves out is read as left out, also where the class writes the very side
      // it stands for (`grid-cols-[…]` is the columns, which the call leaves to be the default).
      const leftOut =
        matched[0] === LEFT_OUT || (isOptional(outer) && outer.fallback === matched[0])
      const omitted = isOptional(outer) ? outer.fallback : ''
      slots.set(
        outer,
        leftOut ? { value: omitted, present: false } : { value: matched[0], present: true },
      )
    } else if (isOptional(outer)) slots.set(outer, { value: outer.fallback, present: false })
    else return null
  }
  if (spec.utility !== '' && !utilityTaken) {
    if (!(
      work === spec.utility ||
      work.startsWith(`${spec.utility}-`) ||
      work.startsWith(`${spec.utility}[`)
    )) {
      return null
    }
    work = work === spec.utility ? '' : work.slice(spec.utility.length + 1)
  }
  const inner = spec.args.find((arg): arg is Side => isSide(arg) && arg.place === 'infix')
  if (inner) {
    const matched = matchSide(inner, work, spec.utility)
    if (matched) {
      work = work.slice(matched[1])
      slots.set(inner, { value: matched[0], present: true })
    } else if (isOptional(inner)) slots.set(inner, { value: inner.fallback, present: false })
    else return null
  }
  let rest = work.replace(/^-/, '')
  // A colour mixed towards transparent (`bg-[color-mix(in_srgb,var(--color-primary)_10%,transparent)]`)
  // is that colour at that share of a whole, as the modifier writes it (`bg-primary/10`).
  // The underscore inside a class stands for the space of the colour's own text.
  const mixed = rest.match(
    /^\[color-mix\(in[_\s]+[\w-]+,[_\s]*(.*?)[_\s]+([\d.]+)%,[_\s]*transparent[_\s]*\)\]$/,
  )
  if (mixed) rest = `[${mixed[1]}]`
  const alphaArg = spec.args.find((arg) => arg.kind === 'alpha')
  if (alphaArg && mixed) {
    if (!/^\d+$/.test(mixed[2])) return null
    slots.set(alphaArg, { value: Number(mixed[2]), present: true })
  } else if (alphaArg) {
    const at = rest.lastIndexOf('/')
    const opacity = at === -1 ? '' : rest.slice(at + 1)
    if (at !== -1 && /^\d+$/.test(opacity)) {
      slots.set(alphaArg, { value: Number(opacity), present: true })
      rest = rest.slice(0, at)
    } else if (!isOptional(alphaArg)) return null
    else slots.set(alphaArg, { value: alphaArg.fallback, present: false })
  } else if (mixed) return null
  const value = readValue(spec, rest, negative, colours, app)
  if (!value) return null
  const valueArg = spec.args.find((arg) => !isSide(arg) && arg.kind !== 'alpha')
  if (valueArg) slots.set(valueArg, value)
  if (negative && !value.present) return null
  const given = spec.args.map((arg) => slots.get(arg) ?? ABSENT)
  const last = given.map((slot) => slot.present).lastIndexOf(true)
  return given.slice(0, last + 1).map((slot) => (slot.present ? slot.value : undefined))
}

/** A spacing property written by hand: padding and margin, with a margin's logical sides. */
const SPACING_PROPERTY = /^(p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr|me|ms)-(.+)$/
/** A spacing property with a number and its unit: `mb-[4px]`, `mb-[-1px]`, `-mb-[1px]`. */
const SPACING_MEASURE = /^\[(-?\d+(?:\.\d+)?)(px|rem|em)\]$/
/** The room the system keeps clear at one edge of the window: `pb-[env(safe-area-inset-bottom)]`. */
const SAFE_AREA = /^\[env\(safe-area-inset-(top|bottom|left|right)\)\]$/
/** The properties of one side: the ones that can take the room kept clear at an edge. */
const ONE_SIDE_PROPERTIES = ['pt', 'pb', 'pl', 'pr', 'mt', 'mb', 'ml', 'mr']

/**
 * Reads `p-3`, `-mt-2`, `mx-auto`, `mb-[4px]` and `pb-[env(safe-area-inset-bottom)]` into the call
 * of `sp` that writes them. A negative step is written as a minus in front of the class, a
 * negative measure inside the brackets.
 */
function readSpacing(token: string): readonly unknown[] | null {
  let negative = false
  let work = token
  if (work.startsWith('-')) {
    negative = true
    work = work.slice(1)
  }
  const match = work.match(SPACING_PROPERTY)
  if (!match) return null
  const [, property, value] = match
  const margin = property.startsWith('m')
  if (value === 'auto') return margin && !negative ? [property, 'auto'] : null
  const safe = value.match(SAFE_AREA)
  if (safe) {
    return !negative && ONE_SIDE_PROPERTIES.includes(property)
      ? [property, { safeArea: safe[1] }]
      : null
  }
  const measure = value.match(SPACING_MEASURE)
  if (measure) {
    const amount = Number(measure[1])
    // A padding never pulls the other way.
    if ((negative || amount < 0) && !margin) return null
    return [property, { [measure[2]]: negative ? -Math.abs(amount) : amount }]
  }
  if (!SPACING_STEPS.has(value)) return null
  if (negative && !margin) return null
  const scale = Number(value)
  return [property, negative ? -scale : scale]
}

/** A class read back into the call that emits it. */
export interface ParsedPrimitive {
  readonly method: string
  readonly args: readonly unknown[]
  /** The situation the style applies in; its keys are in the order the class writes them. */
  readonly condition: StyleCondition
  /** Set where the classes are several that one member returns, read where they stand together. */
  readonly phrase?: true
}

/**
 * Reads a class into the primitive call that emits it.
 *
 * @remarks
 * A class the table reads under another spelling (`flex-shrink-0`, `z-[60]`) is read as the class
 * the table writes for it. Whether the app's own build writes the two the same way is for that
 * build to say, so {@link classCallOf} takes a class read so only when the caller's build says so.
 *
 * @param className - One class, with any conditions.
 * @returns The member, its arguments and its condition, or `null` for a class the interface
 *   does not express (an app's own colour, a rule for a pseudo-element).
 */
export function parsePrimitive(
  className: string,
  colours?: ReadonlySet<string>,
  app?: AppNames,
): ParsedPrimitive | null {
  return primitiveReadings(className, colours, app)[0] ?? null
}

/**
 * Every reading of a class: the one the table and the older members give under its own spelling,
 * or else one for each other spelling of it the table reads.
 *
 * @param className - One class, with any conditions.
 * @param colours - The colours of the caller's workspace the table does not name.
 * @param app - The font families and styles the caller's workspace declares.
 * @returns The readings, the table's first; empty for a class none of them reads.
 */
export function primitiveReadings(
  className: string,
  colours?: ReadonlySet<string>,
  app?: AppNames,
): readonly ParsedPrimitive[] {
  const own = readTable(className, colours, app)
  if (own) return [own]
  const readings: ParsedPrimitive[] = []
  // A spelling of a spelling is one too: `-rotate-[60deg]` is `rotate-[-60deg]`, which is `-rotate-60`.
  const first = spellingsOf(className)
  const tried = new Set<string>()
  for (const other of [...first, ...first.flatMap(spellingsOf)]) {
    if (tried.has(other)) continue
    tried.add(other)
    const parsed = readTable(other, colours, app)
    if (parsed) readings.push(parsed)
  }
  return readings
}

/** The class as the table and the older members read it: under its own spelling only. */
function readTable(
  className: string,
  colours?: ReadonlySet<string>,
  app?: AppNames,
): ParsedPrimitive | null {
  const split = splitCondition(className)
  if (!split) return null
  const { condition, rest } = split
  // A style the app declares is the app's own, whatever a utility spelled the same would say.
  if (app?.styles?.has(rest)) return { method: 'appStyle', args: [rest], condition }
  const keys = Object.keys(condition)
  const only = (key: keyof StyleCondition): boolean => keys.length === 1 && keys[0] === key
  // Hiding from a step of the theme's scale, or below it, is a member of its own; a width of the
  // app's own is a condition of the display.
  if (rest === 'hidden' && only('from') && typeof condition.from === 'string') {
    return { method: 'hiddenFrom', args: [condition.from], condition: {} }
  }
  if (rest === 'hidden' && only('below') && typeof condition.below === 'string') {
    return { method: 'hiddenBelow', args: [condition.below], condition: {} }
  }
  const spacing = readSpacing(rest)
  if (spacing) return { method: 'sp', args: spacing, condition }
  for (const [method, spec] of Object.entries(PRIMITIVE_SPECS)) {
    const args = readSpec(spec, rest, colours, app)
    if (args) return { method, args, condition }
  }
  return legacy(rest, condition)
}

/** A number in a class, as written: with its sign, and as a whole number or a fraction. */
const BRACKET_NUMBER = /^([a-z][a-z-]*?)-\[(-?\d+(?:\.\d+)?)(px|deg|rem|em)?\]$/
/** A share of a colour written as a fraction in brackets: `bg-primary/[0.04]`. */
const BRACKET_SHARE = /^(.+)\/\[0?\.(\d+)\]$/
/** `full` for a hundred percent of the parent's size. */
const FULL = /^(top|bottom|left|right|start|end|inset)-full$/

/**
 * Other spellings of a class the table reads, which Tailwind writes the same way: a utility named
 * as CSS names its property (`flex-shrink-0`, `flex-grow`), a number in brackets (`z-[60]`,
 * `border-l-[3px]`, `-outline-offset-1` as `outline-offset-[-1px]`), a share as a fraction
 * (`opacity-[0.07]`, `bg-primary/[0.04]`), `full` for a hundred percent (`top-full`), and a
 * placeholder's colour as a utility of its own (`placeholder-foreground-tertiary`).
 *
 * @param token - One class, with any conditions.
 * @returns The spellings, each a class the table may read.
 */
function spellingsOf(token: string): readonly string[] {
  const split = splitCondition(token)
  if (!split) return []
  const { rest, important } = split
  // What stands around the class: its conditions in front, as written, and the mark that it wins.
  const head = token.slice(0, token.length - rest.length - (important ? 1 : 0))
  const tail = important ? '!' : ''
  const out: string[] = []
  const add = (other: string): void => {
    if (other !== rest && !out.includes(other)) out.push(head + other + tail)
  }
  for (const [older, now] of [
    ['flex-shrink-', 'shrink-'],
    ['flex-grow-', 'grow-'],
  ]) {
    if (rest.startsWith(older)) add(now + rest.slice(older.length))
  }
  if (rest === 'flex-shrink' || rest === 'shrink') add('shrink-1')
  if (rest === 'flex-grow') add('grow')
  const bracket = rest.match(BRACKET_NUMBER)
  if (bracket) {
    const [, utility, written, unit] = bracket
    const value = Number(written)
    const bare = Math.abs(value)
    const sign = value < 0 ? '-' : ''
    // A whole number in pixels, degrees or ems is a step of the utility's scale (`-rotate-6`).
    if (!unit || (unit !== 'rem' && Number.isInteger(bare))) add(`${sign}${utility}-${bare}`)
    // A fraction below one may be a share the scale writes as a percent (`opacity-7`).
    const percent = Math.round(value * 100)
    if (value > 0 && value < 1 && unit === undefined) add(`${utility}-${percent}`)
  }
  // A minus in front of a value in brackets is written by the table inside them (`-top-[10%]`,
  // `-rotate-[60deg]`).
  const negated = rest.match(/^-(.+?)-\[([^\]]+)\]$/)
  if (negated) add(`${negated[1]}-[-${negated[2]}]`)
  // A text in double quotes is one in single ones (`content-[""]`).
  const doubleQuoted = rest.match(/^(content-)\["([^"\\]*)"\]$/)
  if (doubleQuoted) add(`${doubleQuoted[1]}['${doubleQuoted[2]}']`)
  const share = rest.match(BRACKET_SHARE)
  if (share) {
    const percent = (Number(share[2]) / 10 ** share[2].length) * 100
    if (Number.isInteger(percent)) add(`${share[1]}/${percent}`)
  }
  const full = rest.match(FULL)
  if (full) add(`${full[1]}-[100%]`)
  // One pixel as the utility writes it bare (`gap-px`, `-mb-px`).
  const pixel = rest.match(/^(.+)-px$/)
  if (pixel) add(`${pixel[1]}-[1px]`)
  const placeholder = rest.match(/^placeholder-(.+)$/)
  if (placeholder) add(`placeholder:text-${placeholder[1]}`)
  // A font family by its property and variable, as the family's own class writes it.
  const family = rest.match(/^\[font-family:var\(--font-([\w-]+)\)\]$/)
  if (family) add(`font-${family[1]}`)
  // A line that may break inside a long word, by the property CSS gives it, as the class writes it.
  const wrap = rest.match(/^\[overflow-wrap:(anywhere|break-word)\]$/)
  if (wrap) add(`wrap-${wrap[1]}`)
  // A full share of the free room, as the grid's own rows and columns write it (`auto-rows-fr`).
  const fullShare = rest.match(/^(auto-(?:rows|cols))-fr$/)
  if (fullShare) add(`${fullShare[1]}-[minmax(0,1fr)]`)
  return out
}

/**
 * Members older than the table that are one class of their own, by class.
 */
const LEGACY_TOKENS: Readonly<Record<string, string>> = {
  italic: 'italic',
  'sr-only': 'srOnly',
  'not-sr-only': 'notSrOnly',
  'material-symbols-outlined': 'iconGlyphFont',
}

/** A class that is one of the older members, read as that member with no argument. */
function legacy(token: string, condition: StyleCondition): ParsedPrimitive | null {
  const method = Object.keys(condition).length === 0 ? LEGACY_TOKENS[token] : undefined
  return method ? { method, args: [], condition } : null
}

/** Values of a kind that cannot be listed, to try a primitive with. The first is the one a message shows. */
const KIND_SAMPLE: Record<ArgSpec['kind'], readonly unknown[]> = {
  enum: [],
  spacing: [],
  signedSpacing: [],
  integer: [2, 0, 1, 12],
  signedInteger: [1, -1],
  number: [50, 1.5],
  percent: [50, 12.5],
  bracket: [1.5],
  fr: [{ fr: 1 }],
  track: ['auto', { px: 180 }],
  tracks: [[{ fr: 1 }, { px: 320 }]],
  quoted: ['', 'a'],
  url: ['https://example.com/a.png'],
  // A family of the app's is the app's to declare: no name can be tried for it.
  font: [],
  boxShadow: [
    { y: 12, blur: 40, color: { rgb: [15, 15, 35], alpha: 0.06 } },
    [
      { x: 0, y: 4, blur: 20, spread: -2, color: { rgb: [19, 27, 46], alpha: 0.04 } },
      { x: 0, y: 12, blur: 40, spread: -8, color: { rgb: [19, 27, 46], alpha: 0.08 } },
    ],
    { inset: true, blur: 2, color: { rgb: [75, 8, 201], alpha: 0.4 } },
    { x: 0, y: 30, blur: 70, spread: -30, color: { var: '--glow' } },
    { y: 8, blur: 32, color: 'primary', alpha: 8 },
    { y: 20, blur: 40, spread: -15 },
    { y: 20, blur: 50, color: 'black', alpha: 50 },
  ],
  radii: [
    {
      'top-left': { px: 4 },
      'top-right': { px: 16 },
      'bottom-right': { px: 16 },
      'bottom-left': { px: 16 },
    },
    { 'top-right': { rem: 0.25 } },
  ],
  gradient: [
    {
      angle: 135,
      stops: [
        { color: '#667eea', at: 0 },
        { color: { rgb: [118, 75, 162] }, at: 100 },
        { color: { var: '--chart-to' } },
      ],
    },
  ],
  length: [{ px: 10 }, { rem: 2 }, { percent: 40 }, { vh: 90 }],
  signedLength: [{ px: -10 }, { percent: -10 }],
  color: [],
  alpha: [50, 0, 100],
  ratio: [[4, 3]],
  bracketNumber: [{ ratio: 1.05 }, { ratio: -1 }],
  em: [{ em: 0.2 }],
  side: [],
  one: [],
  measure: [{ px: 10 }, { rem: 2 }],
  count: [2, 1, 12],
}

/**
 * The values an argument can take, when they can be listed: every option, colour, spacing
 * step and keyword. `null` when they cannot (any number, any pixel value).
 *
 * @remarks
 * A colour, a font family or a style the app declares is the app's to name: the list has them
 * only when the caller passes what the app declares (`app`). Without them, a value the call does
 * not write out stands for the theme's alone, which is all there is where the app declares none.
 *
 * @param arg - The argument's entry in the table.
 * @param app - What the workspace declares beside the theme.
 * @returns The values, `undefined` first for an optional argument; or `null`.
 */
export function argDomain(arg: ArgSpec, app?: AppNames): readonly unknown[] | null {
  const optional = isOptional(arg) ? [undefined] : []
  switch (arg.kind) {
    case 'enum':
      return [...optional, ...Object.keys(arg.options)]
    case 'spacing':
      return [...optional, ...[...SPACING_STEPS].map(Number)]
    case 'signedSpacing':
      return [...optional, ...[...SPACING_STEPS].flatMap((step) => [Number(step), -Number(step)])]
    case 'length':
      // Any number is a value where the class takes one, so they cannot be listed.
      if (arg.anyNumber) return null
      return [...optional, ...[...SPACING_STEPS].map(Number), ...FRACTIONS, ...(arg.keywords ?? [])]
    case 'signedLength':
      return [
        ...optional,
        ...[...SPACING_STEPS].flatMap((step) => [Number(step), -Number(step)]),
        ...[...FRACTIONS].flatMap((fraction) => [fraction, `-${fraction}`]),
        'full',
        '-full',
      ]
    case 'color':
      // Every colour the table names and every one the app declares, for a build to hand its
      // styling tool. A CSS variable cannot be listed: its names are the app's own at run time.
      return [...new Set([...optional, ...COLOR_NAMES, ...(app?.colours ?? [])])]
    case 'font': {
      const fonts = [...(app?.fonts ?? [])]
      return fonts.length ? [...optional, ...fonts] : optional.length ? optional : null
    }
    case 'count':
      return [...optional, ...Array.from({ length: MOST_COUNT }, (_, index) => index + 1)]
    case 'side':
      return [...optional, ...Object.keys(arg.options)]
    case 'one': {
      const listed = arg.of
        .map((part) => argDomain(part, app))
        .filter((values): values is readonly unknown[] => values !== null)
        .flat()
      return listed.length ? [...optional, ...listed] : optional.length ? optional : null
    }
    default:
      return optional.length ? optional : null
  }
}

/**
 * The values to try a primitive with for one argument: the ones it lists, else samples of its
 * kind. A colour is tried with the theme's, a few of the palette's and a variable: the whole
 * palette is too many to try each with.
 */
function valuesToTry(arg: ArgSpec): readonly unknown[] {
  const optional = isOptional(arg) ? [undefined] : []
  if (arg.kind === 'color')
    return [...optional, ...THEME_COLORS, ...PALETTE_SAMPLE, { var: '--chart-color' }]
  const listed = argDomain(arg)
  if (!listed) return [...optional, ...samples(arg)]
  // Of an argument that takes several kinds, a kind whose values cannot be listed is tried with a
  // sample of it: a shadow described by its parts beside the shadow scale.
  const unlisted =
    arg.kind === 'one'
      ? arg.of.flatMap((part) =>
          part.kind !== 'color' && argDomain(part) === null ? samples(part) : [],
        )
      : []
  return [...listed, ...unlisted]
}

/** One value of each kind an argument of `one` may be, so every part of it is tried. */
function samples(arg: ArgSpec): readonly unknown[] {
  return arg.kind === 'one' ? arg.of.flatMap(samples) : KIND_SAMPLE[arg.kind]
}

/**
 * One value that shows how an argument is written: the first of its values when they can be
 * listed, else one sample of its kind. A message that asks for a value in the call shows it.
 *
 * @param arg - The argument's entry in the table.
 * @returns A value of the argument.
 */
export function shownValue(arg: ArgSpec): unknown {
  const listed = argDomain(arg)
  // An optional argument's list may hold nothing but "left out".
  const shown =
    listed?.find((value) => typeof value === 'string') ??
    listed?.find((value) => value !== undefined)
  return shown ?? samples(arg)[0]
}

/**
 * Calls of a primitive that try each of its values: the listed ones, and one sample of each
 * kind that cannot be listed. A build can hand the classes they emit to Tailwind.
 *
 * @param spec - The primitive's entry in the table.
 * @returns The argument lists, one per call.
 */
export function sampleCalls(spec: PrimitiveSpec): readonly (readonly unknown[])[] {
  let calls: readonly (readonly unknown[])[] = [[]]
  for (const arg of spec.args) {
    const values = valuesToTry(arg)
    calls = calls.flatMap((call) => values.map((value) => [...call, value]))
  }
  return calls
}
