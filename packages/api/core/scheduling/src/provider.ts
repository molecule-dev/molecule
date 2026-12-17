/**
 * Scheduling bond accessor and convenience functions.
 *
 * Bond packages (e.g. `@molecule/api-scheduling-calcom`) export a `provider`;
 * the application bonds it with `setProvider()` at startup and calls the
 * convenience functions (or `requireProvider()` directly).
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
  AvailabilitySlot,
  AvailableSlotsParams,
  CreateBookingInput,
  RescheduleBookingParams,
  SchedulingBooking,
  SchedulingEventType,
  SchedulingProvider,
} from './types.js'

/** The bond category scheduling providers are registered under. */
export const BOND_TYPE = 'scheduling'
expectBond(BOND_TYPE)

/**
 * Registers a scheduling provider as the active singleton. Called once during
 * application startup with a bond package's `provider`.
 *
 * @param provider - The scheduling provider implementation to bond.
 */
export const setProvider = (provider: SchedulingProvider): void => {
  bond(BOND_TYPE, provider)
}

/**
 * Retrieves the bonded scheduling provider, or `undefined` when none is
 * bonded. Use `requireProvider()` on paths that must reach the service.
 *
 * @returns The bonded scheduling provider, or `undefined`.
 */
export const getProvider = (): SchedulingProvider | undefined => {
  return bondGet<SchedulingProvider>(BOND_TYPE)
}

/**
 * Checks whether a scheduling provider is currently bonded.
 *
 * @returns `true` if a scheduling provider is bonded.
 */
export const hasProvider = (): boolean => {
  return isBonded(BOND_TYPE)
}

/**
 * Retrieves the bonded scheduling provider, throwing if none is bonded.
 *
 * @returns The bonded scheduling provider.
 * @throws {Error} If no scheduling provider has been bonded.
 */
export const requireProvider = (): SchedulingProvider => {
  return bondRequire<SchedulingProvider>(BOND_TYPE)
}

/**
 * Lists the event types (bookable meeting kinds) of the authenticated account
 * through the bonded provider.
 *
 * @returns Every event type, hidden ones included.
 * @throws {Error} If no scheduling provider has been bonded or the service could not answer.
 */
export const listEventTypes = async (): Promise<SchedulingEventType[]> => {
  return requireProvider().listEventTypes()
}

/**
 * Lists the start times that can still be booked for an event type in a
 * range, through the bonded provider.
 *
 * @param params - The event type id, the range and the time zone to express slots in.
 * @returns The free slots in ascending start order; empty when none are free.
 * @throws {Error} If no scheduling provider has been bonded, a parameter is
 *   invalid, or the service could not answer.
 */
export const getAvailableSlots = async (
  params: AvailableSlotsParams,
): Promise<AvailabilitySlot[]> => {
  return requireProvider().getAvailableSlots(params)
}

/**
 * Books a meeting through the bonded provider.
 *
 * @param input - The event type id, start time, attendee and optional extras.
 * @returns The created booking — store its `uid`.
 * @throws {Error} If no scheduling provider has been bonded, the input is
 *   invalid, or the service refused the booking (e.g. the slot was taken).
 */
export const createBooking = async (input: CreateBookingInput): Promise<SchedulingBooking> => {
  return requireProvider().createBooking(input)
}

/**
 * Reads a booking through the bonded provider.
 *
 * @param bookingUid - The booking's uid.
 * @returns The booking, or `null` when no booking has that uid.
 * @throws {Error} If no scheduling provider has been bonded or the service could not answer.
 */
export const getBooking = async (bookingUid: string): Promise<SchedulingBooking | null> => {
  return requireProvider().getBooking(bookingUid)
}

/**
 * Moves a booking to a new start time through the bonded provider.
 *
 * @param bookingUid - The uid of the booking to move.
 * @param params - The new start time and an optional reason.
 * @returns The NEW booking, which has its own uid — store it in place of the old one.
 * @throws {Error} If no scheduling provider has been bonded, the booking cannot
 *   be moved (cancelled, rejected, unknown uid), or the new time is not free.
 */
export const rescheduleBooking = async (
  bookingUid: string,
  params: RescheduleBookingParams,
): Promise<SchedulingBooking> => {
  return requireProvider().rescheduleBooking(bookingUid, params)
}

/**
 * Cancels a booking through the bonded provider.
 *
 * @param bookingUid - The uid of the booking to cancel.
 * @param reason - Why it was cancelled; shown to the other party.
 * @throws {Error} If no scheduling provider has been bonded or the service
 *   refused the cancellation.
 */
export const cancelBooking = async (bookingUid: string, reason?: string): Promise<void> => {
  return requireProvider().cancelBooking(bookingUid, reason)
}
