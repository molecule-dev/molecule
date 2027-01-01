import { create as dbCreate, deleteById, findMany } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { authorizeBookingAction } from '../authorizers/index.js'
import { BookingConflictError, withOptionalTransaction, withResourceLock } from '../concurrency.js'
import { isValidDateString, MAX_BOOKING_DURATION_MINUTES } from '../dateValidation.js'
import type { BookingRow, CreateBookingInput } from '../types.js'
import { computeEndTime, toBooking } from '../utilities.js'

/**
 * Creates a new booking for the authenticated user.
 * Validates authorization and ensures no conflicting bookings exist for the requested time slot.
 * @param req - The request with {@link CreateBookingInput} body.
 * @param res - The response object.
 */
export async function book(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('booking.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'booking.error.unauthorized',
    })
    return
  }

  const input = (req.body ?? {}) as CreateBookingInput

  if (
    typeof input.resourceType !== 'string' ||
    !input.resourceType ||
    typeof input.resourceId !== 'string' ||
    !input.resourceId ||
    !isValidDateString(input.startTime) ||
    input.duration == null
  ) {
    res.status(400).json({
      error: t('booking.error.fieldsRequired', undefined, {
        defaultValue: 'resourceType, resourceId, startTime, and duration are required',
      }),
      errorKey: 'booking.error.fieldsRequired',
    })
    return
  }

  if (
    typeof input.duration !== 'number' ||
    !Number.isInteger(input.duration) ||
    input.duration < 1 ||
    input.duration > MAX_BOOKING_DURATION_MINUTES
  ) {
    res.status(400).json({
      error: t('booking.error.invalidDuration', undefined, {
        defaultValue: 'Duration must be at least 1 minute',
      }),
      errorKey: 'booking.error.invalidDuration',
    })
    return
  }

  const endTime = computeEndTime(input.startTime, input.duration)

  try {
    const decision = await authorizeBookingAction({
      action: 'book',
      userId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
    })

    if (decision === 'not_found') {
      res.status(404).json({
        error: t('resource.error.notFound', undefined, {
          defaultValue: 'Not found.',
        }),
        errorKey: 'resource.error.notFound',
      })
      return
    }

    if (decision === 'deny') {
      res.status(403).json({
        error: t('booking.error.forbidden', undefined, {
          defaultValue: 'You do not have access to this booking',
        }),
        errorKey: 'booking.error.forbidden',
      })
      return
    }

    const created = await withResourceLock(input.resourceType, input.resourceId, () =>
      withOptionalTransaction(async ({ inTransaction, hasRealPool }) => {
        // Check for conflicts: active bookings that overlap the requested slot
        const existingRows = await findMany<BookingRow>('bookings', {
          where: [
            { field: 'resourceType', operator: '=', value: input.resourceType },
            { field: 'resourceId', operator: '=', value: input.resourceId },
            { field: 'startTime', operator: '<', value: endTime },
            { field: 'endTime', operator: '>', value: input.startTime },
          ],
        })

        const hasConflict = existingRows.some((b) => b.status !== 'cancelled')
        if (hasConflict) {
          throw new BookingConflictError()
        }

        const result = await dbCreate<BookingRow>('bookings', {
          userId,
          resourceType: input.resourceType,
          resourceId: input.resourceId,
          status: 'pending',
          startTime: input.startTime,
          endTime,
          duration: input.duration,
          notes: input.notes ?? null,
          metadata: input.metadata ? JSON.stringify(input.metadata) : null,
        })

        const row = result.data!

        // Post-insert overlap verification against real databases: if another
        // writer committed an overlapping slot concurrently, roll back or
        // compensate immediately and reject with 409.
        if (hasRealPool && row?.id) {
          const overlappingAfterInsert = await findMany<BookingRow>('bookings', {
            where: [
              { field: 'resourceType', operator: '=', value: input.resourceType },
              { field: 'resourceId', operator: '=', value: input.resourceId },
              { field: 'startTime', operator: '<', value: endTime },
              { field: 'endTime', operator: '>', value: input.startTime },
            ],
          })
          const peerConflict = overlappingAfterInsert.some(
            (b) => b.id !== row.id && b.status !== 'cancelled',
          )
          if (peerConflict) {
            if (!inTransaction) {
              await deleteById('bookings', row.id)
            }
            throw new BookingConflictError()
          }
        }

        return row
      }),
    )

    logger.debug('Booking created', { bookingId: created.id, userId })

    res.status(201).json(toBooking(created))
  } catch (error) {
    if (error instanceof BookingConflictError) {
      res.status(409).json({
        error: t('booking.error.conflict', undefined, {
          defaultValue: 'The requested time slot is not available',
        }),
        errorKey: 'booking.error.conflict',
      })
      return
    }
    logger.error('Failed to create booking', { userId, error })
    res.status(500).json({
      error: t('booking.error.createFailed', undefined, {
        defaultValue: 'Failed to create booking',
      }),
      errorKey: 'booking.error.createFailed',
    })
  }
}
