/**
 * Validation of caller-supplied recurrence rules (RFC 5545 §3.3.10), so a
 * malformed or hostile `rrule` is refused instead of written.
 *
 * @module
 */

import { parseICalDate, parseICalDateTime } from './datetime.js'
import { invalidInput } from './errors.js'
import { assertNoControlChars } from './text.js'

const WEEKDAY = '(?:SU|MO|TU|WE|TH|FR|SA)'

/**
 * Builds a whole-value matcher for a comma-separated list.
 *
 * @param item - Regex source for one item.
 * @returns The list matcher.
 */
const list = (item: string): RegExp => new RegExp(`^${item}(?:,${item})*$`)

const SIGNED_1_53 = '[+-]?(?:[1-9]|[1-4]\\d|5[0-3])'
const SIGNED_1_31 = '[+-]?(?:[1-9]|[12]\\d|3[01])'
const SIGNED_1_366 = '[+-]?(?:[1-9]|[1-9]\\d|[12]\\d\\d|3[0-5]\\d|36[0-6])'

/** Allowed rule parts and the pattern each value must match. */
const RULE_PARTS: Readonly<Record<string, RegExp>> = {
  FREQ: /^(?:SECONDLY|MINUTELY|HOURLY|DAILY|WEEKLY|MONTHLY|YEARLY)$/,
  UNTIL: /^\d{8}(?:T\d{6}Z?)?$/,
  COUNT: /^[1-9]\d{0,8}$/,
  INTERVAL: /^[1-9]\d{0,8}$/,
  BYSECOND: list('(?:[0-5]?\\d|60)'),
  BYMINUTE: list('[0-5]?\\d'),
  BYHOUR: list('(?:[01]?\\d|2[0-3])'),
  BYDAY: list(`(?:(?:${SIGNED_1_53})?${WEEKDAY})`),
  BYMONTHDAY: list(SIGNED_1_31),
  BYYEARDAY: list(SIGNED_1_366),
  BYWEEKNO: list(SIGNED_1_53),
  BYMONTH: list('(?:0?[1-9]|1[0-2])'),
  BYSETPOS: list(SIGNED_1_366),
  WKST: new RegExp(`^${WEEKDAY}$`),
}

/** A validated rule. */
export interface ValidatedRRule {
  /** The normalized `RRULE` value (upper-cased, no `RRULE:` prefix). */
  value: string
  /** The raw `UNTIL` value, when present. */
  until?: string
}

/**
 * Validates and normalizes a recurrence rule: no control characters, only
 * RFC 5545 rule parts with well-formed values, `FREQ` present, no part
 * repeated, and not both `UNTIL` and `COUNT`.
 *
 * @param input - The rule, with or without an `RRULE:` prefix.
 * @param field - Input path for error messages.
 * @returns The normalized rule and its `UNTIL`.
 * @throws {ICalendarError} When the rule is malformed.
 */
export const validateRRule = (input: string, field: string): ValidatedRRule => {
  if (typeof input !== 'string')
    throw invalidInput(field, 'must be a string such as "FREQ=WEEKLY;COUNT=10".')
  assertNoControlChars(input, field)
  const body = input.trim().replace(/^RRULE:/i, '')
  if (!body)
    throw invalidInput(field, 'is empty. Pass a rule such as "FREQ=WEEKLY;COUNT=10" or omit it.')
  const seen = new Map<string, string>()
  for (const part of body.split(';')) {
    const eq = part.indexOf('=')
    const key = part.slice(0, eq).trim().toUpperCase()
    const value = part
      .slice(eq + 1)
      .trim()
      .toUpperCase()
    const pattern = RULE_PARTS[key]
    if (eq < 1 || !pattern) {
      throw invalidInput(field, `has an unknown or malformed rule part "${part.slice(0, 40)}".`)
    }
    if (seen.has(key)) throw invalidInput(field, `repeats ${key}.`)
    if (!pattern.test(value))
      throw invalidInput(field, `has an invalid ${key} value "${value.slice(0, 40)}".`)
    if (
      key === 'UNTIL' &&
      !(value.length === 8 ? parseICalDate(value) : parseICalDateTime(value))
    ) {
      throw invalidInput(field, `has an invalid UNTIL value "${value}": no such date or time.`)
    }
    seen.set(key, value)
  }
  if (!seen.has('FREQ')) throw invalidInput(field, 'needs FREQ, e.g. "FREQ=WEEKLY;BYDAY=MO".')
  if (seen.has('UNTIL') && seen.has('COUNT'))
    throw invalidInput(field, 'cannot have both UNTIL and COUNT.')
  const value = [...seen].map(([key, partValue]) => `${key}=${partValue}`).join(';')
  const until = seen.get('UNTIL')
  return until ? { value, until } : { value }
}
