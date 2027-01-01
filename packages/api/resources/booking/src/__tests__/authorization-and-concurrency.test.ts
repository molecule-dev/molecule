/**
 * Real-SQLite integration tests for `@molecule/api-resource-booking`:
 * 3-actor requester/approver/outsider authorization, missing target 404,
 * self-request 403, unauthorized transitions 403, atomic competing transition
 * races returning 409, repeated terminal actions returning 409, persistence
 * across reads, and default owner-only fallback.
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'
import { type DatabasePool, findById, findMany, setPool, setStore } from '@molecule/api-database'
import { createPool, createStore, translateDdlToSqlite } from '@molecule/api-database-sqlite'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import {
  clearBookingAuthorizers,
  registerBookingAuthorizer,
  unregisterBookingAuthorizer,
} from '../authorizers/index.js'
import { book } from '../handlers/book.js'
import { cancel } from '../handlers/cancel.js'
import { complete } from '../handlers/complete.js'
import { confirm } from '../handlers/confirm.js'
import { getById } from '../handlers/getById.js'
import { reschedule } from '../handlers/reschedule.js'
import type { Booking, BookingRow } from '../types.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const BOOKINGS_SQL = readFileSync(join(HERE, '..', '__setup__', 'bookings.sql'), 'utf8')

interface RecordedResponse {
  statusCode: number
  body: unknown
}

function makeReq(overrides: Partial<MoleculeRequest> = {}): MoleculeRequest {
  return {
    params: {},
    body: {},
    query: {},
    headers: {},
    ...overrides,
  } as MoleculeRequest
}

function makeRes(userId?: string): { res: MoleculeResponse; recorded: RecordedResponse } {
  const recorded: RecordedResponse = { statusCode: 200, body: undefined }
  const res = {
    locals: userId ? { session: { userId } } : {},
    status(code: number) {
      recorded.statusCode = code
      return this
    },
    json(payload: unknown) {
      recorded.body = payload
      return this
    },
    end() {
      return this
    },
  } as unknown as MoleculeResponse
  return { res, recorded }
}

async function applySqlStatements(pool: DatabasePool, pgDdl: string): Promise<void> {
  const translated = translateDdlToSqlite(pgDdl)
  const statements = translated
    .split(';')
    .map((s) => s.trim())
    .filter(
      (s) => s.length > 0 && !s.split('\n').every((l) => l.trim().startsWith('--') || !l.trim()),
    )
  for (const stmt of statements) {
    await pool.query(stmt)
  }
}

describe('@molecule/api-resource-booking real-SQLite authorization and atomic transitions', () => {
  let pool: DatabasePool

  beforeEach(async () => {
    clearBookingAuthorizers()
    pool = createPool({ path: ':memory:' })
    setPool(pool)
    setStore(createStore(pool))
    await applySqlStatements(pool, BOOKINGS_SQL)
  })

  afterEach(async () => {
    clearBookingAuthorizers()
    unbond('datastore')
    unbond('database')
    await pool.end()
  })

  it('enforces 3-actor requester/approver/outsider workflow with missing target 404, self-request 403, and persistence', async () => {
    const tools = new Map<string, { ownerId: string }>([['drill-1', { ownerId: 'approver-1' }]])

    registerBookingAuthorizer('tool', ({ action, userId, resourceId, booking }) => {
      const tool = tools.get(resourceId)
      if (!tool) return 'not_found'
      if (action === 'book') {
        return tool.ownerId === userId ? 'deny' : 'allow'
      }
      const isRequester = booking?.userId === userId
      const isApprover = tool.ownerId === userId
      if (action === 'confirm' || action === 'complete') return isApprover ? 'allow' : 'deny'
      if (action === 'reschedule') return isRequester ? 'allow' : 'deny'
      if (action === 'read' || action === 'cancel')
        return isRequester || isApprover ? 'allow' : 'deny'
      return 'deny'
    })

    // 1. Missing target -> 404
    const missingCall = makeRes('requester-1')
    await book(
      makeReq({
        body: {
          resourceType: 'tool',
          resourceId: 'nonexistent-tool',
          startTime: '2027-02-01T10:00:00.000Z',
          duration: 60,
        },
      }),
      missingCall.res,
    )
    expect(missingCall.recorded.statusCode).toBe(404)

    // 2. Self-request by tool owner -> 403
    const selfCall = makeRes('approver-1')
    await book(
      makeReq({
        body: {
          resourceType: 'tool',
          resourceId: 'drill-1',
          startTime: '2027-02-01T10:00:00.000Z',
          duration: 60,
        },
      }),
      selfCall.res,
    )
    expect(selfCall.recorded.statusCode).toBe(403)

    // 3. Requester books tool -> 201 pending
    const createCall = makeRes('requester-1')
    await book(
      makeReq({
        body: {
          resourceType: 'tool',
          resourceId: 'drill-1',
          startTime: '2027-02-01T10:00:00.000Z',
          duration: 60,
        },
      }),
      createCall.res,
    )
    expect(createCall.recorded.statusCode).toBe(201)
    const created = createCall.recorded.body as Booking
    expect(created.status).toBe('pending')
    expect(created.userId).toBe('requester-1')

    // 4. Overlapping booking for same tool is rejected with 409
    const overlapCall = makeRes('outsider-1')
    await book(
      makeReq({
        body: {
          resourceType: 'tool',
          resourceId: 'drill-1',
          startTime: '2027-02-01T10:30:00.000Z',
          duration: 60,
        },
      }),
      overlapCall.res,
    )
    expect(overlapCall.recorded.statusCode).toBe(409)

    // 5. Outsider denied on read and all transitions (403)
    for (const [handler, extraBody] of [
      [getById, {}],
      [confirm, {}],
      [complete, {}],
      [cancel, {}],
      [reschedule, { startTime: '2027-02-02T10:00:00.000Z' }],
    ] as const) {
      const out = makeRes('outsider-1')
      await handler(makeReq({ params: { id: created.id }, body: extraBody }), out.res)
      expect(out.recorded.statusCode).toBe(403)
    }

    // 6. Requester cannot confirm or complete own borrow request (403)
    const reqConfirm = makeRes('requester-1')
    await confirm(makeReq({ params: { id: created.id } }), reqConfirm.res)
    expect(reqConfirm.recorded.statusCode).toBe(403)

    // 7. Approver can read and confirm requester's booking -> 200 confirmed
    const appRead = makeRes('approver-1')
    await getById(makeReq({ params: { id: created.id } }), appRead.res)
    expect(appRead.recorded.statusCode).toBe(200)

    const appConfirm = makeRes('approver-1')
    await confirm(makeReq({ params: { id: created.id } }), appConfirm.res)
    expect(appConfirm.recorded.statusCode).toBe(200)
    expect((appConfirm.recorded.body as Booking).status).toBe('confirmed')

    // 8. Approver completes confirmed booking -> 200 completed
    const appComplete = makeRes('approver-1')
    await complete(makeReq({ params: { id: created.id } }), appComplete.res)
    expect(appComplete.recorded.statusCode).toBe(200)
    expect((appComplete.recorded.body as Booking).status).toBe('completed')

    // 9. Persisted state verified directly from SQLite and fresh getById
    const persistedRow = await findById<BookingRow>('bookings', created.id)
    expect(persistedRow?.status).toBe('completed')

    // 10. Repeated terminal actions all return 409
    for (const [handler, actor, body] of [
      [confirm, 'approver-1', {}],
      [complete, 'approver-1', {}],
      [cancel, 'approver-1', {}],
      [cancel, 'requester-1', {}],
      [reschedule, 'requester-1', { startTime: '2027-02-03T10:00:00.000Z' }],
    ] as const) {
      const terminal = makeRes(actor)
      await handler(makeReq({ params: { id: created.id }, body }), terminal.res)
      expect(terminal.recorded.statusCode).toBe(409)
    }
  })

  it('prevents competing concurrent transitions via atomic conditional updateMany (1 wins, loser gets 409)', async () => {
    let releaseBarrier!: () => void
    let arrived = 0
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })

    // Synchronize two concurrent callers right after findById so both observe status='pending'
    registerBookingAuthorizer('tool', async ({ action }) => {
      if (action === 'book') return 'allow' as const
      arrived += 1
      if (arrived === 2) releaseBarrier()
      await barrier
      return 'allow' as const
    })

    const createdRes = makeRes('requester-1')
    await book(
      makeReq({
        body: {
          resourceType: 'tool',
          resourceId: 'saw-1',
          startTime: '2027-03-01T10:00:00.000Z',
          duration: 60,
        },
      }),
      createdRes.res,
    )
    const bookingId = (createdRes.recorded.body as Booking).id

    // Race approver confirm vs requester cancel on the exact same pending booking
    const confirmCall = makeRes('approver-1')
    const cancelCall = makeRes('requester-1')

    await Promise.all([
      confirm(makeReq({ params: { id: bookingId } }), confirmCall.res),
      cancel(
        makeReq({ params: { id: bookingId }, body: { reason: 'Changed mind' } }),
        cancelCall.res,
      ),
    ])

    const statuses = [confirmCall.recorded.statusCode, cancelCall.recorded.statusCode].sort(
      (a, b) => a - b,
    )
    expect(statuses).toEqual([200, 409])

    const loserBody = (
      confirmCall.recorded.statusCode === 409 ? confirmCall.recorded.body : cancelCall.recorded.body
    ) as { errorKey: string }
    const expectedLoserKey =
      confirmCall.recorded.statusCode === 409
        ? 'booking.error.cannotConfirm'
        : 'booking.error.cannotCancel'
    expect(loserBody.errorKey).toBe(expectedLoserKey)

    // Persisted status matches the winner and was not overwritten by the loser
    const persisted = await findById<BookingRow>('bookings', bookingId)
    const expectedStatus = confirmCall.recorded.statusCode === 200 ? 'confirmed' : 'cancelled'
    expect(persisted?.status).toBe(expectedStatus)
  })

  it('prevents concurrent reschedule vs cancel race via atomic conditional updateMany', async () => {
    let releaseBarrier!: () => void
    let arrived = 0
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })

    registerBookingAuthorizer('tool', async ({ action }) => {
      if (action === 'book') return 'allow' as const
      arrived += 1
      if (arrived === 2) releaseBarrier()
      await barrier
      return 'allow' as const
    })

    const createdRes = makeRes('requester-1')
    await book(
      makeReq({
        body: {
          resourceType: 'tool',
          resourceId: 'ladder-1',
          startTime: '2027-03-02T10:00:00.000Z',
          duration: 60,
        },
      }),
      createdRes.res,
    )
    const bookingId = (createdRes.recorded.body as Booking).id

    const cancelCall = makeRes('approver-1')
    const rescheduleCall = makeRes('requester-1')

    await Promise.all([
      cancel(makeReq({ params: { id: bookingId } }), cancelCall.res),
      reschedule(
        makeReq({
          params: { id: bookingId },
          body: { startTime: '2027-03-03T12:00:00.000Z', duration: 90 },
        }),
        rescheduleCall.res,
      ),
    ])

    // Cancel ran first or reschedule ran first: if cancel won, reschedule MUST fail with 409
    const persisted = await findById<BookingRow>('bookings', bookingId)
    if (cancelCall.recorded.statusCode === 200) {
      if (rescheduleCall.recorded.statusCode === 200) {
        // Reschedule committed first while status was still pending, then cancel saw pending and also won.
        // Verify final status is cancelled (reschedule never resurrected a cancelled booking).
        expect(persisted?.status).toBe('cancelled')
      } else {
        expect(rescheduleCall.recorded.statusCode).toBe(409)
        expect(persisted?.status).toBe('cancelled')
        expect(persisted?.startTime).toBe('2027-03-02T10:00:00.000Z')
      }
    } else {
      expect(cancelCall.recorded.statusCode).toBe(409)
      expect(rescheduleCall.recorded.statusCode).toBe(200)
    }
  })

  it('preserves strict owner-only default behavior when no authorizer is registered', async () => {
    // Register and then unregister to confirm clean fallback to default policy
    registerBookingAuthorizer('room', () => 'allow')
    unregisterBookingAuthorizer('room')

    const createdRes = makeRes('owner-1')
    await book(
      makeReq({
        body: {
          resourceType: 'room',
          resourceId: 'room-101',
          startTime: '2027-04-01T10:00:00.000Z',
          duration: 60,
        },
      }),
      createdRes.res,
    )
    expect(createdRes.recorded.statusCode).toBe(201)
    const bookingId = (createdRes.recorded.body as Booking).id

    // Another user cannot read, confirm, cancel, or reschedule
    for (const [handler, body] of [
      [getById, {}],
      [confirm, {}],
      [cancel, {}],
      [reschedule, { startTime: '2027-04-02T10:00:00.000Z' }],
    ] as const) {
      const otherRes = makeRes('other-user')
      await handler(makeReq({ params: { id: bookingId }, body }), otherRes.res)
      expect(otherRes.recorded.statusCode).toBe(403)
    }

    // Owner can confirm and complete
    const ownerConfirm = makeRes('owner-1')
    await confirm(makeReq({ params: { id: bookingId } }), ownerConfirm.res)
    expect(ownerConfirm.recorded.statusCode).toBe(200)

    const ownerComplete = makeRes('owner-1')
    await complete(makeReq({ params: { id: bookingId } }), ownerComplete.res)
    expect(ownerComplete.recorded.statusCode).toBe(200)
  })

  it('serializes two concurrent overlapping book calls on the same resource (1x201 and 1x409)', async () => {
    let releaseBarrier!: () => void
    let arrived = 0
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })

    // Hold both callers inside authorization so both race into the slot check + insert simultaneously.
    registerBookingAuthorizer('tool', async () => {
      arrived += 1
      if (arrived === 2) releaseBarrier()
      await barrier
      return 'allow' as const
    })

    const reqA = makeRes('borrower-a')
    const reqB = makeRes('borrower-b')

    await Promise.all([
      book(
        makeReq({
          body: {
            resourceType: 'tool',
            resourceId: 'shared-planer-1',
            startTime: '2027-05-01T10:00:00.000Z',
            duration: 60,
          },
        }),
        reqA.res,
      ),
      book(
        makeReq({
          body: {
            resourceType: 'tool',
            resourceId: 'shared-planer-1',
            startTime: '2027-05-01T10:30:00.000Z',
            duration: 60,
          },
        }),
        reqB.res,
      ),
    ])

    const statuses = [reqA.recorded.statusCode, reqB.recorded.statusCode].sort((a, b) => a - b)
    expect(statuses).toEqual([201, 409])

    const loserBody = (
      reqA.recorded.statusCode === 409 ? reqA.recorded.body : reqB.recorded.body
    ) as { errorKey: string }
    expect(loserBody.errorKey).toBe('booking.error.conflict')

    const persisted = await findMany<BookingRow>('bookings', {
      where: [
        { field: 'resourceType', operator: '=', value: 'tool' },
        { field: 'resourceId', operator: '=', value: 'shared-planer-1' },
      ],
    })
    expect(persisted).toHaveLength(1)
  })

  it('prevents two concurrent reschedules on the same booking from both succeeding (1x200 and 1x409)', async () => {
    let releaseBarrier!: () => void
    let arrived = 0
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve
    })

    registerBookingAuthorizer('tool', async ({ action }) => {
      if (action === 'book') return 'allow' as const
      arrived += 1
      if (arrived === 2) releaseBarrier()
      await barrier
      return 'allow' as const
    })

    const createdRes = makeRes('requester-1')
    await book(
      makeReq({
        body: {
          resourceType: 'tool',
          resourceId: 'router-1',
          startTime: '2027-05-02T10:00:00.000Z',
          duration: 60,
        },
      }),
      createdRes.res,
    )
    const bookingId = (createdRes.recorded.body as Booking).id

    const resA = makeRes('requester-1')
    const resB = makeRes('requester-1')

    await Promise.all([
      reschedule(
        makeReq({
          params: { id: bookingId },
          body: { startTime: '2027-05-03T09:00:00.000Z', duration: 60 },
        }),
        resA.res,
      ),
      reschedule(
        makeReq({
          params: { id: bookingId },
          body: { startTime: '2027-05-04T14:00:00.000Z', duration: 90 },
        }),
        resB.res,
      ),
    ])

    const statuses = [resA.recorded.statusCode, resB.recorded.statusCode].sort((a, b) => a - b)
    expect(statuses).toEqual([200, 409])

    const loserBody = (
      resA.recorded.statusCode === 409 ? resA.recorded.body : resB.recorded.body
    ) as { errorKey: string }
    expect(loserBody.errorKey).toBe('booking.error.cannotReschedule')

    const winnerBody = (
      resA.recorded.statusCode === 200 ? resA.recorded.body : resB.recorded.body
    ) as Booking
    const persisted = await findById<BookingRow>('bookings', bookingId)
    expect(persisted?.startTime).toBe(winnerBody.startTime)
    expect(persisted?.duration).toBe(winnerBody.duration)
  })

  it('rejects confirm with 409 when a concurrent reschedule changes the slot after confirm authorization', async () => {
    let confirmAuthorized!: () => void
    const confirmReady = new Promise<void>((resolve) => {
      confirmAuthorized = resolve
    })
    let releaseConfirm!: () => void
    const allowConfirmCommit = new Promise<void>((resolve) => {
      releaseConfirm = resolve
    })

    registerBookingAuthorizer('tool', async ({ action }) => {
      if (action === 'confirm') {
        confirmAuthorized()
        await allowConfirmCommit
      }
      return 'allow' as const
    })

    const createdRes = makeRes('requester-1')
    await book(
      makeReq({
        body: {
          resourceType: 'tool',
          resourceId: 'sander-1',
          startTime: '2027-05-05T10:00:00.000Z',
          duration: 60,
        },
      }),
      createdRes.res,
    )
    const bookingId = (createdRes.recorded.body as Booking).id

    // Start confirm so it loads and authorizes the 10:00 slot, then pause before updateMany.
    const confirmCall = makeRes('approver-1')
    const confirmPromise = confirm(makeReq({ params: { id: bookingId } }), confirmCall.res)
    await confirmReady

    // Requester reschedules the pending booking to a completely different day before confirm commits.
    const rescheduleCall = makeRes('requester-1')
    await reschedule(
      makeReq({
        params: { id: bookingId },
        body: { startTime: '2027-05-10T16:00:00.000Z', duration: 120 },
      }),
      rescheduleCall.res,
    )
    expect(rescheduleCall.recorded.statusCode).toBe(200)

    // Now let confirm attempt to commit; conditional updateMany MUST reject with 409!
    releaseConfirm()
    await confirmPromise

    expect(confirmCall.recorded.statusCode).toBe(409)
    expect((confirmCall.recorded.body as { errorKey: string }).errorKey).toBe(
      'booking.error.cannotConfirm',
    )

    const persisted = await findById<BookingRow>('bookings', bookingId)
    expect(persisted?.status).toBe('pending')
    expect(persisted?.startTime).toBe('2027-05-10T16:00:00.000Z')
    expect(persisted?.duration).toBe(120)
  })
})
