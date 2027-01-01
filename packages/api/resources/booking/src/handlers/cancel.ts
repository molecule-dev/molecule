import { findById, updateMany } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { authorizeBookingAction } from '../authorizers/index.js'
import type { BookingRow, BookingStatus, CancelBookingInput } from '../types.js'
import { STATUS_TRANSITIONS } from '../types.js'
import { toBooking } from '../utilities.js'

/**
 * Cancels a booking atomically from valid states. Enforces owner-only access
 * by default, or delegates to a registered {@link BookingAuthorizer}.
 * @param req - The request with `params.id` and optional {@link CancelBookingInput} body.
 * @param res - The response object.
 */
export async function cancel(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('booking.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'booking.error.unauthorized',
    })
    return
  }

  const input = req.body as CancelBookingInput | undefined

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
      action: 'cancel',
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

    const allowedTransitions = STATUS_TRANSITIONS[row.status as BookingStatus]
    if (!allowedTransitions || !allowedTransitions.includes('cancelled')) {
      res.status(409).json({
        error: t(
          'booking.error.cannotCancel',
          { status: row.status },
          {
            defaultValue: "Booking cannot be cancelled from '{{status}}' status",
          },
        ),
        errorKey: 'booking.error.cannotCancel',
      })
      return
    }

    const now = new Date().toISOString()
    const metadata = { ...booking.metadata }
    if (input?.reason) metadata.cancellationReason = input.reason
    const savedMetadata = Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null

    const updateResult = await updateMany(
      'bookings',
      [
        { field: 'id', operator: '=', value: row.id },
        { field: 'status', operator: '=', value: row.status },
      ],
      {
        status: 'cancelled',
        metadata: savedMetadata,
        updatedAt: now,
      },
    )

    if (!updateResult || updateResult.affected < 1) {
      const current = await findById<BookingRow>('bookings', row.id)
      const currentStatus =
        current?.status && current.status !== row.status ? current.status : 'concurrent'
      res.status(409).json({
        error: t(
          'booking.error.cannotCancel',
          { status: currentStatus },
          {
            defaultValue: "Booking cannot be cancelled from '{{status}}' status",
          },
        ),
        errorKey: 'booking.error.cannotCancel',
      })
      return
    }

    const updatedRow: BookingRow = {
      ...row,
      status: 'cancelled',
      metadata: savedMetadata,
      updatedAt: now,
    }

    logger.debug('Booking cancelled', { bookingId: row.id, userId, reason: input?.reason })

    res.json(toBooking(updatedRow))
  } catch (error) {
    logger.error('Failed to cancel booking', { bookingId: req.params.id, error })
    res.status(500).json({
      error: t('booking.error.cancelFailed', undefined, {
        defaultValue: 'Failed to cancel booking',
      }),
      errorKey: 'booking.error.cancelFailed',
    })
  }
}
