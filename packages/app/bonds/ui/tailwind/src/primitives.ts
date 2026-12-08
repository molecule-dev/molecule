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

import type { StyleCondition } from '@molecule/app-ui'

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
const bundler: ImportMeta & { readonly env?: { readonly DEV?: boolean } } = import.meta
/** Read when a check needs it, so a test can switch it. */
const isDevelopment = (): boolean => bundler.env?.DEV === true

const isOptional = (spec: ArgSpec): spec is OptionalArg =>
  'optional' in spec && spec.optional === true

/** A written value: its text after any minus, and whether that minus goes in front of the class. */
interface Written {
  readonly text: string
  readonly negative: boolean
}

const UNITS = { px: 'px', rem: 'rem', em: 'em', percent: '%', vh: 'vh', vw: 'vw' } as const
type Unit = keyof typeof UNITS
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
    if (FRACTIONS.has(bare)) return { text: bare, negative }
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
/** A class that reads its colour from a CSS variable: `bg-[var(--chart-color)]`, with or without the type hint. */
const CSS_VARIABLE_CLASS = /^\[(?:color:)?var\((--[\w-]+)\)\]$/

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

/**
 * Writes a colour: one the table names, one the app adds, or one read from a CSS variable.
 *
 * @param value - The colour.
 * @returns The text the class holds, or `null` for a value that is no colour.
 */
function writeColor(value: unknown): Written | null {
  const variable = colorVariableOf(value)
  if (variable !== undefined) return { text: `[var(${variable})]`, negative: false }
  // An app's own colour is known to the app alone (`AppColors` declares it to the compiler);
  // any name spelled as the theme's are is written, for a bond to answer with its own class.
  return typeof value === 'string' && COLOR_NAME.test(value)
    ? { text: value, negative: false }
    : null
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
      return typeof value === 'number' && Number.isFinite(value)
        ? { text: String(Math.abs(value)), negative: value < 0 }
        : null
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
function read(spec: ArgSpec, text: string, colours?: ReadonlySet<string>): unknown {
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
      const numeric = integral ? /^\d+$/.test(bare) : NUMBER.test(text)
      if (!numeric) return INVALID
      if (negative && !(spec.kind === 'signedSpacing' || spec.kind === 'signedInteger')) {
        return INVALID
      }
      if ((spec.kind === 'spacing' || spec.kind === 'signedSpacing') && !SPACING_STEPS.has(bare)) {
        return INVALID
      }
      return negative ? -Number(bare) : Number(bare)
    }
    case 'length':
    case 'signedLength':
      return readLength(spec, text, spec.kind === 'length' ? (spec.keywords ?? []) : [])
    case 'color': {
      // `bg-[var(--chart-color)]` and `bg-[color:var(--chart-color)]` read from a variable.
      const variable = text.match(CSS_VARIABLE_CLASS)
      return variable
        ? { var: variable[1] }
        : COLOR_SET.has(text) || colours?.has(text)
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
        const value = read(inner, text, colours)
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
      const written = write(arg, given)
      if (!written) return { invalid: index }
      if (arg.place === 'utility') utility = written.text
      else if (arg.place === 'suffix') utility = `${utility}-${written.text}`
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
      return 'a number'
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
      return "a colour such as 'primary', 'on-primary', 'surface', 'emerald-500', one the app declares in AppColors, or a CSS variable as { var: '--name' }"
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
 * scale, or `'auto'` on a padding.
 */
export function checkSpacing(property: string, scale: number | 'auto'): void {
  if (!isDevelopment()) return
  const accepted = `a padding (${PADDING_PROPERTIES.map((name) => `'${name}'`).join(', ')}) or a margin (${MARGIN_PROPERTIES.map((name) => `'${name}'`).join(', ')})`
  if (!PADDING_PROPERTIES.includes(property) && !MARGIN_PROPERTIES.includes(property)) {
    reject('sp', [property, scale], 0, accepted)
  }
  const step =
    scale === 'auto'
      ? !MARGIN_PROPERTIES.includes(property)
      : !SPACING_STEPS.has(String(Math.abs(scale)))
  if (step)
    reject('sp', [property, scale], 1, "a step of the spacing scale; a margin also takes 'auto'")
}

// ---- Conditions ----

/** Writes a condition key's value in front of a class. */
const WRITE_CONDITION: Record<keyof StyleCondition, (value: string | boolean) => string> = {
  on: (value) => `${value}:`,
  group: (value) => `group-${value}:`,
  peer: (value) => `peer-${value}:`,
  first: () => 'first:',
  last: () => 'last:',
  dark: () => 'dark:',
  from: (value) => `${value}:`,
  below: (value) => `max-${value}:`,
  part: (value) => `${value}:`,
}

/** The values each key of a condition takes, by key. */
const CONDITION_OPTIONS: Readonly<Record<string, readonly string[]>> = CONDITION_VALUES

/** In a development build, a key or a value the interface does not have stops the call. */
function checkCondition(condition: StyleCondition): void {
  if (!isDevelopment()) return
  for (const [key, value] of Object.entries(condition)) {
    // A key that is missing or false says nothing, the same as in the class.
    if (value === undefined || value === false) continue
    const flag = key === 'first' || key === 'last' || key === 'dark'
    const options = CONDITION_OPTIONS[key]
    if (flag ? typeof value === 'boolean' : options?.includes(value as string)) continue
    throw new Error(
      options
        ? `cm.when({ ${key}: ${show(value)} }): ${show(value)} is not a value '${key}' takes. It takes ${options.map((name) => `'${name}'`).join(', ')}.`
        : `cm.when({ ${key}: ${show(value)} }): '${key}' is not a condition. A condition has on, group, peer, from, below, first, last, dark and part.`,
    )
  }
}

/**
 * Writes a condition in front of a class, in the order its keys are given.
 *
 * @param condition - The situation the style applies in.
 * @returns The class prefix, empty for no condition.
 */
export function conditionPrefix(condition: StyleCondition): string {
  checkCondition(condition)
  let prefix = ''
  const entries = Object.entries(condition) as [keyof StyleCondition, string | boolean][]
  for (const [key, value] of entries) {
    if (value === undefined || value === false) continue
    prefix += WRITE_CONDITION[key](value)
  }
  return prefix
}

/** The names of a key of a condition, the longer first, so `focus-within` is read before `focus`. */
const longestFirst = (values: readonly string[]): string =>
  [...values].sort((a, b) => b.length - a.length).join('|')

/**
 * A condition at the start of a class, as {@link CONDITION_VALUES} names its keys' values. Each
 * part is named after the key of the condition it is written under.
 */
const named = (key: keyof typeof CONDITION_VALUES): string => longestFirst(CONDITION_VALUES[key])
const CONDITION = new RegExp(
  `^(?:(?:group-(?<group>${named('group')}))|(?:peer-(?<peer>${named('peer')}))` +
    `|(?:max-(?<below>${named('below')}))` +
    `|(?<state>first|last|dark|${named('on')}|${named('part')})|(?<from>${named('from')})):`,
)
/** The key each condition prefix is written under, and its value. */
function readCondition(match: RegExpMatchArray): [keyof StyleCondition, string | boolean] {
  const { group, peer, below, state, from } = match.groups ?? {}
  if (group) return ['group', group]
  if (peer) return ['peer', peer]
  if (below) return ['below', below]
  if (state === 'first' || state === 'last' || state === 'dark') return [state, true]
  if (state === 'placeholder' || state === 'selection') return ['part', state]
  return from ? ['from', from] : ['on', state ?? '']
}

/**
 * Splits the conditions off the front of a class.
 *
 * @param className - The class.
 * @returns The condition, with its keys in the order written, and the class without it; or
 *   `null` when a prefix is not a condition this interface has.
 */
function splitCondition(
  className: string,
): { readonly condition: StyleCondition; readonly rest: string } | null {
  const condition: StyleCondition = {}
  let rest = className
  for (;;) {
    const match = rest.match(CONDITION)
    if (!match) break
    const [key, value] = readCondition(match)
    // A class may name the element's state twice (`disabled:hover:`); one key holds one state.
    if (Object.hasOwn(condition, key)) return null
    Object.assign(condition, { [key]: value })
    rest = rest.slice(match[0].length)
  }
  // A prefix that is left over, such as `before:` or `[&>*]:`, is not a condition of this interface.
  if (/^(\w[\w-]*|\[[^\]]*\]):/.test(rest)) return null
  return { condition, rest }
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
  if (typeof value === 'string' && /^\d+\/\d+$/.test(value)) return `-${value}`
  return INVALID
}

/** Whether what is left of a class is `text`, or `text` followed by a value or a bracket. */
const endsHere = (rest: string, text: string): boolean =>
  rest === text || rest.startsWith(`${text}-`) || rest.startsWith(`${text}[`)

/** The side a class writes and how many characters it takes, the longest text first. */
function matchSide(
  arg: Side,
  work: string,
  utility: string,
): readonly [key: string, length: number] | null {
  const options = Object.entries(arg.options).sort((a, b) => b[1].length - a[1].length)
  for (const [key, text] of options) {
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
      value = read(arg, rest, colours)
      if (value === INVALID) return null
      present = false
    }
  } else {
    value = read(arg, rest, colours)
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
): readonly unknown[] | null {
  // A primitive whose options are whole class names is read by its text alone.
  if (spec.utility === '' && !spec.args.some(isSide)) {
    const key = read(spec.args[0], token, colours)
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
  if (outer) {
    const matched = matchSide(outer, work, spec.utility)
    if (matched) {
      work = work.slice(matched[1])
      slots.set(outer, { value: matched[0], present: true })
    } else if (isOptional(outer)) slots.set(outer, { value: outer.fallback, present: false })
    else return null
  }
  // A side that is the utility's name, or part of it, has taken the utility with it.
  const utilityTaken = outer !== undefined && slots.get(outer)?.present === true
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
  const alphaArg = spec.args.find((arg) => arg.kind === 'alpha')
  if (alphaArg) {
    const at = rest.lastIndexOf('/')
    const opacity = at === -1 ? '' : rest.slice(at + 1)
    if (at !== -1 && /^\d+$/.test(opacity)) {
      slots.set(alphaArg, { value: Number(opacity), present: true })
      rest = rest.slice(0, at)
    } else if (!isOptional(alphaArg)) return null
    else slots.set(alphaArg, { value: alphaArg.fallback, present: false })
  }
  const value = readValue(spec, rest, negative, colours)
  if (!value) return null
  const valueArg = spec.args.find((arg) => !isSide(arg) && arg.kind !== 'alpha')
  if (valueArg) slots.set(valueArg, value)
  if (negative && !value.present) return null
  const given = spec.args.map((arg) => slots.get(arg) ?? ABSENT)
  const last = given.map((slot) => slot.present).lastIndexOf(true)
  return given.slice(0, last + 1).map((slot) => (slot.present ? slot.value : undefined))
}

/** A spacing property written by hand: padding and margin. */
const SPACING_PROPERTY = /^(p|px|py|pt|pb|pl|pr|m|mx|my|mt|mb|ml|mr)-(.+)$/

/** Reads `p-3`, `-mt-2` and `mx-auto` into the call of `sp` that writes them. */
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
): ParsedPrimitive | null {
  return primitiveReadings(className, colours)[0] ?? null
}

/**
 * Every reading of a class: the one the table and the older members give under its own spelling,
 * or else one for each other spelling of it the table reads.
 *
 * @param className - One class, with any conditions.
 * @returns The readings, the table's first; empty for a class none of them reads.
 */
export function primitiveReadings(
  className: string,
  colours?: ReadonlySet<string>,
): readonly ParsedPrimitive[] {
  const own = readTable(className, colours)
  if (own) return [own]
  const readings: ParsedPrimitive[] = []
  for (const other of spellingsOf(className)) {
    const parsed = readTable(other, colours)
    if (parsed) readings.push(parsed)
  }
  return readings
}

/** The class as the table and the older members read it: under its own spelling only. */
function readTable(className: string, colours?: ReadonlySet<string>): ParsedPrimitive | null {
  const split = splitCondition(className)
  if (!split) return null
  const { condition, rest } = split
  const keys = Object.keys(condition)
  const only = (key: keyof StyleCondition): boolean => keys.length === 1 && keys[0] === key
  // Hiding from a width, or below it, is a member of its own.
  if (rest === 'hidden' && only('from')) {
    return { method: 'hiddenFrom', args: [condition.from], condition: {} }
  }
  if (rest === 'hidden' && only('below')) {
    return { method: 'hiddenBelow', args: [condition.below], condition: {} }
  }
  const spacing = readSpacing(rest)
  if (spacing) return { method: 'sp', args: spacing, condition }
  for (const [method, spec] of Object.entries(PRIMITIVE_SPECS)) {
    const args = readSpec(spec, rest, colours)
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
  const { rest } = split
  // What stands in front of the class: its conditions, as written.
  const head = token.slice(0, token.length - rest.length)
  const out: string[] = []
  const add = (other: string): void => {
    if (other !== rest && !out.includes(other)) out.push(head + other)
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
  const share = rest.match(BRACKET_SHARE)
  if (share) {
    const percent = (Number(share[2]) / 10 ** share[2].length) * 100
    if (Number.isInteger(percent)) add(`${share[1]}/${percent}`)
  }
  const full = rest.match(FULL)
  if (full) add(`${full[1]}-[100%]`)
  const placeholder = rest.match(/^placeholder-(.+)$/)
  if (placeholder) add(`placeholder:text-${placeholder[1]}`)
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
  number: [50, 0, 0.5, 95],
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
 * @param arg - The argument's entry in the table.
 * @returns The values, `undefined` first for an optional argument; or `null`.
 */
export function argDomain(arg: ArgSpec): readonly unknown[] | null {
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
      ]
    case 'color':
      // Every colour the table names, for a build to hand its styling tool. A CSS variable
      // cannot be listed: its names are the app's.
      return [...optional, ...COLOR_NAMES]
    case 'count':
      return [...optional, ...Array.from({ length: MOST_COUNT }, (_, index) => index + 1)]
    case 'side':
      return [...optional, ...Object.keys(arg.options)]
    case 'one': {
      const listed = arg.of
        .map(argDomain)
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
  return argDomain(arg) ?? [...optional, ...samples(arg)]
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
