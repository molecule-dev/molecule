/**
 * Tests for the `update` handler (`PATCH /devices/:id`).
 *
 * The handler writes what a client sends into the device row it owns. Every
 * value is read as `updatePropsSchema` defines it first: a value of another
 * type used to be stored as sent, and the push fan-out then read it.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MoleculeRequest } from '@molecule/api-resource'

const { mockUpdateById, mockTrack } = vi.hoisted(() => ({
  mockUpdateById: vi.fn(),
  mockTrack: vi.fn(),
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  updateById: mockUpdateById,
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn((key: string) => key),
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getAnalytics: () => ({ track: mockTrack }),
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}))

import { update } from '../handlers/update.js'

type Outcome =
  | { statusCode: 400 | 404; body: { error: string; errorKey: string } }
  | { statusCode: 200; body: { props: Record<string, unknown> } }

/** PATCH `body` to one device, and what the handler answered. */
async function patch(body: unknown): Promise<Outcome> {
  const request: MoleculeRequest = { body, params: { id: 'd1' }, query: {}, headers: {} }
  const response = await update({ name: 'device', tableName: 'devices' })(request)
  return response as Outcome
}

/** What was written to the table, without the timestamp. */
const stored = (): Record<string, unknown> => {
  const props = mockUpdateById.mock.calls[0]?.[2] as Record<string, unknown>
  const { updatedAt: _updatedAt, ...rest } = props
  return rest
}

describe('device update handler', () => {
  beforeEach(() => {
    mockUpdateById.mockReset()
    mockUpdateById.mockResolvedValue({ affected: 1 })
    mockTrack.mockReset()
    mockTrack.mockResolvedValue(undefined)
  })

  it('stores the fields it was given, each as its schema defines it', async () => {
    const body = { name: 'Phone', pushPlatform: 'fcm', hasPushSubscription: true }
    const response = await patch(body)
    expect(stored()).toEqual(body)
    expect(mockUpdateById.mock.calls[0]?.[0]).toBe('devices')
    expect(mockUpdateById.mock.calls[0]?.[1]).toBe('d1')
    expect(typeof (mockUpdateById.mock.calls[0]?.[2] as Record<string, unknown>).updatedAt).toBe(
      'string',
    )
    expect(response.statusCode).toBe(200)
    expect((response as { body: { props: Record<string, unknown> } }).body.props).toMatchObject(
      body,
    )
  })

  it('stores a push subscription of each kind, and none', async () => {
    for (const pushSubscription of [
      { endpoint: 'https://push.example.com/x', keys: { p256dh: 'a', auth: 'b' } },
      { registrationId: 'r', registrationType: 'FCM' },
      { registrationId: 'r' },
      null,
    ]) {
      mockUpdateById.mockClear()
      expect((await patch({ pushSubscription })).statusCode).toBe(200)
      expect(stored()).toEqual({ pushSubscription })
      expect(mockTrack).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'device.push_subscribed' }),
      )
    }
  })

  it('EXPLOIT BLOCKED: refuses a value that is not what its field holds, and stores nothing', async () => {
    // The old handler copied each allowed key as it arrived.
    for (const body of [
      { name: 123 },
      { name: { $ne: null } },
      { name: ['a', 'b'] },
      { name: null },
      { pushPlatform: 'sms' },
      { pushPlatform: null },
      { hasPushSubscription: 'yes' },
      { hasPushSubscription: 1 },
      { pushSubscription: 'anything' },
      { pushSubscription: 42 },
      { pushSubscription: [] },
      { pushSubscription: { endpoint: 7 } },
      { pushSubscription: { keys: { p256dh: 'a' } } },
    ]) {
      const response = await patch(body)
      expect(response.statusCode, JSON.stringify(body)).toBe(400)
      expect((response as { body: { errorKey: string } }).body.errorKey).toBe(
        'device.error.badRequest',
      )
      expect(mockUpdateById, JSON.stringify(body)).not.toHaveBeenCalled()
    }
  })

  it('ignores every field a client may not change', async () => {
    await patch({ id: 'd2', userId: 'someone-else', createdAt: 'now', name: 'Phone' })
    expect(stored()).toEqual({ name: 'Phone' })
  })

  it('stores nothing but the timestamp when no updatable field is given', async () => {
    expect((await patch({})).statusCode).toBe(200)
    expect(stored()).toEqual({})
  })

  it('responds 404 when no device was changed', async () => {
    mockUpdateById.mockResolvedValue({ affected: 0 })
    const response = await patch({ name: 'Phone' })
    expect(response.statusCode).toBe(404)
  })
})
