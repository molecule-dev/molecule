import { findById, updateMany } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { authorizeBookingAction } from '../authorizers/index.js'
import type { BookingRow, BookingStatus } from '../types.js'
import { STATUS_TRANSITIONS } from '../types.js'
import { toBooking } from '../utilities.js'

/**
 * Confirms a pending booking atomically. Enforces owner-only access by default,
 * or delegates to a registered {@link BookingAuthorizer}.
 * @param req - The request with `params.id`.
 * @param res - The response object.
 */
export async function confirm(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('booking.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'booking.error.unauthorized',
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
      action: 'confirm',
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
    if (!allowedTransitions || !allowedTransitions.includes('confirmed')) {
      res.status(409).json({
        error: t(
          'booking.error.cannotConfirm',
          { status: row.status },
          {
            defaultValue: "Booking cannot be confirmed from '{{status}}' status",
          },
        ),
        errorKey: 'booking.error.cannotConfirm',
      })
      return
    }

    const now = new Date().toISOString()

    const updateResult = await updateMany(
      'bookings',
      [
        { field: 'id', operator: '=', value: row.id },
        { field: 'status', operator: '=', value: row.status },
      ],
      {
        status: 'confirmed',
        updatedAt: now,
      },
    )

    if (!updateResult || updateResult.affected < 1) {
      const current = await findById<BookingRow>('bookings', row.id)
      const currentStatus =
        current?.status && current.status !== row.status ? current.status : 'concurrent'
      res.status(409).json({
        error: t(
          'booking.error.cannotConfirm',
          { status: currentStatus },
          {
            defaultValue: "Booking cannot be confirmed from '{{status}}' status",
          },
        ),
        errorKey: 'booking.error.cannotConfirm',
      })
      return
    }

    const updatedRow: BookingRow = { ...row, status: 'confirmed', updatedAt: now }

    logger.debug('Booking confirmed', { bookingId: row.id, userId })

    res.json(toBooking(updatedRow))
  } catch (error) {
    logger.error('Failed to confirm booking', { bookingId: req.params.id, error })
    res.status(500).json({
      error: t('booking.error.confirmFailed', undefined, {
        defaultValue: 'Failed to confirm booking',
      }),
      errorKey: 'booking.error.confirmFailed',
    })
  }
}
