import { findById, findMany, updateMany } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { authorizeBookingAction } from '../authorizers/index.js'
import {
  BookingConflictError,
  buildConditionalWhere,
  nextUpdatedAt,
  withOptionalTransaction,
  withResourceLock,
} from '../concurrency.js'
import { isValidDateString, MAX_BOOKING_DURATION_MINUTES } from '../dateValidation.js'
import type { BookingRow, RescheduleBookingInput } from '../types.js'
import { computeEndTime, toBooking } from '../utilities.js'

/**
 * Reschedules a pending or confirmed booking atomically. Enforces owner-only access
 * by default, or delegates to a registered {@link BookingAuthorizer}.
 * @param req - The request with `params.id` and {@link RescheduleBookingInput} body.
 * @param res - The response object.
 */
export async function reschedule(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('booking.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'booking.error.unauthorized',
    })
    return
  }

  const input = (req.body ?? {}) as RescheduleBookingInput

  if (!isValidDateString(input.startTime)) {
    res.status(400).json({
      error: t('booking.error.startTimeRequired', undefined, {
        defaultValue: 'startTime is required for rescheduling',
      }),
      errorKey: 'booking.error.startTimeRequired',
    })
    return
  }

  if (
    input.duration !== undefined &&
    (typeof input.duration !== 'number' ||
      !Number.isInteger(input.duration) ||
      input.duration < 1 ||
      input.duration > MAX_BOOKING_DURATION_MINUTES)
  ) {
    res.status(400).json({
      error: t('booking.error.invalidDuration', undefined, {
        defaultValue: 'Duration must be at least 1 minute',
      }),
      errorKey: 'booking.error.invalidDuration',
    })
    return
  }

  try {
    const row = await findById<BookingRow>('bookings', req.params.id)

    if (!row) {
      res.status(404).json({
        error: t('booking.error.notFound', undefined, { defaultValue: 'Booking not found' }),
        errorKey: 'booking.error.notFound',
      })
      return
    }

    const booking = toBooking(row)
    const decision = await authorizeBookingAction({
      action: 'reschedule',
      userId,
      resourceType: row.resourceType,
      resourceId: row.resourceId,
      booking,
    })

    if (decision === 'not_found') {
      res.status(404).json({
        error: t('booking.error.notFound', undefined, { defaultValue: 'Booking not found' }),
        errorKey: 'booking.error.notFound',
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

    if (row.status !== 'pending' && row.status !== 'confirmed') {
      res.status(409).json({
        error: t(
          'booking.error.cannotReschedule',
          { status: row.status },
          {
            defaultValue: "Booking cannot be rescheduled from '{{status}}' status",
          },
        ),
        errorKey: 'booking.error.cannotReschedule',
      })
      return
    }

    const newDuration = input.duration ?? row.duration
    const newEndTime = computeEndTime(input.startTime, newDuration)
    const now = nextUpdatedAt(row.updatedAt)

    const outcome = await withResourceLock(row.resourceType, row.resourceId, () =>
      withOptionalTransaction(async ({ inTransaction, hasRealPool }) => {
        // Check for conflicts excluding the current booking
        const existingRows = await findMany<BookingRow>('bookings', {
          where: [
            { field: 'resourceType', operator: '=', value: row.resourceType },
            { field: 'resourceId', operator: '=', value: row.resourceId },
            { field: 'startTime', operator: '<', value: newEndTime },
            { field: 'endTime', operator: '>', value: input.startTime },
          ],
        })

        const hasConflict = existingRows.some((b) => b.id !== row.id && b.status !== 'cancelled')
        if (hasConflict) {
          throw new BookingConflictError()
        }

        const updateResult = await updateMany('bookings', buildConditionalWhere(row, true), {
          startTime: input.startTime,
          endTime: newEndTime,
          duration: newDuration,
          updatedAt: now,
        })

        if (!updateResult || updateResult.affected < 1) {
          return { updated: false as const }
        }

        // Post-update overlap verification against real databases: roll back
        // (or compensate when non-transactional) if another writer committed
        // an overlapping slot concurrently.
        if (hasRealPool) {
          const overlappingAfterUpdate = await findMany<BookingRow>('bookings', {
            where: [
              { field: 'resourceType', operator: '=', value: row.resourceType },
              { field: 'resourceId', operator: '=', value: row.resourceId },
              { field: 'startTime', operator: '<', value: newEndTime },
              { field: 'endTime', operator: '>', value: input.startTime },
            ],
          })
          const peerConflict = overlappingAfterUpdate.some(
            (b) => b.id !== row.id && b.status !== 'cancelled',
          )
          if (peerConflict) {
            if (!inTransaction) {
              await updateMany(
                'bookings',
                [
                  { field: 'id', operator: '=', value: row.id },
                  { field: 'updatedAt', operator: '=', value: now },
                ],
                {
                  startTime: row.startTime,
                  endTime: row.endTime,
                  duration: row.duration,
                  updatedAt: nextUpdatedAt(now),
                },
              )
            }
            throw new BookingConflictError()
          }
        }

        return { updated: true as const }
      }),
    )

    if (!outcome.updated) {
      const current = await findById<BookingRow>('bookings', row.id)
      const currentStatus =
        current?.status && current.status !== row.status ? current.status : 'concurrent'
      res.status(409).json({
        error: t(
          'booking.error.cannotReschedule',
          { status: currentStatus },
          {
            defaultValue: "Booking cannot be rescheduled from '{{status}}' status",
          },
        ),
        errorKey: 'booking.error.cannotReschedule',
      })
      return
    }

    const updatedRow: BookingRow = {
      ...row,
      startTime: input.startTime,
      endTime: newEndTime,
      duration: newDuration,
      updatedAt: now,
    }

    logger.debug('Booking rescheduled', { bookingId: row.id, userId })

    res.json(toBooking(updatedRow))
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
    logger.error('Failed to reschedule booking', { bookingId: req.params.id, error })
    res.status(500).json({
      error: t('booking.error.rescheduleFailed', undefined, {
        defaultValue: 'Failed to reschedule booking',
      }),
      errorKey: 'booking.error.rescheduleFailed',
    })
  }
}
