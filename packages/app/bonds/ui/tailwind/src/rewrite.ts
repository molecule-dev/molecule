/**
 * A class list read back into the calls that return exactly its classes.
 *
 * @remarks
 * A tool that moves class text into ClassMap calls (a lint rule's message or fix, a migration)
 * asks this, so what it writes can never disagree with what the class map returns: every call is
 * made on the real map and must give back the class it was read from, or the class is `unread`.
 * The spelling of a utility is read in {@link parsePrimitive}; this module adds the members older
 * than that table and writes the result as a component writes a call.
 *
 * @module
 */

import { classMap } from './classMap.js'
import { type ParsedPrimitive, parsePrimitive } from './primitives.js'

/** A class list as the calls that return it. */
export interface ClassListCalls {
  /** The calls, one per class, in the class list's order, written as a component writes them. */
  readonly calls: readonly string[]
  /** The classes the interface does not express, in order; empty when every class was read. */
  readonly unread: readonly string[]
}

/** A call's argument as source text: a string in quotes, a list in brackets, an object in braces. */
function shown(value: unknown): string {
  if (typeof value === 'string') return `'${value.replaceAll("'", "\\'")}'`
  if (Array.isArray(value)) return `[${value.map(shown).join(', ')}]`
  if (value === null || typeof value !== 'object') return String(value)
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined)
  return entries.length
    ? `{ ${entries.map(([key, entry]) => `${key}: ${shown(entry)}`).join(', ')} }`
    : '{}'
}

/** The keys of a condition that say something: one left out, or `false`, says none. */
function said(condition: ParsedPrimitive['condition']): [string, unknown][] {
  return Object.entries(condition).filter(([, value]) => value !== undefined && value !== false)
}

/**
 * Writes a call the way a component writes it: `cm.gap(1)`, or `cm.when({ on: 'hover' }).textColor('primary', 10)`.
 *
 * @param call - A class read into a call.
 * @returns The call as source text.
 */
export function callSource(call: ParsedPrimitive): string {
  // The arguments up to the last one given: a left-out trailing argument is left out in the call.
  const last = call.args.reduce<number>((at, arg, index) => (arg === undefined ? at : index), -1)
  const args = call.args
    .slice(0, last + 1)
    .map((arg) => (arg === undefined ? 'undefined' : shown(arg)))
  const condition = said(call.condition)
  const head = condition.length
    ? `cm.when({ ${condition.map(([key, value]) => `${key}: ${shown(value)}`).join(', ')} }).`
    : 'cm.'
  return `${head}${call.method}(${args.join(', ')})`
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

/** The values tried as the one argument of a member older than the table, to find the class it returns. */
const ONE_ARGUMENTS: readonly unknown[] = [
  'primary',
  'secondary',
  'success',
  'warning',
  'error',
  'danger',
  'info',
  'neutral',
  'xs',
  'sm',
  'md',
  'lg',
  'xl',
  '2xl',
  '3xl',
  '4xl',
  '5xl',
  '6xl',
  'sans',
  'serif',
  'mono',
  'normal',
  'bold',
  'medium',
  'semibold',
  'light',
  'extrabold',
  'black',
  'thin',
  'left',
  'center',
  'right',
  'start',
  'end',
  'baseline',
  'auto',
  'full',
  'none',
  '0',
  '1',
  '2',
  '3',
  'solid',
  'outline',
  'ghost',
  'link',
  'elevated',
  'flat',
  'row',
  'col',
  'column',
  'wrap',
  'nowrap',
]
const SIDES: readonly string[] = ['t', 'r', 'b', 'l', 'x', 'y']
const STEPS: readonly number[] = [0, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4, 5, 6, 8, 10, 12, 16, 20, 24]

/** The members older than the table, by the class they return, once they are found. */
let olderByClass: ReadonlyMap<string, ParsedPrimitive> | null = null

/**
 * The members older than the table that are one class of their own (`cm.textPrimary`, `cm.flex1`),
 * by the class they return. Built on first use, and only from calls the real map answers.
 */
function olderMembers(): ReadonlyMap<string, ParsedPrimitive> {
  if (olderByClass) return olderByClass
  const found = new Map<string, ParsedPrimitive>()
  const record = (call: ParsedPrimitive): void => {
    const token = emitted(call)
    // A class the table already reads is read as a primitive: one way to write a class.
    if (token && !/\s/.test(token) && parsePrimitive(token) === null && !found.has(token))
      found.set(token, call)
  }
  for (const method of Object.keys(classMap)) {
    if (method === 'when' || method === 'cn') continue
    const member: unknown = Reflect.get(classMap, method)
    if (typeof member !== 'function') record({ method, args: [], condition: {} })
    for (const value of ONE_ARGUMENTS) record({ method, args: [value], condition: {} })
    for (const side of SIDES)
      for (const step of STEPS) record({ method, args: [side, step], condition: {} })
  }
  olderByClass = found
  return found
}

/**
 * Reads one class into the call that returns it, or `null` for a class the interface does not
 * express.
 *
 * @param token - One class, with any conditions.
 * @returns The call, or `null`.
 */
export function classCallOf(token: string): ParsedPrimitive | null {
  const parsed = parsePrimitive(token)
  if (parsed && emitted(parsed) === token) return parsed
  const call = olderMembers().get(token)
  return call && emitted(call) === token ? call : null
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
 * classCallSource('hover:bg-primary/10') // "cm.when({ on: 'hover' }).bgColor('primary', 10)"
 * ```
 *
 * @param token - One class, with any conditions.
 * @returns The call as source text, or `null`.
 */
export function classCallSource(token: string): string | null {
  const call = classCallOf(token)
  return call ? callSource(call) : null
}

/**
 * Reads a class list into the calls that return exactly its classes, in the same order.
 *
 * @example
 * ```ts
 * classListCalls('bg-surface rounded-xl hover:bg-primary/10')
 * // { calls: ["cm.bgColor('surface')", "cm.cornerRadius('xl')", "cm.when({ on: 'hover' }).bgColor('primary', 10)"], unread: [] }
 * ```
 * @param classList - The class list: one or more classes separated by spaces.
 * @returns The calls, and the classes the interface does not express.
 */
export function classListCalls(classList: string): ClassListCalls {
  const calls: string[] = []
  const unread: string[] = []
  for (const token of classList.split(/\s+/).filter(Boolean)) {
    const call = classCallSource(token)
    if (call) calls.push(call)
    else unread.push(token)
  }
  return { calls, unread }
}
