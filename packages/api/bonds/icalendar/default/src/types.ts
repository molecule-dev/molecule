/**
 * Options for the default iCalendar bond.
 *
 * @module
 */

/**
 * Options for `createProvider()`.
 */
export interface DefaultICalendarOptions {
  /**
   * `PRODID` written when a calendar gives none. Use your product's
   * formal public identifier, e.g. `-//Example Inc//Bookings//EN`.
   * Defaults to {@link DEFAULT_PROD_ID}.
   */
  prodId?: string
  /**
   * Clock for `DTSTAMP` when an event gives no `stamp`. Defaults to the
   * current time; tests pass a fixed date for byte-identical output.
   */
  now?: () => Date
}

/** The `PRODID` this bond writes by default. */
export const DEFAULT_PROD_ID = '-//Molecule Dev//api-icalendar-default//EN'
