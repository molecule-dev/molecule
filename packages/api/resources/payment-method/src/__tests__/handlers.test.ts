const { mockCreate, mockFindOne, mockFindMany, mockUpdateMany, mockDeleteById, mockGet } =
  vi.hoisted(() => ({
    mockCreate: vi.fn(),
    mockFindOne: vi.fn(),
    mockFindMany: vi.fn(),
    mockUpdateMany: vi.fn(),
    mockDeleteById: vi.fn(),
    mockGet: vi.fn(),
  }))

vi.mock('@molecule/api-database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  create: mockCreate,
  findOne: mockFindOne,
  findMany: mockFindMany,
  updateMany: mockUpdateMany,
  deleteById: mockDeleteById,
}))

vi.mock('@molecule/api-bond', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  get: mockGet,
  // api-resource's respondError (imported by the handlers) calls getLogger() at
  // module load — provide a noop logger so the barrel import resolves.
  getLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
  }),
}))

vi.mock('@molecule/api-i18n', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  t: vi.fn(
    (key: string, _vars: unknown, opts?: { defaultValue?: string }) => opts?.defaultValue ?? key,
  ),
}))

vi.mock('@molecule/api-logger', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as BondModule from '@molecule/api-bond'
import { bond, unbond } from '@molecule/api-bond'

import { createSetupIntent } from '../handlers/createSetupIntent.js'
import { deletePaymentMethod } from '../handlers/deletePaymentMethod.js'
import { listPaymentMethods } from '../handlers/listPaymentMethods.js'
import { setDefaultPaymentMethod } from '../handlers/setDefaultPaymentMethod.js'
import { requestHandlerMap } from '../requestHandlerMap.js'
import { routes } from '../routes.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mockReq(overrides: Record<string, unknown> = {}): any {
  return {
    params: {},
    body: {},
    ...overrides,
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mockRes(overrides: Record<string, unknown> = {}): any {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const res: any = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
    end: vi.fn(),
    locals: { session: { userId: 'user-1' } },
    ...overrides,
  }
  return res
}

const ROW = {
  id: 'pm-1',
  userId: 'user-1',
  provider: 'stripe',
  providerCustomerId: 'cus_123',
  providerPaymentMethodId: 'pm_abc',
  last4: '4242',
  brand: 'visa',
  expMonth: 12,
  expYear: 2030,
  isDefault: true,
  createdAt: '2024-01-01T00:00:00Z',
}

describe('@molecule/api-resource-payment-method handlers', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    mockFindOne.mockResolvedValue(null)
    mockFindMany.mockResolvedValue([])
    mockCreate.mockImplementation((_table, data) => Promise.resolve({ data }))
  })

  describe('createSetupIntent', () => {
    it('applies the bonded rate limit before minting the current user a setup credential', async () => {
      expect(routes.find((route) => route.handler === 'createSetupIntent')?.middlewares).toContain(
        'rateLimitSetupIntent',
      )
      const consume = vi.fn().mockResolvedValue({
        allowed: false,
        total: 1,
        remaining: 0,
        resetAt: new Date(),
      })
      // The workspace runner can inline api-resource and route its bond lookup through this mock.
      const { get } = await vi.importActual<typeof BondModule>('@molecule/api-bond')
      mockGet.mockImplementation(get)
      bond('rate-limit', { consume })
      const res = mockRes()
      const next = vi.fn()

      try {
        await requestHandlerMap.rateLimitSetupIntent(mockReq(), res, next)
      } finally {
        unbond('rate-limit')
      }

      expect(consume).toHaveBeenCalledExactlyOnceWith(
        'resource:payment-method:setup-intent:actor:user-1',
      )
      expect(res.status).toHaveBeenCalledWith(429)
      expect(next).not.toHaveBeenCalled()
      expect(mockFindMany).not.toHaveBeenCalled()
    })
    it('returns 401 when not authenticated', async () => {
      const req = mockReq()
      const res = mockRes({ locals: {} })
      await createSetupIntent(req, res)
      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('returns 201 with the SetupIntent payload', async () => {
      const provider = {
        providerName: 'stripe',
        createSetupIntent: vi
          .fn()
          .mockResolvedValue({ id: 'seti_1', clientSecret: 'cs_1', customerId: 'cus_123' }),
      }
      mockGet.mockReturnValue(provider)
      mockFindOne.mockResolvedValueOnce({ customerId: 'cus_123' })

      const req = mockReq()
      const res = mockRes()

      await createSetupIntent(req, res)

      expect(res.status).toHaveBeenCalledWith(201)
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'seti_1', clientSecret: 'cs_1', provider: 'stripe' }),
      )
    })

    it('returns 503 when the bond is not wired', async () => {
      mockGet.mockReturnValue(undefined)
      const req = mockReq()
      const res = mockRes()

      await createSetupIntent(req, res)

      expect(res.status).toHaveBeenCalledWith(503)
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ errorKey: 'paymentMethod.error.setupIntentFailed' }),
      )
    })

    it('returns 503 config.notConfigured when the provider throws a tagged config error (missing STRIPE_SECRET_KEY)', async () => {
      // The conversion-path payoff: instead of an opaque 500 at "add a card", the user
      // gets an actionable 503 + 'config.notConfigured' (→ "add STRIPE_SECRET_KEY").
      const provider = {
        providerName: 'stripe',
        createSetupIntent: vi.fn().mockRejectedValue(
          Object.assign(new Error('STRIPE_SECRET_KEY is not set.'), {
            statusCode: 503,
            errorKey: 'config.notConfigured',
          }),
        ),
      }
      mockGet.mockReturnValue(provider)
      mockFindMany.mockResolvedValueOnce([ROW])
      const req = mockReq()
      const res = mockRes()

      await createSetupIntent(req, res)

      expect(res.status).toHaveBeenCalledWith(503)
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ errorKey: 'config.notConfigured' }),
      )
    })
  })

  describe('listPaymentMethods', () => {
    it('returns 401 when not authenticated', async () => {
      const req = mockReq()
      const res = mockRes({ locals: {} })
      await listPaymentMethods(req, res)
      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('returns saved payment methods', async () => {
      mockFindMany.mockResolvedValueOnce([ROW])
      const req = mockReq()
      const res = mockRes()

      await listPaymentMethods(req, res)

      expect(res.json).toHaveBeenCalledWith([
        expect.objectContaining({ id: 'pm-1', brand: 'visa', last4: '4242' }),
      ])
    })

    it('returns 500 on database error', async () => {
      mockFindMany.mockRejectedValueOnce(new Error('db down'))
      const req = mockReq()
      const res = mockRes()

      await listPaymentMethods(req, res)
      expect(res.status).toHaveBeenCalledWith(500)
    })
  })

  describe('setDefaultPaymentMethod', () => {
    it('returns 401 when not authenticated', async () => {
      const req = mockReq({ params: { id: 'pm-1' } })
      const res = mockRes({ locals: {} })
      await setDefaultPaymentMethod(req, res)
      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('returns 400 when id is missing', async () => {
      const req = mockReq()
      const res = mockRes()
      await setDefaultPaymentMethod(req, res)
      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('returns 404 when method is not found', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      const req = mockReq({ params: { id: 'pm-x' } })
      const res = mockRes()

      await setDefaultPaymentMethod(req, res)

      expect(res.status).toHaveBeenCalledWith(404)
    })

    it('returns the promoted method', async () => {
      mockFindOne
        .mockResolvedValueOnce(ROW) // ownership check
        .mockResolvedValueOnce({ ...ROW, isDefault: true })
      mockUpdateMany.mockResolvedValue({})

      const req = mockReq({ params: { id: 'pm-1' } })
      const res = mockRes()

      await setDefaultPaymentMethod(req, res)

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'pm-1', isDefault: true }),
      )
    })
  })

  describe('deletePaymentMethod', () => {
    it('returns 401 when not authenticated', async () => {
      const req = mockReq({ params: { id: 'pm-1' } })
      const res = mockRes({ locals: {} })
      await deletePaymentMethod(req, res)
      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('returns 400 when id is missing', async () => {
      const req = mockReq()
      const res = mockRes()
      await deletePaymentMethod(req, res)
      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('returns 404 when method is not found', async () => {
      mockFindOne.mockResolvedValueOnce(null)
      const req = mockReq({ params: { id: 'pm-x' } })
      const res = mockRes()

      await deletePaymentMethod(req, res)

      expect(res.status).toHaveBeenCalledWith(404)
    })

    it('returns 204 after detach + delete', async () => {
      mockFindOne.mockResolvedValueOnce(ROW)
      mockGet.mockReturnValue({
        providerName: 'stripe',
        detachPaymentMethod: vi.fn().mockResolvedValue(true),
      })

      const req = mockReq({ params: { id: 'pm-1' } })
      const res = mockRes()

      await deletePaymentMethod(req, res)

      expect(mockDeleteById).toHaveBeenCalledWith('payment_methods', 'pm-1')
      expect(res.status).toHaveBeenCalledWith(204)
      expect(res.end).toHaveBeenCalled()
    })
  })
})
