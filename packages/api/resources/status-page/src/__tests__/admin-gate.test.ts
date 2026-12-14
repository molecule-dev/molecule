const {
  mockCreate,
  mockFindById,
  mockFindMany,
  mockUpdateById,
  mockDeleteById,
  mockHasProvider,
  mockCan,
} = vi.hoisted(() => ({
  mockCreate: vi.fn(),
  mockFindById: vi.fn(),
  mockFindMany: vi.fn(),
  mockUpdateById: vi.fn(),
  mockDeleteById: vi.fn(),
  mockHasProvider: vi.fn(),
  mockCan: vi.fn(),
}))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: mockCreate,
  findById: mockFindById,
  findMany: mockFindMany,
  updateById: mockUpdateById,
  deleteById: mockDeleteById,
}))

vi.mock('@molecule/api-permissions', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  hasProvider: mockHasProvider,
  can: mockCan,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getLogger: () => ({ debug: vi.fn(), error: vi.fn(), warn: vi.fn(), info: vi.fn() }),
  getAnalytics: () => ({ track: vi.fn().mockResolvedValue(undefined) }),
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn(
    (key: string, _values?: unknown, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  ),
  registerLocaleModule: vi.fn(),
}))

vi.mock('@molecule/api-locales-status-page', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { isStatusAdmin, requireAdmin, STATUS_ADMIN_PERMISSION } from '../authorizers/index.js'
import { createIncident } from '../handlers/createIncident.js'
import { createService } from '../handlers/createService.js'
import { deleteService } from '../handlers/deleteService.js'
import { getService } from '../handlers/getService.js'
import { listServices } from '../handlers/listServices.js'
import { updateIncident } from '../handlers/updateIncident.js'
import { updateService } from '../handlers/updateService.js'

/**
 * A deliberately-minimal response double: the admin gate reads only
 * `res.locals`. Cast (not `any`) so every call site is still checked against the
 * real `MoleculeResponse` the handlers take.
 *
 * @param locals - The `res.locals` to expose; defaults to an admin session.
 * @returns The stand-in response.
 */
function mockRes(
  locals: Record<string, unknown> = { session: { userId: 'u1', isAdmin: true } },
): MoleculeResponse {
  return { locals } as unknown as MoleculeResponse
}

/**
 * A deliberately-minimal request double. `requireAdmin` never reads the request
 * (its first parameter is `_req`), so an empty envelope is a real
 * `MoleculeRequest` — no cast needed.
 *
 * @returns The stand-in request.
 */
function mockReq(): MoleculeRequest {
  return { body: {}, params: {}, query: {}, headers: {} }
}

const VALID_UUID = '11111111-1111-4111-8111-111111111111'

const validServiceBody = { name: 'API', url: 'https://api.test' }
const validIncidentBody = {
  serviceId: VALID_UUID,
  title: 'Outage',
  severity: 'major',
  status: 'investigating',
  startedAt: '2026-05-13T10:00:00.000Z',
}

describe('status-page admin gate', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    // Fail-closed defaults: no permissions provider, deny.
    mockHasProvider.mockReturnValue(false)
    mockCan.mockResolvedValue(false)
  })

  describe('isStatusAdmin', () => {
    it('returns false with no session (fail-closed)', async () => {
      expect(await isStatusAdmin(mockRes({}))).toBe(false)
    })

    it('returns false for an authenticated non-admin with no permission provider', async () => {
      expect(await isStatusAdmin(mockRes({ session: { userId: 'u1' } }))).toBe(false)
    })

    it('honors isAdmin === true', async () => {
      expect(await isStatusAdmin(mockRes({ session: { userId: 'u1', isAdmin: true } }))).toBe(true)
    })

    it("honors role === 'admin'", async () => {
      expect(await isStatusAdmin(mockRes({ session: { userId: 'u1', role: 'admin' } }))).toBe(true)
    })

    it("honors roles including 'admin'", async () => {
      expect(
        await isStatusAdmin(mockRes({ session: { userId: 'u1', roles: ['ops', 'admin'] } })),
      ).toBe(true)
    })

    it("honors permissions including 'status:manage'", async () => {
      expect(STATUS_ADMIN_PERMISSION).toBe('status:manage')
      expect(
        await isStatusAdmin(
          mockRes({ session: { userId: 'u1', permissions: [STATUS_ADMIN_PERMISSION] } }),
        ),
      ).toBe(true)
    })

    it('grants via a bonded permissions provider that allows manage status', async () => {
      mockHasProvider.mockReturnValue(true)
      mockCan.mockResolvedValue(true)
      expect(await isStatusAdmin(mockRes({ session: { userId: 'u1' } }))).toBe(true)
      expect(mockCan).toHaveBeenCalledWith('user:u1', 'manage', 'status')
    })

    it('denies (fail-closed) when the permissions check throws', async () => {
      mockHasProvider.mockReturnValue(true)
      mockCan.mockRejectedValue(new Error('provider down'))
      expect(await isStatusAdmin(mockRes({ session: { userId: 'u1' } }))).toBe(false)
    })
  })

  describe('requireAdmin middleware', () => {
    it('calls next(Unauthorized) when there is no session', async () => {
      const next = vi.fn()
      await requireAdmin()(mockReq(), mockRes({}), next)
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Unauthorized.',
          statusCode: 401,
          errorKey: 'resource.error.unauthorized',
        }),
      )
    })

    it('calls next(Forbidden) for an authenticated non-admin', async () => {
      const next = vi.fn()
      const res = mockRes({ session: { userId: 'u1' } })
      await requireAdmin()(mockReq(), res, next)
      expect(next).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Permission required to manage the status page',
          statusCode: 403,
          errorKey: 'status.error.forbidden',
        }),
      )
    })

    it('calls next() with no error for an admin', async () => {
      const next = vi.fn()
      const res = mockRes({ session: { userId: 'u1', isAdmin: true } })
      await requireAdmin()(mockReq(), res, next)
      expect(next).toHaveBeenCalledWith()
    })
  })

  // Each mutating handler: anonymous + non-admin must be denied (fail-closed),
  // and the legitimate admin path must still proceed to the database.
  const cases = [
    {
      name: 'createService',
      run: (res: unknown) =>
        createService({ tableName: 'services' })(
          { body: validServiceBody, params: {}, query: {} } as never,
          res as never,
        ),
      db: mockCreate,
    },
    {
      name: 'updateService',
      run: (res: unknown) =>
        updateService({ tableName: 'services' })(
          { body: { enabled: false }, params: { id: VALID_UUID }, query: {} } as never,
          res as never,
        ),
      db: mockUpdateById,
    },
    {
      name: 'deleteService',
      run: (res: unknown) =>
        deleteService({ tableName: 'services' })(
          { body: {}, params: { id: VALID_UUID }, query: {} } as never,
          res as never,
        ),
      db: mockDeleteById,
    },
    {
      name: 'createIncident',
      run: (res: unknown) =>
        createIncident({ tableName: 'services' })(
          { body: validIncidentBody, params: {}, query: {} } as never,
          res as never,
        ),
      db: mockCreate,
    },
    {
      name: 'updateIncident',
      run: (res: unknown) =>
        updateIncident({ tableName: 'services' })(
          { body: { status: 'resolved' }, params: { id: VALID_UUID }, query: {} } as never,
          res as never,
        ),
      db: mockUpdateById,
    },
  ]

  for (const { name, run, db } of cases) {
    describe(name, () => {
      it('denies an unauthenticated caller with 403 and writes nothing', async () => {
        const result = await run(mockRes({}))
        expect((result as { statusCode: number }).statusCode).toBe(403)
        expect((result as { body: { errorKey: string } }).body.errorKey).toBe(
          'status.error.forbidden',
        )
        expect(db).not.toHaveBeenCalled()
      })

      it('denies an authenticated non-admin with 403 and writes nothing', async () => {
        const result = await run(mockRes({ session: { userId: 'attacker' } }))
        expect((result as { statusCode: number }).statusCode).toBe(403)
        expect((result as { body: { errorKey: string } }).body.errorKey).toBe(
          'status.error.forbidden',
        )
        expect(db).not.toHaveBeenCalled()
      })

      it('allows an admin (legitimate flow keeps working)', async () => {
        // findById must return an existing row for the update/delete handlers.
        mockFindById.mockResolvedValue({ id: VALID_UUID })
        mockCreate.mockResolvedValue({ data: { id: VALID_UUID } })
        mockUpdateById.mockResolvedValue({ data: { id: VALID_UUID } })
        mockDeleteById.mockResolvedValue({ data: { id: VALID_UUID } })

        const result = await run(mockRes({ session: { userId: 'u1', isAdmin: true } }))
        // Admin path is not blocked: status is a success code, not 403/401.
        expect([200, 201]).toContain((result as { statusCode: number }).statusCode)
        expect(db).toHaveBeenCalled()
      })
    })
  }

  describe('public read redaction (listServices & getService)', () => {
    const internalService = {
      id: VALID_UUID,
      name: 'Core API',
      url: 'http://10.0.0.5:4000/internal/health',
      enabled: true,
    }
    const failingCheck = {
      id: '22222222-2222-4222-8222-222222222222',
      serviceId: VALID_UUID,
      status: 'down',
      httpStatus: 502,
      latencyMs: 120,
      error: 'ECONNREFUSED 10.0.0.5:4000 (internal-db.flycast)',
      checkedAt: '2026-12-14T00:00:00.000Z',
    }

    it('redacts internal service.url and raw check.error for public callers on listServices and getService', async () => {
      mockFindMany.mockResolvedValueOnce([internalService]).mockResolvedValueOnce([failingCheck])
      const listResult = await listServices({ tableName: 'services' })(mockReq(), mockRes({}))
      expect(listResult.statusCode).toBe(200)
      const [listed] = listResult.body as Array<Record<string, unknown>>
      expect(listed.name).toBe('Core API')
      expect(listed).not.toHaveProperty('url')
      expect(listed.latestCheck).toMatchObject({ status: 'down', httpStatus: 502 })
      expect(listed.latestCheck).not.toHaveProperty('error')

      mockFindById.mockResolvedValueOnce(internalService)
      mockFindMany.mockResolvedValueOnce([failingCheck])
      const getResult = await getService({ tableName: 'services' })(
        { ...mockReq(), params: { id: VALID_UUID } },
        mockRes({ session: { userId: 'u1' } }),
      )
      expect(getResult.statusCode).toBe(200)
      const props = (getResult.body as { props: Record<string, unknown> }).props
      expect(props).not.toHaveProperty('url')
      const [check] = props.recentChecks as Array<Record<string, unknown>>
      expect(check).not.toHaveProperty('error')
    })

    it('preserves service.url and check.error for authenticated status admins', async () => {
      const adminRes = mockRes({ session: { userId: 'admin-1', isAdmin: true } })
      mockFindMany.mockResolvedValueOnce([internalService]).mockResolvedValueOnce([failingCheck])
      const listResult = await listServices({ tableName: 'services' })(mockReq(), adminRes)
      const [listed] = listResult.body as Array<Record<string, unknown>>
      expect(listed.url).toBe(internalService.url)
      expect((listed.latestCheck as Record<string, unknown>).error).toBe(failingCheck.error)

      mockFindById.mockResolvedValueOnce(internalService)
      mockFindMany.mockResolvedValueOnce([failingCheck])
      const getResult = await getService({ tableName: 'services' })(
        { ...mockReq(), params: { id: VALID_UUID } },
        adminRes,
      )
      const props = (getResult.body as { props: Record<string, unknown> }).props
      expect(props.url).toBe(internalService.url)
      expect((props.recentChecks as Array<Record<string, unknown>>)[0].error).toBe(
        failingCheck.error,
      )
    })
  })
})
