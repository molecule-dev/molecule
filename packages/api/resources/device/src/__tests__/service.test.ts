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

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/api-bond'
import {
  type DatabasePool,
  type DatabaseTransaction,
  getActiveTransaction,
  setPool,
  withTransaction,
} from '@molecule/api-database'

import { configureDeviceService, createDeviceService, deviceService } from '../service.js'
import type { BuiltDeviceService, CreateSessionOptions } from '../types.js'

afterEach(() => {
  unbond('database')
})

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

/**
 * Builds a mock transactional {@link DatabasePool} that records SQL and
 * commit/rollback events in order and optionally rejects PostgreSQL's
 * `pg_advisory_xact_lock` (simulating SQLite/MySQL).
 *
 * @param options - Pool behavior options.
 * @param options.events - Shared log array capturing ordered lifecycle events.
 * @param options.rejectAdvisoryLock - When `true`, `pg_advisory_xact_lock` rejects like SQLite.
 * @returns The mock pool and spy counters for commits, rollbacks, and advisory lock attempts.
 */
function createMockTransactionalPool(options: { events: string[]; rejectAdvisoryLock?: boolean }): {
  pool: DatabasePool
  commitSpy: ReturnType<typeof vi.fn>
  rollbackSpy: ReturnType<typeof vi.fn>
  querySpy: ReturnType<typeof vi.fn>
  transactionSpy: ReturnType<typeof vi.fn>
} {
  const { events, rejectAdvisoryLock = false } = options
  const commitSpy = vi.fn(async () => {
    events.push('tx:commit')
  })
  const rollbackSpy = vi.fn(async () => {
    events.push('tx:rollback')
  })
  const querySpy = vi.fn(async (sql: string, values?: unknown[]) => {
    const label = values?.length ? `${sql}:${values.join(',')}` : sql
    events.push(`tx:query:${label}`)
    if (rejectAdvisoryLock && sql.includes('pg_advisory_xact_lock')) {
      throw new Error('SQLITE_ERROR: no such function: hashtext')
    }
    return { rows: [], rowCount: 0 }
  })

  const transactionSpy = vi.fn(async (): Promise<DatabaseTransaction> => {
    events.push('tx:begin')
    return {
      query: querySpy as DatabaseTransaction['query'],
      commit: commitSpy as unknown as () => Promise<void>,
      rollback: rollbackSpy as unknown as () => Promise<void>,
      release: vi.fn(),
    }
  })

  const pool: DatabasePool = {
    query: (async (sql: string, values?: unknown[]) => {
      const active = getActiveTransaction()
      if (active) return active.query(sql, values)
      return querySpy(sql, values)
    }) as DatabasePool['query'],
    connect: vi.fn(),
    transaction: transactionSpy as unknown as () => Promise<DatabaseTransaction>,
    end: vi.fn(),
  }

  return { pool, commitSpy, rollbackSpy, querySpy, transactionSpy }
}

describe('alwaysCreate option', () => {
  it('makes createOrUpdate insert a distinct row even for identical deviceName', async () => {
    mockCreate.mockResolvedValue({ data: {} })
    const svc = createDeviceService({ alwaysCreate: true })

    const first = await svc.createOrUpdate('user-1', 'Chrome on macOS')
    const second = await svc.createOrUpdate('user-1', 'Chrome on macOS')

    expect(first).toMatch(/^[a-f0-9-]{36}$/)
    expect(second).toMatch(/^[a-f0-9-]{36}$/)
    expect(first).not.toBe(second)
    expect(mockFindOne).not.toHaveBeenCalled()
    expect(mockUpdateById).not.toHaveBeenCalled()
    expect(mockCreate).toHaveBeenCalledTimes(2)
  })

  it('runs beforeCreateSession and maxDevicesPerUser eviction through createOrUpdate when alwaysCreate is true', async () => {
    mockFindMany.mockResolvedValue([{ id: 'old-1' }])
    mockDeleteById.mockResolvedValue({ affected: 1 })
    mockCreate.mockResolvedValue({ data: {} })
    const beforeHook = vi.fn()
    const evictedHook = vi.fn()
    const svc = createDeviceService({
      alwaysCreate: true,
      maxDevicesPerUser: 1,
      beforeCreateSession: beforeHook,
      onDevicesEvicted: evictedHook,
    })

    const id = await svc.createOrUpdate('user-1', 'Safari')
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    expect(beforeHook).toHaveBeenCalledWith('user-1', 'Safari')
    expect(mockDeleteById).toHaveBeenCalledWith('devices', 'old-1')
    expect(evictedHook).toHaveBeenCalledWith('user-1', ['old-1'])
  })
})

describe('transactional session creation and advisory locking', () => {
  it('runs advisory lock, beforeCreateSession, eviction, and insert inside withTransaction and fires callbacks only after commit', async () => {
    const events: string[] = []
    const { pool, commitSpy, rollbackSpy } = createMockTransactionalPool({ events })
    setPool(pool)

    mockFindMany.mockImplementation(async () => {
      expect(getActiveTransaction()).toBeDefined()
      events.push('db:findMany')
      return [{ id: 'oldest-1' }, { id: 'newer-2' }]
    })
    mockDeleteById.mockImplementation(async (_table: string, id: string) => {
      expect(getActiveTransaction()).toBeDefined()
      events.push(`db:deleteById:${id}`)
      return { affected: 1 }
    })
    mockCreate.mockImplementation(async () => {
      expect(getActiveTransaction()).toBeDefined()
      events.push('db:create')
      return { data: {} }
    })
    mockTrack.mockImplementation(async () => {
      expect(getActiveTransaction()).toBeUndefined()
      events.push('analytics:track')
    })

    const svc = createDeviceService({
      maxDevicesPerUser: 2,
      beforeCreateSession: async () => {
        expect(getActiveTransaction()).toBeDefined()
        events.push('hook:beforeCreateSession')
      },
      onDevicesEvicted: async (_userId, ids) => {
        expect(getActiveTransaction()).toBeUndefined()
        events.push(`hook:onDevicesEvicted:${ids.join(',')}`)
      },
    })
    const off = svc.onRevoked((id) => {
      expect(getActiveTransaction()).toBeUndefined()
      events.push(`revoked:${String(id)}`)
    })

    try {
      const id = await svc.createSession('user-1', 'Chrome')
      expect(id).toMatch(/^[a-f0-9-]{36}$/)
      expect(commitSpy).toHaveBeenCalledTimes(1)
      expect(rollbackSpy).not.toHaveBeenCalled()
      expect(events).toEqual([
        'tx:begin',
        'tx:query:SAVEPOINT mol_dev_lock',
        'tx:query:SELECT pg_advisory_xact_lock(hashtext($1)):molecule:user:user-1',
        'tx:query:RELEASE SAVEPOINT mol_dev_lock',
        'hook:beforeCreateSession',
        'db:findMany',
        'db:deleteById:oldest-1',
        'db:create',
        'tx:commit',
        'revoked:oldest-1',
        'hook:onDevicesEvicted:oldest-1',
        'analytics:track',
      ])
    } finally {
      off()
    }
  })

  it('rolls back and never fires onDevicesEvicted, deviceRevoked, or analytics when create fails', async () => {
    const events: string[] = []
    const { pool, commitSpy, rollbackSpy } = createMockTransactionalPool({ events })
    setPool(pool)

    mockFindMany.mockResolvedValue([{ id: 'oldest-1' }])
    mockDeleteById.mockResolvedValue({ affected: 1 })
    mockCreate.mockRejectedValue(new Error('insert failed'))

    const evictedHook = vi.fn()
    const revokedEvents: Array<string | null> = []
    const svc = createDeviceService({
      maxDevicesPerUser: 1,
      onDevicesEvicted: evictedHook,
    })
    const off = svc.onRevoked((id) => revokedEvents.push(id))

    try {
      const out = await svc.createSession('user-1', 'Chrome')
      expect(out).toBeNull()
      expect(rollbackSpy).toHaveBeenCalledTimes(1)
      expect(commitSpy).not.toHaveBeenCalled()
      expect(evictedHook).not.toHaveBeenCalled()
      expect(revokedEvents).toEqual([])
      expect(mockTrack).not.toHaveBeenCalled()
      expect(mockLoggerError).toHaveBeenCalled()
    } finally {
      off()
    }
  })

  it('rolls back and rethrows when beforeCreateSession throws inside a transaction', async () => {
    const events: string[] = []
    const { pool, commitSpy, rollbackSpy } = createMockTransactionalPool({ events })
    setPool(pool)

    const boom = new Error('credentials changed concurrently')
    const evictedHook = vi.fn()
    const revokedEvents: Array<string | null> = []
    const svc = createDeviceService({
      maxDevicesPerUser: 1,
      beforeCreateSession: () => {
        throw boom
      },
      onDevicesEvicted: evictedHook,
    })
    const off = svc.onRevoked((id) => revokedEvents.push(id))

    try {
      await expect(svc.createSession('user-1', 'Chrome')).rejects.toThrow(boom)
      expect(rollbackSpy).toHaveBeenCalledTimes(1)
      expect(commitSpy).not.toHaveBeenCalled()
      expect(mockCreate).not.toHaveBeenCalled()
      expect(evictedHook).not.toHaveBeenCalled()
      expect(revokedEvents).toEqual([])
    } finally {
      off()
    }
  })

  it('falls back cleanly via SAVEPOINT on non-Postgres engines and caches unsupported pools', async () => {
    const events: string[] = []
    const { pool, commitSpy, querySpy } = createMockTransactionalPool({
      events,
      rejectAdvisoryLock: true,
    })
    setPool(pool)
    mockCreate.mockResolvedValue({ data: {} })

    const svc = createDeviceService()
    const first = await svc.createSession('user-1', 'Laptop')
    expect(first).toMatch(/^[a-f0-9-]{36}$/)
    expect(events).toEqual([
      'tx:begin',
      'tx:query:SAVEPOINT mol_dev_lock',
      'tx:query:SELECT pg_advisory_xact_lock(hashtext($1)):molecule:user:user-1',
      'tx:query:ROLLBACK TO SAVEPOINT mol_dev_lock',
      'tx:query:RELEASE SAVEPOINT mol_dev_lock',
      'tx:commit',
    ])

    // Second call on the same pool skips the advisory lock probe completely.
    querySpy.mockClear()
    const second = await svc.createSession('user-1', 'Desktop')
    expect(second).toMatch(/^[a-f0-9-]{36}$/)
    expect(querySpy).not.toHaveBeenCalled()
    expect(commitSpy).toHaveBeenCalledTimes(2)
  })

  it('respects transaction: false and advisoryLock: false options', async () => {
    const events: string[] = []
    const { pool, transactionSpy, querySpy, commitSpy } = createMockTransactionalPool({ events })
    setPool(pool)
    mockCreate.mockResolvedValue({ data: {} })

    const noTxSvc = createDeviceService({ transaction: false })
    const id1 = await noTxSvc.createSession('user-1', 'Phone')
    expect(id1).toMatch(/^[a-f0-9-]{36}$/)
    expect(transactionSpy).not.toHaveBeenCalled()
    expect(querySpy).not.toHaveBeenCalled()

    const noLockSvc = createDeviceService({ advisoryLock: false })
    const id2 = await noLockSvc.createSession('user-1', 'Tablet')
    expect(id2).toMatch(/^[a-f0-9-]{36}$/)
    expect(transactionSpy).toHaveBeenCalledTimes(1)
    expect(commitSpy).toHaveBeenCalledTimes(1)
    expect(querySpy).not.toHaveBeenCalled()
  })

  it('rolls back createOrUpdate without firing callbacks when creating a new row fails', async () => {
    const events: string[] = []
    const { pool, commitSpy, rollbackSpy } = createMockTransactionalPool({ events })
    setPool(pool)

    mockFindOne.mockResolvedValue(null)
    mockFindMany.mockResolvedValue([{ id: 'oldest-1' }])
    mockDeleteById.mockResolvedValue({ affected: 1 })
    mockCreate.mockRejectedValue(new Error('insert failed'))

    const evictedHook = vi.fn()
    const revokedEvents: Array<string | null> = []
    const svc = createDeviceService({
      maxDevicesPerUser: 1,
      onDevicesEvicted: evictedHook,
    })
    const off = svc.onRevoked((id) => revokedEvents.push(id))

    try {
      const out = await svc.createOrUpdate('user-1', 'Chrome')
      expect(out).toBeNull()
      expect(rollbackSpy).toHaveBeenCalledTimes(1)
      expect(commitSpy).not.toHaveBeenCalled()
      expect(evictedHook).not.toHaveBeenCalled()
      expect(revokedEvents).toEqual([])
      expect(mockTrack).not.toHaveBeenCalled()
    } finally {
      off()
    }
  })
})

describe('per-user concurrency lock', () => {
  it('serializes concurrent createSession calls for the same userId so maxDevicesPerUser is never exceeded', async () => {
    const rows: Array<{
      id: string
      userId: string
      name: string
      createdAt: string
      updatedAt: string
    }> = []
    let maxObservedRows = 0
    let seq = 0
    const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

    mockFindMany.mockImplementation(
      async (_table: string, opts: { where?: Array<{ field: string; value: string }> }) => {
        const uid = opts.where?.find((w) => w.field === 'userId')?.value
        await delay(5)
        return rows.filter((r) => r.userId === uid).map((r) => ({ id: r.id }))
      },
    )
    mockDeleteById.mockImplementation(async (_table: string, id: string) => {
      await delay(2)
      const idx = rows.findIndex((r) => r.id === id)
      if (idx >= 0) rows.splice(idx, 1)
      return { affected: idx >= 0 ? 1 : 0 }
    })
    mockCreate.mockImplementation(
      async (_table: string, data: { id: string; userId: string; name: string }) => {
        await delay(5)
        const stamp = new Date(1_700_000_000_000 + ++seq * 1000).toISOString()
        rows.push({
          id: data.id,
          userId: data.userId,
          name: data.name,
          createdAt: stamp,
          updatedAt: stamp,
        })
        maxObservedRows = Math.max(maxObservedRows, rows.length)
        return { data }
      },
    )

    const allEvicted: string[] = []
    const svc = createDeviceService({
      maxDevicesPerUser: 2,
      onDevicesEvicted: (_userId, ids) => {
        allEvicted.push(...ids)
      },
    })

    const ids = await Promise.all(
      Array.from({ length: 6 }, (_, i) => svc.createSession('user-race', `Browser ${i}`)),
    )

    expect(ids.every((id) => typeof id === 'string')).toBe(true)
    expect(new Set(ids).size).toBe(6)
    expect(rows).toHaveLength(2)
    expect(maxObservedRows).toBeLessThanOrEqual(2)
    expect(allEvicted).toHaveLength(4)
    const survivingIds = new Set(rows.map((r) => r.id))
    for (const evictedId of allEvicted) {
      expect(survivingIds.has(evictedId)).toBe(false)
    }
  })

  it('does not block different users behind each other', async () => {
    mockCreate.mockResolvedValue({ data: {} })
    let releaseUser1!: () => void
    let user1Entered!: () => void
    const user1Gate = new Promise<void>((resolve) => {
      releaseUser1 = resolve
    })
    const user1Started = new Promise<void>((resolve) => {
      user1Entered = resolve
    })

    const svc = createDeviceService({
      beforeCreateSession: async (userId) => {
        if (userId === 'user-1') {
          user1Entered()
          await user1Gate
        }
      },
    })

    const p1 = svc.createSession('user-1', 'Chrome')
    await user1Started

    // user-2 must complete while user-1 is still paused inside its lock.
    const id2 = await svc.createSession('user-2', 'Firefox')
    expect(id2).toMatch(/^[a-f0-9-]{36}$/)

    releaseUser1()
    const id1 = await p1
    expect(id1).toMatch(/^[a-f0-9-]{36}$/)
  })
})

describe('deleteByUserIdReturningIds and deleteOthersByUserIdReturningIds', () => {
  it('deleteByUserIdReturningIds returns deleted device ids and announces revocation', async () => {
    mockFindMany.mockResolvedValue([{ id: 'd-1' }, { id: 'd-2' }])
    mockDeleteMany.mockResolvedValue({ affected: 2 })
    const revoked: Array<string | null> = []
    const off = deviceService.onRevoked((id) => revoked.push(id))

    try {
      const ids = await deviceService.deleteByUserIdReturningIds('user-1')
      expect(ids).toEqual(['d-1', 'd-2'])
      expect(mockFindMany).toHaveBeenCalledWith('devices', {
        where: [{ field: 'userId', operator: '=', value: 'user-1' }],
      })
      expect(mockDeleteMany).toHaveBeenCalledWith('devices', [
        { field: 'userId', operator: '=', value: 'user-1' },
      ])
      expect(revoked).toEqual([null])
    } finally {
      off()
    }
  })

  it('deleteOthersByUserIdReturningIds returns deleted sibling device ids and announces revocation', async () => {
    mockFindMany.mockResolvedValue([{ id: 'd-2' }, { id: 'd-3' }])
    mockDeleteMany.mockResolvedValue({ affected: 2 })
    const revoked: Array<string | null> = []
    const off = deviceService.onRevoked((id) => revoked.push(id))

    try {
      const ids = await deviceService.deleteOthersByUserIdReturningIds('user-1', 'd-keep')
      expect(ids).toEqual(['d-2', 'd-3'])
      expect(mockFindMany).toHaveBeenCalledWith('devices', {
        where: [
          { field: 'userId', operator: '=', value: 'user-1' },
          { field: 'id', operator: '!=', value: 'd-keep' },
        ],
      })
      expect(mockDeleteMany).toHaveBeenCalledWith('devices', [
        { field: 'userId', operator: '=', value: 'user-1' },
        { field: 'id', operator: '!=', value: 'd-keep' },
      ])
      expect(revoked).toEqual([null])
    } finally {
      off()
    }
  })

  it('fires deviceRevoked only after transaction commit and returns [] on DB error', async () => {
    const events: string[] = []
    const { pool, commitSpy, rollbackSpy } = createMockTransactionalPool({ events })
    setPool(pool)

    mockFindMany.mockImplementation(async () => {
      events.push('db:findMany')
      return [{ id: 'd-1' }]
    })
    mockDeleteMany.mockImplementation(async () => {
      events.push('db:deleteMany')
      return { affected: 1 }
    })

    const off = deviceService.onRevoked((id) => {
      expect(getActiveTransaction()).toBeUndefined()
      events.push(`revoked:${String(id)}`)
    })

    try {
      const ids = await deviceService.deleteByUserIdReturningIds('user-1')
      expect(ids).toEqual(['d-1'])
      expect(commitSpy).toHaveBeenCalledTimes(1)
      expect(events.indexOf('tx:commit')).toBeLessThan(events.indexOf('revoked:null'))

      // Failure rolls back, logs, returns [], and does not announce revocation.
      events.length = 0
      mockDeleteMany.mockRejectedValueOnce(new Error('delete failed'))
      const failedIds = await deviceService.deleteOthersByUserIdReturningIds('user-1', 'd-keep')
      expect(failedIds).toEqual([])
      expect(rollbackSpy).toHaveBeenCalledTimes(1)
      expect(events).not.toContain('revoked:null')
      expect(mockLoggerError).toHaveBeenCalled()
    } finally {
      off()
    }
  })
})

describe('BuiltDeviceService typing', () => {
  it('exposes non-optional createSession and bulk returning methods on createDeviceService() and deviceService', async () => {
    mockCreate.mockResolvedValue({ data: {} })
    mockFindMany.mockResolvedValue([{ id: 'd-1' }])
    mockDeleteMany.mockResolvedValue({ affected: 1 })

    const built: BuiltDeviceService = createDeviceService()
    const singleton: BuiltDeviceService = deviceService

    // Direct calls without optional chaining or non-null assertions verify the TypeScript contract.
    const createSessionFn: (userId: string, deviceName: string) => Promise<string | null> =
      built.createSession
    const deleteOthersFn: (userId: string, keepDeviceId: string) => Promise<void> =
      built.deleteOthersByUserId
    const deleteReturningFn: (userId: string) => Promise<string[]> =
      built.deleteByUserIdReturningIds
    const deleteOthersReturningFn: (userId: string, keepDeviceId: string) => Promise<string[]> =
      built.deleteOthersByUserIdReturningIds
    const onRevokedFn: (listener: (deviceId: string | null) => void) => () => void =
      singleton.onRevoked

    const id = await createSessionFn('user-1', 'Chrome')
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    expect(await deleteReturningFn('user-1')).toEqual(['d-1'])
    expect(await deleteOthersReturningFn('user-1', 'd-keep')).toEqual(['d-1'])
    await deleteOthersFn('user-1', 'd-keep')
    const off = onRevokedFn(() => undefined)
    off()
  })
})

describe('AB-BA deadlock avoidance, re-entrancy, advisoryLockKey, and per-call context', () => {
  it('avoids AB-BA deadlock when createSession holds in-process lock waiting on DB lock while active tx calls deleteByUserIdReturningIds', async () => {
    const events: string[] = []
    const { pool, querySpy } = createMockTransactionalPool({ events })
    setPool(pool)

    mockFindMany.mockResolvedValue([{ id: 'revoked-1' }])
    mockDeleteMany.mockResolvedValue({ affected: 1 })
    mockCreate.mockResolvedValue({ data: {} })

    let releaseDbRowLock!: () => void
    const dbRowLock = new Promise<void>((resolve) => {
      releaseDbRowLock = resolve
    })
    let signalCreateSessionWaitingOnDbLock!: () => void
    const createSessionWaitingOnDbLock = new Promise<void>((resolve) => {
      signalCreateSessionWaitingOnDbLock = resolve
    })

    const svc = createDeviceService({
      beforeCreateSession: async () => {
        events.push('createSession:waitingOnDbLock')
        signalCreateSessionWaitingOnDbLock()
        // Simulated `SELECT ... FROM users WHERE id = $1 FOR UPDATE` blocked by Caller A's active tx.
        await dbRowLock
        events.push('createSession:acquiredDbLock')
      },
    })

    const startedAt = Date.now()

    // Caller B starts top-level createSession -> acquires withUserDeviceLock('user-deadlock') -> pauses on dbRowLock.
    const callerB = svc.createSession('user-deadlock', 'Chrome')
    await createSessionWaitingOnDbLock

    // Caller A is inside an active DB transaction holding the DB row lock and calls deleteByUserIdReturningIds.
    // Pre-fix: Caller A tried to acquire withUserDeviceLock('user-deadlock') held by Caller B -> AB-BA deadlock!
    const callerA = withTransaction(async () => {
      events.push('callerA:inTx')
      const deleted = await svc.deleteByUserIdReturningIds('user-deadlock')
      events.push('callerA:deletedDevices')
      releaseDbRowLock()
      return deleted
    })

    const [deletedIds, createdId] = await Promise.all([callerA, callerB])
    const elapsedMs = Date.now() - startedAt

    expect(deletedIds).toEqual(['revoked-1'])
    expect(createdId).toMatch(/^[a-f0-9-]{36}$/)
    expect(elapsedMs).toBeLessThan(100)

    // Only top-level Caller B acquired the PostgreSQL advisory lock; Caller A inside its active tx did NOT.
    const advisoryLockCalls = querySpy.mock.calls.filter(
      (call) => typeof call[0] === 'string' && call[0].includes('pg_advisory_xact_lock'),
    )
    expect(advisoryLockCalls).toEqual([
      ['SELECT pg_advisory_xact_lock(hashtext($1))', ['molecule:user:user-deadlock']],
    ])
  })

  it('skips in-process mutex and advisory lock inside an active transaction for deleteOthersByUserIdReturningIds, createSession, and createOrUpdate', async () => {
    const events: string[] = []
    const { pool, querySpy } = createMockTransactionalPool({ events })
    setPool(pool)

    mockFindMany.mockResolvedValue([{ id: 'other-1' }])
    mockDeleteMany.mockResolvedValue({ affected: 1 })
    mockFindOne.mockResolvedValue(null)
    mockCreate.mockResolvedValue({ data: {} })

    let releaseLockHolder!: () => void
    const lockHolderGate = new Promise<void>((resolve) => {
      releaseLockHolder = resolve
    })
    let signalHolderInside!: () => void
    const holderInside = new Promise<void>((resolve) => {
      signalHolderInside = resolve
    })

    let blockFirstCall = true
    const svc = createDeviceService({
      beforeCreateSession: async () => {
        if (blockFirstCall) {
          blockFirstCall = false
          signalHolderInside()
          await lockHolderGate
        }
      },
    })

    const holder = svc.createSession('user-tx-skip', 'HolderBrowser')
    await holderInside

    const startedAt = Date.now()
    const nestedResults = await withTransaction(async () => {
      const deletedOthers = await svc.deleteOthersByUserIdReturningIds('user-tx-skip', 'keep-1')
      const createdInTx = await svc.createSession('user-tx-skip', 'NestedSession')
      const upsertedInTx = await svc.createOrUpdate('user-tx-skip', 'NestedUpsert')
      return { deletedOthers, createdInTx, upsertedInTx }
    })
    const elapsedMs = Date.now() - startedAt

    releaseLockHolder()
    const holderId = await holder

    expect(elapsedMs).toBeLessThan(100)
    expect(nestedResults.deletedOthers).toEqual(['other-1'])
    expect(nestedResults.createdInTx).toMatch(/^[a-f0-9-]{36}$/)
    expect(nestedResults.upsertedInTx).toMatch(/^[a-f0-9-]{36}$/)
    expect(holderId).toMatch(/^[a-f0-9-]{36}$/)

    // Only the top-level holder call acquired an advisory lock; none of the 3 nested active-tx calls did.
    const advisoryLockCalls = querySpy.mock.calls.filter(
      (call) => typeof call[0] === 'string' && call[0].includes('pg_advisory_xact_lock'),
    )
    expect(advisoryLockCalls).toHaveLength(1)
    expect(advisoryLockCalls[0]).toEqual([
      'SELECT pg_advisory_xact_lock(hashtext($1))',
      ['molecule:user:user-tx-skip'],
    ])
  })

  it('allows re-entrant same-async-context calls on withUserDeviceLock without self-deadlocking', async () => {
    mockFindMany.mockResolvedValue([{ id: 'stale-1' }])
    mockDeleteMany.mockResolvedValue({ affected: 1 })
    mockCreate.mockResolvedValue({ data: {} })

    let revokedInsideHook: string[] = []
    const svc = createDeviceService({
      transaction: false,
      beforeCreateSession: async (userId) => {
        // Same async context already holds withUserDeviceLock(userId); must not self-deadlock.
        revokedInsideHook = await svc.deleteByUserIdReturningIds(userId)
      },
    })

    const startedAt = Date.now()
    const id = await svc.createSession('user-reentrant', 'Safari')
    expect(Date.now() - startedAt).toBeLessThan(100)
    expect(id).toMatch(/^[a-f0-9-]{36}$/)
    expect(revokedInsideHook).toEqual(['stale-1'])
  })

  it('supports custom advisoryLockKey alongside the default molecule:user:<id> key', async () => {
    const events: string[] = []
    const { pool, querySpy } = createMockTransactionalPool({ events })
    setPool(pool)
    mockCreate.mockResolvedValue({ data: {} })

    const defaultSvc = createDeviceService()
    await defaultSvc.createSession('u-42', 'Chrome')

    const customSvc = createDeviceService({
      advisoryLockKey: (userId) => `myapp:auth:user:${userId}`,
    })
    await customSvc.createSession('u-42', 'Firefox')

    const lockKeys = querySpy.mock.calls
      .filter((call) => typeof call[0] === 'string' && call[0].includes('pg_advisory_xact_lock'))
      .map((call) => call[1])
    expect(lockKeys).toEqual([['molecule:user:u-42'], ['myapp:auth:user:u-42']])
  })

  it('forwards optional per-call options.context to beforeCreateSession in createSession and createOrUpdate', async () => {
    mockFindOne.mockResolvedValue(null)
    mockCreate.mockResolvedValue({ data: {} })

    interface LoginContext {
      requestId: string
      authVersion: number
    }
    const received: Array<{ userId: string; deviceName: string; context: unknown }> = []
    const svc = createDeviceService({
      beforeCreateSession: (userId, deviceName, context) => {
        received.push({ userId, deviceName, context })
      },
    })

    const sessionOpts: CreateSessionOptions<LoginContext> = {
      context: { requestId: 'req-1', authVersion: 7 },
    }
    const id1 = await svc.createSession('user-ctx', 'Chrome', sessionOpts)
    const id2 = await svc.createOrUpdate('user-ctx', 'Firefox', {
      context: { requestId: 'req-2', authVersion: 8 },
    })

    const alwaysCreateSvc = createDeviceService({
      alwaysCreate: true,
      beforeCreateSession: (userId, deviceName, context) => {
        received.push({ userId, deviceName, context })
      },
    })
    const id3 = await alwaysCreateSvc.createOrUpdate('user-ctx', 'Safari', {
      context: { requestId: 'req-3', authVersion: 9 },
    })

    expect(id1).toMatch(/^[a-f0-9-]{36}$/)
    expect(id2).toMatch(/^[a-f0-9-]{36}$/)
    expect(id3).toMatch(/^[a-f0-9-]{36}$/)
    expect(received).toEqual([
      { userId: 'user-ctx', deviceName: 'Chrome', context: { requestId: 'req-1', authVersion: 7 } },
      {
        userId: 'user-ctx',
        deviceName: 'Firefox',
        context: { requestId: 'req-2', authVersion: 8 },
      },
      { userId: 'user-ctx', deviceName: 'Safari', context: { requestId: 'req-3', authVersion: 9 } },
    ])
  })
})
