const {
  mockCreate,
  mockDeleteById,
  mockDeleteMany,
  mockFindById,
  mockFindMany,
  mockFindOne,
  mockUpdateById,
  mockGetLogger,
  mockGetAnalytics,
  mockTrack,
  mockLoggerError,
  mockLoggerDebug,
} = vi.hoisted(() => {
  const loggerError = vi.fn()
  const loggerDebug = vi.fn()
  const track = vi.fn().mockResolvedValue(undefined)
  return {
    mockCreate: vi.fn(),
    mockDeleteById: vi.fn(),
    mockDeleteMany: vi.fn(),
    mockFindById: vi.fn(),
    mockFindMany: vi.fn(),
    mockFindOne: vi.fn(),
    mockUpdateById: vi.fn(),
    mockGetLogger: vi.fn().mockReturnValue({ error: loggerError, debug: loggerDebug }),
    mockGetAnalytics: vi.fn().mockReturnValue({ track }),
    mockTrack: track,
    mockLoggerError: loggerError,
    mockLoggerDebug: loggerDebug,
  }
})

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: mockCreate,
  deleteById: mockDeleteById,
  deleteMany: mockDeleteMany,
  findById: mockFindById,
  findMany: mockFindMany,
  findOne: mockFindOne,
  updateById: mockUpdateById,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: mockGetLogger,
  getAnalytics: mockGetAnalytics,
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { configureDeviceService, createDeviceService, deviceService } from '../service.js'

beforeEach(() => {
  // clearAllMocks (not reset) — preserves the getLogger/getAnalytics
  // mockReturnValue defaults applied in vi.hoisted above. The service
  // module captured logger + analytics at import time, so wiping their
  // implementations between tests would break it.
  mockCreate.mockReset()
  mockDeleteById.mockReset()
  mockDeleteMany.mockReset()
  mockFindById.mockReset()
  mockFindMany.mockReset()
  mockFindOne.mockReset()
  mockUpdateById.mockReset()
  mockTrack.mockClear()
  mockTrack.mockResolvedValue(undefined)
  mockLoggerError.mockClear()
  mockLoggerDebug.mockClear()
})

describe('createOrUpdate', () => {
  it('updates updatedAt when device with same name already exists for user', async () => {
    mockFindOne.mockResolvedValue({ id: 'existing-id' })
    mockUpdateById.mockResolvedValue({ data: {} })
    const out = await deviceService.createOrUpdate('user-1', 'iPhone 15')
    expect(out).toBe('existing-id')
    expect(mockUpdateById).toHaveBeenCalledWith('devices', 'existing-id', {
      updatedAt: expect.any(String),
    })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('creates a new device + tracks analytics when none exists', async () => {
    mockFindOne.mockResolvedValue(null)
    mockCreate.mockResolvedValue({ data: {} })
    const out = await deviceService.createOrUpdate('user-1', 'iPhone 15')
    expect(out).toMatch(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    expect(mockCreate).toHaveBeenCalledWith(
      'devices',
      expect.objectContaining({
        id: out,
        userId: 'user-1',
        name: 'iPhone 15',
      }),
    )
    expect(mockTrack).toHaveBeenCalledWith({
      name: 'device.registered',
      userId: 'user-1',
      properties: { deviceId: out },
    })
  })

  it('scopes existence check by userId + name', async () => {
    mockFindOne.mockResolvedValue(null)
    mockCreate.mockResolvedValue({ data: {} })
    await deviceService.createOrUpdate('user-X', 'Pixel')
    expect(mockFindOne.mock.calls[0][1]).toEqual([
      { field: 'userId', operator: '=', value: 'user-X' },
      { field: 'name', operator: '=', value: 'Pixel' },
    ])
  })

  it('swallows analytics rejection (best-effort telemetry)', async () => {
    mockFindOne.mockResolvedValue(null)
    mockCreate.mockResolvedValue({ data: {} })
    mockTrack.mockRejectedValue(new Error('analytics down'))
    const out = await deviceService.createOrUpdate('user-1', 'iPhone')
    expect(out).toEqual(expect.any(String))
    // The rejection is logged with its error, never left unhandled.
    await vi.waitFor(() =>
      expect(mockLoggerDebug).toHaveBeenCalledWith('device.registered analytics track failed', {
        error: expect.objectContaining({ message: 'analytics down' }),
        userId: 'user-1',
        deviceId: out,
      }),
    )
  })

  it('returns null + logs error when DB throws', async () => {
    mockFindOne.mockRejectedValue(new Error('db down'))
    const out = await deviceService.createOrUpdate('user-1', 'iPhone')
    expect(out).toBeNull()
    expect(mockLoggerError).toHaveBeenCalled()
  })
})

describe('createSession', () => {
  it('always creates a fresh deviceId even when the user already has a device with the same name', async () => {
    mockCreate.mockResolvedValue({ data: {} })
    const first = await deviceService.createSession!('user-1', 'Chrome on macOS')
    const second = await deviceService.createSession!('user-1', 'Chrome on macOS')
    expect(first).toMatch(/^[a-f0-9-]{36}$/)
    expect(second).toMatch(/^[a-f0-9-]{36}$/)
    expect(first).not.toBe(second)
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(mockCreate).toHaveBeenCalledTimes(2)
  })

  it('enforces maxDevicesPerUser by evicting oldest devices, firing revocation listeners and onDevicesEvicted', async () => {
    mockFindMany.mockResolvedValue([{ id: 'oldest-1' }, { id: 'oldest-2' }, { id: 'newer-3' }])
    mockDeleteById.mockResolvedValue({ affected: 1 })
    mockCreate.mockResolvedValue({ data: {} })

    const evictedHook = vi.fn()
    const revokedEvents: Array<string | null> = []
    const svc = createDeviceService({
      maxDevicesPerUser: 2,
      maxDeviceNameLength: 20,
      onDevicesEvicted: evictedHook,
    })
    const off = svc.onRevoked!((id) => revokedEvents.push(id))

    try {
      const id = await svc.createSession!('user-1', 'A'.repeat(40))
      expect(id).toMatch(/^[a-f0-9-]{36}$/)
      expect(mockDeleteById).toHaveBeenCalledTimes(2)
      expect(mockDeleteById).toHaveBeenNthCalledWith(1, 'devices', 'oldest-1')
      expect(mockDeleteById).toHaveBeenNthCalledWith(2, 'devices', 'oldest-2')
      expect(revokedEvents).toEqual(['oldest-1', 'oldest-2'])
      expect(evictedHook).toHaveBeenCalledWith('user-1', ['oldest-1', 'oldest-2'])
      expect(mockCreate).toHaveBeenCalledWith(
        'devices',
        expect.objectContaining({
          name: 'A'.repeat(20),
        }),
      )
    } finally {
      off()
    }
  })

  it('propagates beforeCreateSession errors without creating a device row', async () => {
    const err = new Error('credentials changed concurrently')
    const svc = createDeviceService({
      beforeCreateSession: () => {
        throw err
      },
    })
    await expect(svc.createSession!('user-1', 'Chrome')).rejects.toThrow(err)
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('logs and still creates the new session if onDevicesEvicted rejects', async () => {
    mockFindMany.mockResolvedValue([{ id: 'oldest-1' }])
    mockDeleteById.mockResolvedValue({ affected: 1 })
    mockCreate.mockResolvedValue({ data: {} })
    const svc = createDeviceService({
      maxDevicesPerUser: 1,
      onDevicesEvicted: async () => {
        throw new Error('realtime bus unavailable')
      },
    })

    const id = await svc.createSession!('user-1', 'Firefox')
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockLoggerError).toHaveBeenCalled()
  })

  it('rejects invalid maxDevicesPerUser or maxDeviceNameLength', () => {
    expect(() => createDeviceService({ maxDevicesPerUser: 0 })).toThrow(RangeError)
    expect(() => createDeviceService({ maxDeviceNameLength: -1 })).toThrow(RangeError)
    expect(() => configureDeviceService({ maxDevicesPerUser: 1.5 })).toThrow(RangeError)
  })
})

describe('updateLastSeen', () => {
  it('updates updatedAt for the device id', async () => {
    mockUpdateById.mockResolvedValue({ data: {} })
    await deviceService.updateLastSeen('dev-1')
    expect(mockUpdateById).toHaveBeenCalledWith('devices', 'dev-1', {
      updatedAt: expect.any(String),
    })
  })

  it('swallows DB errors (logs only)', async () => {
    mockUpdateById.mockRejectedValue(new Error('db down'))
    await expect(deviceService.updateLastSeen('dev-1')).resolves.toBeUndefined()
    expect(mockLoggerError).toHaveBeenCalled()
  })
})

describe('deleteByUserId', () => {
  it('issues deleteMany scoped to userId', async () => {
    mockDeleteMany.mockResolvedValue({ affected: 3 })
    await deviceService.deleteByUserId('user-1')
    expect(mockDeleteMany).toHaveBeenCalledWith('devices', [
      { field: 'userId', operator: '=', value: 'user-1' },
    ])
  })

  it('swallows DB errors (logs only)', async () => {
    mockDeleteMany.mockRejectedValue(new Error('db down'))
    await expect(deviceService.deleteByUserId('user-1')).resolves.toBeUndefined()
    expect(mockLoggerError).toHaveBeenCalled()
  })
})

describe('deleteOthersByUserId', () => {
  // `deleteOthersByUserId` is optional on the `DeviceService` interface (a custom service may
  // predate it). The shipped `deviceService` implements it, and this suite tests that
  // implementation, so narrow it once here — a regression that dropped it fails loudly.
  const deleteOthersByUserId = deviceService.deleteOthersByUserId

  if (!deleteOthersByUserId) {
    throw new Error('deviceService must implement deleteOthersByUserId')
  }

  it('deletes the user’s devices except the caller’s own (a password change keeps its session)', async () => {
    mockDeleteMany.mockResolvedValue({ affected: 2 })
    await deleteOthersByUserId('user-1', 'current-device')
    expect(mockDeleteMany).toHaveBeenCalledWith('devices', [
      { field: 'userId', operator: '=', value: 'user-1' },
      { field: 'id', operator: '!=', value: 'current-device' },
    ])
  })

  it('swallows DB errors (logs only)', async () => {
    mockDeleteMany.mockRejectedValue(new Error('db down'))
    await expect(deleteOthersByUserId('user-1', 'current-device')).resolves.toBeUndefined()
    expect(mockLoggerError).toHaveBeenCalled()
  })
})

describe('exists', () => {
  it('returns true when the device row is found', async () => {
    mockFindById.mockResolvedValue({ id: 'dev-1' })
    await expect(deviceService.exists('dev-1')).resolves.toBe(true)
    expect(mockFindById).toHaveBeenCalledWith('devices', 'dev-1')
  })

  it('returns false when the device row is gone (revoked/logged out)', async () => {
    mockFindById.mockResolvedValue(null)
    await expect(deviceService.exists('dev-1')).resolves.toBe(false)
  })

  it('re-throws on DB failure so the caller can fail-open on infra errors', async () => {
    mockFindById.mockRejectedValue(new Error('db down'))
    await expect(deviceService.exists('dev-1')).rejects.toThrow('db down')
  })
})

describe('delete', () => {
  it('issues deleteById for the device id', async () => {
    mockDeleteById.mockResolvedValue({ affected: 1 })
    await deviceService.delete('dev-1')
    expect(mockDeleteById).toHaveBeenCalledWith('devices', 'dev-1')
  })

  it('swallows DB errors (logs only)', async () => {
    mockDeleteById.mockRejectedValue(new Error('db down'))
    await expect(deviceService.delete('dev-1')).resolves.toBeUndefined()
    expect(mockLoggerError).toHaveBeenCalled()
  })
})

describe('getWithPushSubscription', () => {
  it('queries devices scoped to user with hasPushSubscription=true', async () => {
    mockFindMany.mockResolvedValue([
      { id: 'd-1', pushPlatform: 'web', pushSubscription: { endpoint: 'x' } },
    ])
    const out = await deviceService.getWithPushSubscription('user-1')
    expect(out).toHaveLength(1)
    expect(mockFindMany.mock.calls[0][1].where).toEqual([
      { field: 'userId', operator: '=', value: 'user-1' },
      { field: 'hasPushSubscription', operator: '=', value: true },
    ])
  })

  it('returns [] + logs error when DB throws', async () => {
    mockFindMany.mockRejectedValue(new Error('db down'))
    const out = await deviceService.getWithPushSubscription('user-1')
    expect(out).toEqual([])
    expect(mockLoggerError).toHaveBeenCalled()
  })
})
