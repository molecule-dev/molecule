/**
 * The default iCalendar provider.
 *
 * @module
 */

import type { ICalendarProvider } from '@molecule/api-icalendar'

import { invalidInput } from './errors.js'
import { generateCalendar, generateInviteText } from './generate.js'
import { parseCalendar } from './parse.js'
import { DEFAULT_PROD_ID, type DefaultICalendarOptions } from './types.js'

/**
 * Creates a provider with custom options (your own `PRODID`, a fixed clock).
 *
 * @param options - Provider options.
 * @returns The provider, ready for `setProvider()`.
 * @throws {ICalendarError} When `prodId` is empty or `now` is not a function.
 */
export const createProvider = (options: DefaultICalendarOptions = {}): ICalendarProvider => {
  const prodId = options.prodId ?? DEFAULT_PROD_ID
  if (typeof prodId !== 'string' || !prodId.trim())
    throw invalidInput('prodId', 'must be a non-empty string.')
  const now = options.now ?? ((): Date => new Date())
  if (typeof now !== 'function') throw invalidInput('now', 'must be a function returning a Date.')
  const ctx = { prodId, now }
  return {
    name: 'default',
    generate: (calendar) => generateCalendar(calendar, ctx),
    generateInvite: (event, method) => generateInviteText(event, method ?? 'REQUEST', ctx),
    parse: (ics) => parseCalendar(ics),
  }
}

/**
 * The default provider: bond it with `setProvider(provider)` from
 * `@molecule/api-icalendar`.
 */
export const provider: ICalendarProvider = createProvider()
