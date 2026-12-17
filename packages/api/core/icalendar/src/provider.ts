/**
 * iCalendar bond accessor and convenience functions.
 *
 * A bond package (e.g. `@molecule/api-icalendar-default`) exports a
 * `provider`; the application bonds it with `setProvider()` at startup and
 * calls `generate()`, `generateInvite()` and `parse()` from anywhere.
 *
 * @module
 */

import {
  bond,
  expectBond,
  get as bondGet,
  isBonded,
  require as bondRequire,
} from '@molecule/api-bond'

import type {
  ICalCalendarOptions,
  ICalendarProvider,
  ICalEvent,
  ICalParsedCalendar,
} from './types.js'

/** The bond category iCalendar providers are registered under. */
export const BOND_TYPE = 'icalendar'
expectBond(BOND_TYPE)

/**
 * Registers an iCalendar provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The iCalendar provider implementation to bond.
 */
export const setProvider = (provider: ICalendarProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded iCalendar provider, or `undefined` when none is bonded.
 * Use `requireProvider()` (or the convenience functions) on paths that need one.
 *
 * @returns The bonded iCalendar provider, or `undefined`.
 */
export const getProvider = (): ICalendarProvider | undefined => {
  return bondGet<ICalendarProvider>(BOND_TYPE)
}

/**
 * Checks whether an iCalendar provider is currently bonded.
 *
 * @returns `true` if an iCalendar provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded iCalendar provider, throwing if none is bonded.
 *
 * @returns The bonded iCalendar provider.
 * @throws {Error} If no iCalendar provider has been bonded.
 */
export const requireProvider = (): ICalendarProvider => {
  try {
    return bondRequire<ICalendarProvider>(BOND_TYPE)
  } catch (error) {
    throw new Error(
      "No 'icalendar' provider bonded. Call setProvider(provider) at startup with a bond such as " +
        "`import { provider } from '@molecule/api-icalendar-default'`.",
      { cause: error },
    )
  }
}

/**
 * Serializes a calendar (feed or file download) to RFC 5545 `.ics` text with
 * the bonded provider.
 *
 * @param calendar - Calendar properties and events.
 * @returns The `.ics` text (CRLF line endings).
 * @throws {Error} If no provider is bonded or an event is invalid.
 */
export const generate = (calendar: ICalCalendarOptions): string => {
  return requireProvider().generate(calendar)
}

/**
 * Serializes one event as an email-ready invitation (`REQUEST`, default) or
 * cancellation (`CANCEL`) with the bonded provider.
 *
 * @param event - The meeting; needs `organizer` and at least one attendee.
 * @param method - `'REQUEST'` (invite or update) or `'CANCEL'`.
 * @returns The `.ics` text (CRLF line endings).
 * @throws {Error} If no provider is bonded or the event is invalid.
 */
export const generateInvite = (event: ICalEvent, method?: 'REQUEST' | 'CANCEL'): string => {
  return requireProvider().generateInvite(event, method)
}

/**
 * Parses `.ics` text with the bonded provider.
 *
 * @param ics - The file contents.
 * @returns The calendar properties and its events.
 * @throws {Error} If no provider is bonded or the text is not iCalendar.
 */
export const parse = (ics: string): ICalParsedCalendar => {
  return requireProvider().parse(ics)
}
