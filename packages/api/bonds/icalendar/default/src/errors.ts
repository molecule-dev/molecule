/**
 * The error the default iCalendar bond throws.
 *
 * @module
 */

/**
 * Why an {@link ICalendarError} was thrown.
 *
 * - `invalid-input` — `generate()` / `generateInvite()` received an event or
 *   calendar it cannot write as valid iCalendar (the message names the field
 *   and the fix).
 * - `invalid-ics` — `parse()` received text that is not iCalendar at all.
 */
export type ICalendarErrorCode = 'invalid-input' | 'invalid-ics'

/**
 * Thrown for input the bond refuses to write or cannot read. `field` names
 * the offending input (`events[0].attendees[1].email`) when there is one.
 */
export class ICalendarError extends Error {
  /** Why it was thrown. */
  readonly code: ICalendarErrorCode
  /** Path of the offending input field, when there is one. */
  readonly field?: string

  /**
   * Creates the error.
   *
   * @param code - Why it was thrown.
   * @param message - What is wrong and how to fix it.
   * @param field - Path of the offending input field.
   */
  constructor(code: ICalendarErrorCode, message: string, field?: string) {
    super(field ? `${field}: ${message}` : message)
    this.name = 'ICalendarError'
    this.code = code
    if (field !== undefined) this.field = field
  }
}

/**
 * Builds an `invalid-input` error for a field.
 *
 * @param field - Path of the offending input field.
 * @param message - What is wrong and how to fix it.
 * @returns The error, ready to throw.
 */
export const invalidInput = (field: string, message: string): ICalendarError =>
  new ICalendarError('invalid-input', message, field)
