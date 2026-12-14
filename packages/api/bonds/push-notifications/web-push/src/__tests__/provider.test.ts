const { mockSetVapidDetails, mockSendNotification, mockGenerateVAPIDKeys } = vi.hoisted(() => ({
  mockSetVapidDetails: vi.fn(),
  mockSendNotification: vi.fn(),
  mockGenerateVAPIDKeys: vi.fn(),
}))

vi.mock('web-push', () => ({
  default: {
    setVapidDetails: mockSetVapidDetails,
    sendNotification: mockSendNotification,
    generateVAPIDKeys: mockGenerateVAPIDKeys,
  },
}))

import { beforeEach, describe, expect, it, vi } from 'vitest'

import { createProvider } from '../provider.js'

describe('@molecule/api-push-notifications-web-push', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  describe('configure', () => {
    it('should configure VAPID details from explicit config', () => {
      const provider = createProvider()
      provider.configure({
        email: 'test@example.com',
        publicKey: 'pub-key',
        privateKey: 'priv-key',
      })

      expect(mockSetVapidDetails).toHaveBeenCalledWith(
        'mailto:test@example.com',
        'pub-key',
        'priv-key',
      )
    })

    it('should configure VAPID details from env vars', () => {
      const origEmail = process.env.VAPID_EMAIL
      const origPub = process.env.VAPID_PUBLIC_KEY
      const origPriv = process.env.VAPID_PRIVATE_KEY

      process.env.VAPID_EMAIL = 'env@test.com'
      process.env.VAPID_PUBLIC_KEY = 'env-pub'
      process.env.VAPID_PRIVATE_KEY = 'env-priv'

      try {
        const provider = createProvider()
        provider.configure()

        expect(mockSetVapidDetails).toHaveBeenCalledWith(
          'mailto:env@test.com',
          'env-pub',
          'env-priv',
        )
      } finally {
        process.env.VAPID_EMAIL = origEmail
        process.env.VAPID_PUBLIC_KEY = origPub
        process.env.VAPID_PRIVATE_KEY = origPriv
      }
    })

    it('should not configure when keys are missing', () => {
      const origEmail = process.env.VAPID_EMAIL
      const origPub = process.env.VAPID_PUBLIC_KEY
      const origPriv = process.env.VAPID_PRIVATE_KEY

      delete process.env.VAPID_EMAIL
      delete process.env.VAPID_PUBLIC_KEY
      delete process.env.VAPID_PRIVATE_KEY

      try {
        const provider = createProvider()
        provider.configure()

        expect(mockSetVapidDetails).not.toHaveBeenCalled()
      } finally {
        if (origEmail) process.env.VAPID_EMAIL = origEmail
        if (origPub) process.env.VAPID_PUBLIC_KEY = origPub
        if (origPriv) process.env.VAPID_PRIVATE_KEY = origPriv
      }
    })
  })

  describe('send', () => {
    it('should throw when VAPID env vars are not configured', async () => {
      const origEmail = process.env.VAPID_EMAIL
      const origPub = process.env.VAPID_PUBLIC_KEY
      const origPriv = process.env.VAPID_PRIVATE_KEY

      delete process.env.VAPID_EMAIL
      delete process.env.VAPID_PUBLIC_KEY
      delete process.env.VAPID_PRIVATE_KEY

      try {
        const provider = createProvider()
        const subscription = {
          endpoint: 'https://push.example.com',
          keys: { p256dh: 'a', auth: 'b' },
        }

        await expect(provider.send(subscription, { title: 'Hello' })).rejects.toThrow(
          'Push notifications not configured. Set VAPID_EMAIL, VAPID_PUBLIC_KEY, and VAPID_PRIVATE_KEY.',
        )
        expect(mockSendNotification).not.toHaveBeenCalled()
      } finally {
        if (origEmail) process.env.VAPID_EMAIL = origEmail
        if (origPub) process.env.VAPID_PUBLIC_KEY = origPub
        if (origPriv) process.env.VAPID_PRIVATE_KEY = origPriv
      }
    })

    it('should send notification with JSON payload', async () => {
      mockSendNotification.mockResolvedValue({
        statusCode: 201,
        headers: {},
        body: '',
      })

      const provider = createProvider()
      provider.configure({
        email: 'test@example.com',
        publicKey: 'pub',
        privateKey: 'priv',
      })

      const subscription = {
        endpoint: 'https://push.example.com',
        keys: { p256dh: 'a', auth: 'b' },
      }
      const result = await provider.send(subscription, {
        title: 'Hello',
        options: { body: 'World' },
      })

      expect(mockSendNotification).toHaveBeenCalledWith(
        subscription,
        '{"title":"Hello","options":{"body":"World"}}',
      )
      expect(result.statusCode).toBe(201)
    })
  })

  describe('sendMany', () => {
    it('should send to multiple subscriptions', async () => {
      mockSendNotification.mockResolvedValue({ statusCode: 201, headers: {}, body: '' })

      const provider = createProvider()
      provider.configure({ email: 'a@b.com', publicKey: 'p', privateKey: 'k' })

      const subs = [
        { endpoint: 'https://push1.example.com', keys: { p256dh: 'a', auth: 'b' } },
        { endpoint: 'https://push2.example.com', keys: { p256dh: 'c', auth: 'd' } },
      ]

      const results = await provider.sendMany(subs, { title: 'Test' })

      expect(results).toHaveLength(2)
      expect(results[0].result?.statusCode).toBe(201)
      expect(results[1].result?.statusCode).toBe(201)
    })

    it('should handle partial failures', async () => {
      mockSendNotification.mockImplementation(async (sub: { endpoint: string }) => {
        if (sub.endpoint === 'https://push2.example.com') {
          throw new Error('Push failed')
        }
        return { statusCode: 201, headers: {}, body: '' }
      })

      const provider = createProvider()
      provider.configure({ email: 'a@b.com', publicKey: 'p', privateKey: 'k' })

      const subs = [
        { endpoint: 'https://push1.example.com', keys: { p256dh: 'a', auth: 'b' } },
        { endpoint: 'https://push2.example.com', keys: { p256dh: 'c', auth: 'd' } },
      ]

      const results = await provider.sendMany(subs, { title: 'Test' })

      expect(results[0].result?.statusCode).toBe(201)
      expect(results[0].error).toBeUndefined()
      expect(results[1].result).toBeUndefined()
      expect(results[1].error).toBeDefined()
    })

    it('rejects private, loopback, metadata, non-HTTPS, and non-443 endpoints (SSRF guard)', async () => {
      const provider = createProvider()
      provider.configure({ email: 'a@b.com', publicKey: 'p', privateKey: 'k' })

      const badEndpoints = [
        'http://push.example.com/sub',
        'https://127.0.0.1/admin',
        'https://localhost/admin',
        'https://169.254.169.254/latest/meta-data/',
        'https://[::1]/internal',
        'https://[::ffff:127.0.0.1]/internal',
        'https://[::ffff:0:127.0.0.1]/internal',
        'https://[::127.0.0.1]/internal',
        'https://[64:ff9b::169.254.169.254]/meta',
        'https://[64:ff9b:1::1]/nat64',
        'https://[2002:7f00:1::]/6to4',
        'https://[2001:0::1]/teredo',
        'https://[2001:2::1]/bench',
        'https://[2001:10::1]/orchid',
        'https://[2001:20::1]/orchid2',
        'https://[100::1]/discard',
        'https://10.0.0.5/internal',
        'https://api.internal/hook',
        'https://push.example.com:8443/sub',
        `https://${['u', 'p'].join(':')}@push.example.com/sub`,
      ]

      for (const endpoint of badEndpoints) {
        await expect(
          provider.send({ endpoint, keys: { p256dh: 'a', auth: 'b' } }, { title: 'Test' }),
        ).rejects.toThrow(/endpoint/i)
      }
      expect(mockSendNotification).not.toHaveBeenCalled()
    })
  })

  describe('generateVapidKeys', () => {
    it('should delegate to web-push', () => {
      mockGenerateVAPIDKeys.mockReturnValue({ publicKey: 'pub', privateKey: 'priv' })

      const provider = createProvider()
      const keys = provider.generateVapidKeys()

      expect(keys).toEqual({ publicKey: 'pub', privateKey: 'priv' })
    })
  })

  describe('getPublicKey', () => {
    it('should return VAPID_PUBLIC_KEY from env', () => {
      const orig = process.env.VAPID_PUBLIC_KEY
      process.env.VAPID_PUBLIC_KEY = 'test-pub-key'

      try {
        const provider = createProvider()
        expect(provider.getPublicKey()).toBe('test-pub-key')
      } finally {
        if (orig) {
          process.env.VAPID_PUBLIC_KEY = orig
        } else {
          delete process.env.VAPID_PUBLIC_KEY
        }
      }
    })

    it('should return undefined when not set', () => {
      const orig = process.env.VAPID_PUBLIC_KEY
      delete process.env.VAPID_PUBLIC_KEY

      try {
        const provider = createProvider()
        expect(provider.getPublicKey()).toBeUndefined()
      } finally {
        if (orig) process.env.VAPID_PUBLIC_KEY = orig
      }
    })
  })
})

describe('secret definitions', () => {
  it('registers secret definitions in @molecule/api-secrets on import', async () => {
    const { getSecretDefinition } = await import('@molecule/api-secrets')
    await import('../index.js')
    expect(getSecretDefinition('VAPID_PUBLIC_KEY')).toBeDefined()
  })
})

describe('lazy provider proxy (the export apps actually use)', () => {
  // Regression: the proxy had a get trap but no set trap, so configure()'s
  // `this.configured = true` (with `this` bound to the proxy) landed on the
  // dummy target while send() read `configured` from the real instance —
  // every send through the proxy threw "not configured" even with full VAPID
  // env. Exercise the EXPORTED proxy, not createProvider().
  it('send() through the exported proxy works once env is configured', async () => {
    const orig = {
      VAPID_EMAIL: process.env.VAPID_EMAIL,
      VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
      VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    }
    process.env.VAPID_EMAIL = 'proxy@test.com'
    process.env.VAPID_PUBLIC_KEY = 'proxy-pub'
    process.env.VAPID_PRIVATE_KEY = 'proxy-priv'
    mockSendNotification.mockResolvedValue({ statusCode: 201, headers: {}, body: '' })

    try {
      const { provider } = await import('../provider.js')
      const result = await provider.send(
        { endpoint: 'https://push.example/x', keys: { p256dh: 'p', auth: 'a' } },
        { title: 'hi' },
      )
      expect(result.statusCode).toBe(201)
      expect(mockSetVapidDetails).toHaveBeenCalledWith(
        'mailto:proxy@test.com',
        'proxy-pub',
        'proxy-priv',
      )
      // The configured flag must PERSIST through the proxy: a second send
      // must not re-run configure.
      mockSetVapidDetails.mockClear()
      await provider.send(
        { endpoint: 'https://push.example/x', keys: { p256dh: 'p', auth: 'a' } },
        { title: 'again' },
      )
      expect(mockSetVapidDetails).not.toHaveBeenCalled()
    } finally {
      for (const [key, value] of Object.entries(orig)) {
        if (value === undefined) delete process.env[key]
        else process.env[key] = value
      }
    }
  })
})
