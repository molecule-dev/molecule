/**
 * A class list read back into the calls that return exactly its classes, or, where the caller's
 * own build says two spellings are one rule, the calls for that spelling.
 *
 * @remarks
 * A tool that moves class text into ClassMap calls (a lint rule's message or fix, a migration)
 * asks this, so what it writes can never disagree with what the class map returns: every call is
 * made on the real map and must give back the class it was read from, or the class is `unread`.
 * What can be read is what {@link parsePrimitive} reads, the table and nothing beside it: a class
 * some other member happens to return (a component's own class string) is not a style primitive,
 * and is left unread. So is a colour the app adds, unless the caller passes the names its
 * workspace knows (`colours`): the table names the theme's roles and the standard palette.
 *
 * @module
 */

import { classMap } from './classMap.js'
import { type AppNames, type ParsedPrimitive, primitiveReadings } from './primitives.js'
import { type ArgSpec, PRIMITIVE_SPECS, type PrimitiveSpec } from './primitiveSpecs.js'

/**
 * Whether the caller's own styling build writes two class names as one rule, their names aside.
 * A class read under another spelling (`flex-shrink-0` for `shrink-0`) is returned only when this
 * says so; without it, a call is returned only for the very class it emits.
 */
export type SameRule = (written: string, emitted: string) => boolean

/** A class list as the calls that return it. */
export interface ClassListCalls {
  /** The calls, one per class, in the class list's order, written as a component writes them. */
  readonly calls: readonly string[]
  /** The classes the interface does not express, in order; empty when every class was read. */
  readonly unread: readonly string[]
}

/**
 * A member that returns several classes, read where all of them stand together in a class list.
 * `extra` holds classes that are written beside them and are left out with them: a declaration
 * no browser in use honours (`-ms-overflow-style`, which only Internet Explorer and the old Edge had).
 */
export interface ClassPhrase {
  readonly member: string
  readonly classes: readonly string[]
  readonly extra?: readonly string[]
}

/** The class phrases of the Tailwind class map. */
export const CLASS_PHRASES: readonly ClassPhrase[] = [
  {
    member: 'hideScrollbar',
    classes: classMap.hideScrollbar.split(/\s+/),
    extra: ['[-ms-overflow-style:none]'],
  },
]

/** A phrase's classes as the one text that stands for them in a class list. */
const phraseText = (phrase: ClassPhrase): string => phrase.classes.join(' ')

/**
 * Reads a list of class names with each phrase of {@link CLASS_PHRASES} that is in it as the one
 * text that stands for its call: the phrase's classes in the order its member writes them, where
 * the first of them stood. The classes it leaves out go with them.
 *
 * @param tokens - The class names of a list, in order.
 * @returns The class names, each phrase as one of them.
 */
export function foldClassPhrases(tokens: readonly string[]): readonly string[] {
  // Where a phrase stands, and the places it takes with it.
  const stands = new Map<number, string>()
  const leftOut = new Set<number>()
  for (const phrase of CLASS_PHRASES) {
    const found = phrase.classes.map((own) =>
      tokens.findIndex((token, at) => token === own && !leftOut.has(at)),
    )
    // The phrase is in the list where each of its classes is.
    if (found.includes(-1)) continue
    for (const at of found) leftOut.add(at)
    for (const own of phrase.extra ?? []) {
      const at = tokens.findIndex((token, index) => token === own && !leftOut.has(index))
      if (at !== -1) leftOut.add(at)
    }
    stands.set(Math.min(...found), phraseText(phrase))
  }
  return tokens.flatMap((token, at) =>
    stands.has(at) ? [stands.get(at) ?? ''] : leftOut.has(at) ? [] : [token],
  )
}

/**
 * Classes the Tailwind build accepts that draw nothing on their own: the switches of Tailwind 3,
 * which turned its transform and filter utilities on.
 *
 * @remarks
 * In Tailwind 4 each of those utilities sets its own property, and a switch only repeats variables
 * that are empty unless another class, or a stylesheet of the app's own, sets them. With nothing
 * set, Chromium computes `transform`, `filter` and `backdrop-filter` as `none` with the class as
 * without it. A tool that moves class text into ClassMap calls leaves these out; the primitives
 * have no member for them, as there is nothing to draw.
 */
export const DRAWS_NOTHING: readonly string[] = ['transform', 'filter', 'backdrop-filter']

/** An object's key as source text: bare where it is a name, in quotes where it is not (`'top-left'`). */
const keyShown = (key: string): string => (/^[A-Za-z_$][\w$]*$/.test(key) ? key : `'${key}'`)

/** A call's argument as source text: a string in quotes, a list in brackets, an object in braces. */
function shown(value: unknown): string {
  if (typeof value === 'string') return `'${value.replaceAll("'", "\\'")}'`
  if (Array.isArray(value)) return `[${value.map(shown).join(', ')}]`
  if (value === null || typeof value !== 'object') return String(value)
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
  return entries.length
    ? `{ ${entries.map(([key, entry]) => `${keyShown(key)}: ${shown(entry)}`).join(', ')} }`
    : '{}'
}

/** The keys of a condition that say something: one left out, or `false`, says none. */
function said(condition: ParsedPrimitive['condition']): [string, unknown][] {
  return Object.entries(condition).filter(([, value]) => value !== undefined && value !== false)
}

/**
 * What a call returns through the real class map.
 *
 * @param call - The call.
 * @returns The class, or `null` when the map does not take the call as written.
 */
function emitted(call: ParsedPrimitive): string | null {
  try {
    const view: object = said(call.condition).length ? classMap.when(call.condition) : classMap
    const member: unknown = Reflect.get(view, call.method)
    const out: unknown = typeof member === 'function' ? member(...call.args) : member
    return typeof out === 'string' ? out : null
  } catch (_error) {
    return null
  }
}

/**
 * The option that stands for a value a class leaves out, when the argument has one: `default`
 * for `rounded`, `both` for `resize`. A member that is a class of its own has the empty name.
 *
 * @param arg - The argument's entry in the table.
 * @returns The option, or `null` when the argument has none.
 */
function omittedOption(arg: ArgSpec): string | null {
  const parts: readonly ArgSpec[] = arg.kind === 'enum' ? [arg] : arg.kind === 'one' ? arg.of : []
  const options = parts.flatMap((part) =>
    part.kind === 'enum' ? Object.entries(part.options) : [],
  )
  const option = options.find(([name, text]) => text === '' || name === '')
  return option ? option[0] : null
}

/**
 * The arguments of a call as the interface takes them.
 *
 * @remarks
 * A class leaves out what an argument's default stands for. The interface may make that argument
 * optional (`shadow()`), or require the option itself (`cornerRadius('default')` for `rounded`):
 * the table says which, and a call the interface cannot take is not written.
 *
 * @param call - A class read into a call.
 * @returns Each argument as source text, in order; or `null` when the interface takes no such call.
 */
function writtenArgs(call: ParsedPrimitive): string[] | null {
  const spec = (PRIMITIVE_SPECS as Record<string, PrimitiveSpec | undefined>)[call.method]
  // `sp` and the members older than the table are written as they were read.
  if (!spec) return call.args.map(shown)
  const written: string[] = []
  for (const [index, arg] of spec.args.entries()) {
    const value = call.args[index]
    if (value !== undefined) written.push(shown(value))
    else if ('optional' in arg) {
      // Left out, unless an argument after it is given.
      if (call.args.slice(index + 1).some((later) => later !== undefined)) written.push('undefined')
      else break
    } else {
      const option = omittedOption(arg)
      if (option === null) return null
      // A member that is a class of its own takes no argument at all.
      if (option === '') break
      written.push(shown(option))
    }
  }
  return written
}

/**
 * Writes a call the way a component writes it: `cm.gap(1)`, `cm.prose`, or
 * `cm.when({ on: 'hover' }).textColor('primary', 10)`.
 *
 * @param call - A class read into a call.
 * @returns The call as source text, or `null` when the interface takes no such call.
 */
export function callSource(call: ParsedPrimitive): string | null {
  // The classes a member returns as several are read or called as that member is.
  const member: unknown = Reflect.get(classMap, call.method)
  if (call.phrase === true) {
    return `cm.${call.method}${typeof member === 'function' ? '()' : ''}`
  }
  const args = writtenArgs(call)
  if (args === null) return null
  // A member that is a class of its own is read, not called.
  if (typeof member !== 'function' && args.length) return null
  const access = `${call.method}${typeof member === 'function' ? `(${args.join(', ')})` : ''}`
  const condition = said(call.condition)
  const head = condition.length
    ? `cm.when({ ${condition.map(([key, value]) => `${key}: ${shown(value)}`).join(', ')} }).`
    : 'cm.'
  return `${head}${access}`
}

/**
 * Reads one class into the call that returns it, or `null` for a class the interface does not
 * express.
 *
 * @remarks
 * Made on the real map, the call must give back the very class. A colour in brackets with its type
 * written out (`border-[color:var(--line)]`) is the class without it. A class the table reads under
 * another spelling (`flex-shrink-0`, `z-[60]`) is returned as the call for that spelling only when
 * `same` says the caller's own build writes the two as one rule.
 *
 * @param token - One class, with any conditions.
 * @param colours - The colours of the caller's workspace the table does not name.
 * @param same - Whether the caller's build writes two class names as one rule.
 * @param app - The font families and styles the caller's workspace declares.
 * @returns The call, or `null`.
 */
export function classCallOf(
  token: string,
  colours?: ReadonlySet<string>,
  same?: SameRule,
  app?: AppNames,
): ParsedPrimitive | null {
  // A member that returns several classes, read where they all stand in the list.
  const phrase = CLASS_PHRASES.find((candidate) => phraseText(candidate) === token)
  if (phrase) return { method: phrase.member, args: [], condition: {}, phrase: true }
  for (const parsed of primitiveReadings(token, colours, app)) {
    const out = emitted(parsed)
    if (out === null) continue
    // A colour in brackets with its type written out (`border-[color:var(--line)]`) is the class
    // without it, as is a gradient with its own (`bg-[image:linear-gradient(…)]`).
    if (
      out === token ||
      out === token.replaceAll('[color:var(', '[var(') ||
      out === token.replace('[image:', '[')
    )
      return parsed
    if (same?.(token, out) === true) return parsed
  }
  return null
}

/**
 * The call that returns one class, written as a component writes a call, or `null` for a class
 * the interface does not express.
 *
 * @remarks
 * What a tool reads to name a call for a class written as text (a lint rule's message and fix), so
 * what it names can never disagree with what the class map returns.
 *
 * @example
 * ```ts
 * classCallSource('p-4') // "cm.sp('p', 4)"
 * classCallSource('rounded') // "cm.cornerRadius('default')"
 * classCallSource('hover:bg-primary/10') // "cm.when({ on: 'hover' }).bgColor('primary', 10)"
 * classCallSource('bg-emerald-500') // "cm.bgColor('emerald-500')"
 * classCallSource('bg-[var(--chart-color)]') // "cm.bgColor({ var: '--chart-color' })"
 * classCallSource('bg-accent', new Set(['accent'])) // "cm.bgColor('accent')"
 * classCallSource('flex-shrink-0', undefined, sameRule) // "cm.flexShrink(0)"
 * classCallSource('[scrollbar-width:none] [&::-webkit-scrollbar]:hidden') // "cm.hideScrollbar"
 * ```
 *
 * @remarks
 * The classes a member returns as several of them ({@link CLASS_PHRASES}) are read where they all
 * stand in one class list, as the one call that returns them.
 * @param token - One class, with any conditions.
 * @param colours - The colours of the caller's workspace the table does not name, such as the ones
 *   its stylesheet declares (`--color-accent`); without them a class naming one is left unread.
 * @param same - Whether the caller's build writes two class names as one rule; without it a class
 *   under another spelling is left unread.
 * @param app - The font families and styles the caller's workspace declares; without them a class
 *   naming one is left unread.
 * @returns The call as source text, or `null`.
 */
export function classCallSource(
  token: string,
  colours?: ReadonlySet<string>,
  same?: SameRule,
  app?: AppNames,
): string | null {
  const call = classCallOf(token, colours, same, app)
  return call ? callSource(call) : null
}

/**
 * Reads a class list into the calls that return exactly its classes, in the same order.
 *
 * @example
 * ```ts
 * classListCalls('bg-surface rounded-xl hover:bg-primary/10')
 * // { calls: ["cm.bgColor('surface')", "cm.cornerRadius('xl')", "cm.when({ on: 'hover' }).bgColor('primary', 10)"], unread: [] }
 * classListCalls('overflow-x-auto [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden')
 * // { calls: ["cm.overflow('auto', 'x')", "cm.hideScrollbar"], unread: [] }
 * ```
 * @param classList - The class list: one or more classes separated by spaces.
 * @param colours - The colours of the caller's workspace the table does not name.
 * @param same - Whether the caller's build writes two class names as one rule; without it a class
 *   under another spelling is left unread.
 * @param app - The font families and styles the caller's workspace declares.
 * @returns The calls, and the classes the interface does not express.
 */
export function classListCalls(
  classList: string,
  colours?: ReadonlySet<string>,
  same?: SameRule,
  app?: AppNames,
): ClassListCalls {
  const calls: string[] = []
  const unread: string[] = []
  // The classes a member returns as several of them are read where they all stand here.
  const tokens = foldClassPhrases(classList.split(/\s+/).filter(Boolean))
  for (const token of tokens) {
    const call = classCallSource(token, colours, same, app)
    if (call) calls.push(call)
    else unread.push(token)
  }
  return { calls, unread }
}
