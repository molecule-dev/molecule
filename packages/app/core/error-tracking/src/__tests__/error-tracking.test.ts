import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { unbond } from '@molecule/app-bond'

import {
  addBreadcrumb,
  captureException,
  captureMessage,
  flush,
  installGlobalHandlers,
  setTag,
  setUser,
} from '../error-tracking.js'
import { setProvider } from '../provider.js'
import type { ErrorTrackingProvider } from '../types.js'

type FullProvider = Required<ErrorTrackingProvider>

const makeProvider = () => ({
  captureException: vi.fn<FullProvider['captureException']>(() => 'exception-id'),
  captureMessage: vi.fn<FullProvider['captureMessage']>(() => 'message-id'),
  addBreadcrumb: vi.fn<FullProvider['addBreadcrumb']>(),
  setUser: vi.fn<FullProvider['setUser']>(),
  setTag: vi.fn<FullProvider['setTag']>(),
  installGlobalHandlers: vi.fn<FullProvider['installGlobalHandlers']>(() => vi.fn()),
  flush: vi.fn<FullProvider['flush']>(async () => true),
})

/** Every console.warn call flattened to one string, so assertions do not depend on log format. */
const warnText = (spy: ReturnType<typeof vi.spyOn>): string =>
  spy.mock.calls.map((call: unknown[]) => call.map((arg) => String(arg)).join(' ')).join('\n')

describe('error tracking convenience functions', () => {
  let warn: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  afterEach(() => {
    unbond('error-tracking')
    vi.restoreAllMocks()
  })

  describe('when no provider is bonded', () => {
    it('no-ops every call without throwing', async () => {
      expect(captureException(new Error('boom'))).toBeUndefined()
      expect(captureMessage('hello', 'warning')).toBeUndefined()
      expect(() => addBreadcrumb({ message: 'step' })).not.toThrow()
      expect(() => setUser({ id: 'u1' })).not.toThrow()
      expect(() => setUser(null)).not.toThrow()
      expect(() => setTag('feature', 'checkout')).not.toThrow()
      const cleanup = installGlobalHandlers()
      expect(() => cleanup()).not.toThrow()
      await expect(flush(100)).resolves.toBe(true)
    })
  })

  describe('when a provider is bonded', () => {
    it('delegates captureException with the original error and returns the event id', () => {
      const provider = makeProvider()
      setProvider(provider)
      const error = new Error('boom')

      expect(captureException(error, { tags: { feature: 'checkout' } })).toBe('exception-id')
      expect(provider.captureException).toHaveBeenCalledTimes(1)
      expect(provider.captureException.mock.calls[0][0]).toBe(error)
      expect(provider.captureException.mock.calls[0][1]).toEqual({ tags: { feature: 'checkout' } })
    })

    it('passes an undefined context through as undefined', () => {
      const provider = makeProvider()
      setProvider(provider)
      captureException('plain string')
      expect(provider.captureException).toHaveBeenCalledWith('plain string', undefined)
    })

    it('delegates captureMessage with level and context', () => {
      const provider = makeProvider()
      setProvider(provider)
      expect(captureMessage('queue backing up', 'warning', { route: '/orders' })).toBe('message-id')
      expect(provider.captureMessage).toHaveBeenCalledWith('queue backing up', 'warning', {
        route: '/orders',
      })
    })

    it('normalizes a provider that returns nothing to undefined', () => {
      const provider = makeProvider()
      provider.captureException.mockImplementation(() => undefined)
      provider.captureMessage.mockImplementation(() => undefined)
      setProvider(provider)
      expect(captureException(new Error('x'))).toBeUndefined()
      expect(captureMessage('x')).toBeUndefined()
    })

    it('delegates breadcrumbs, users and tags', () => {
      const provider = makeProvider()
      setProvider(provider)

      addBreadcrumb({ category: 'ui.click', message: 'Checkout', level: 'info' })
      setUser({ id: 'u1', email: 'ada@example.com', username: 'ada' })
      setUser(null)
      setTag('feature', 'checkout')

      expect(provider.addBreadcrumb).toHaveBeenCalledWith({
        category: 'ui.click',
        message: 'Checkout',
        level: 'info',
      })
      expect(provider.setUser).toHaveBeenNthCalledWith(1, {
        id: 'u1',
        email: 'ada@example.com',
        username: 'ada',
      })
      expect(provider.setUser).toHaveBeenNthCalledWith(2, null)
      expect(provider.setTag).toHaveBeenCalledWith('feature', 'checkout')
    })

    it('tolerates a provider that implements only the required methods', async () => {
      setProvider({ captureException: () => 'id', captureMessage: () => 'id' })
      expect(() => addBreadcrumb({ message: 'step' })).not.toThrow()
      expect(() => setUser({ id: 'u1' })).not.toThrow()
      expect(() => setTag('a', 1)).not.toThrow()
      const cleanup = installGlobalHandlers()
      expect(() => cleanup()).not.toThrow()
      await expect(flush()).resolves.toBe(true)
    })
  })

  describe('credential scrubbing before the provider sees data', () => {
    it('redacts credential-named context fields and URL credentials', () => {
      const provider = makeProvider()
      setProvider(provider)

      captureException(new Error('boom'), {
        tags: { token: 'tag-secret', feature: 'checkout' },
        extra: {
          password: 'hunter2',
          authorization: 'Bearer abc.def',
          cookie: 'sid=1',
          apiKey: 'k-123',
          secret: 's',
          orderId: 'o-1',
        },
        route: '/reset?token=reset-secret&page=2',
      })

      const context = provider.captureException.mock.calls[0][1]
      expect(context?.tags).toEqual({ token: '[REDACTED]', feature: 'checkout' })
      expect(context?.extra).toEqual({
        password: '[REDACTED]',
        authorization: '[REDACTED]',
        cookie: '[REDACTED]',
        apiKey: '[REDACTED]',
        secret: '[REDACTED]',
        orderId: 'o-1',
      })
      expect(context?.route).toBe('/reset?token=[REDACTED]&page=2')
      expect(JSON.stringify(context)).not.toMatch(/hunter2|abc\.def|reset-secret|tag-secret|k-123/)
    })

    it('redacts URL credentials in a captured message', () => {
      const provider = makeProvider()
      setProvider(provider)
      captureMessage('fetch https://api.example.com/x?access_token=leak failed')
      expect(provider.captureMessage.mock.calls[0][0]).toBe(
        'fetch https://api.example.com/x?access_token=[REDACTED] failed',
      )
    })

    it('redacts breadcrumb data and detaches it from later mutation', () => {
      const provider = makeProvider()
      setProvider(provider)
      const data: Record<string, unknown> = { url: '/api?apiKey=leak', status: 500 }

      addBreadcrumb({ category: 'http', data })
      data.status = 200

      expect(provider.addBreadcrumb).toHaveBeenCalledWith({
        category: 'http',
        data: { url: '/api?apiKey=[REDACTED]', status: 500 },
      })
    })

    it('redacts a tag value by its credential-named key only', () => {
      const provider = makeProvider()
      setProvider(provider)
      setTag('sessionToken', 'abc')
      setTag('feature', 'checkout')
      setTag('retries', 3)
      expect(provider.setTag.mock.calls).toEqual([
        ['sessionToken', '[REDACTED]'],
        ['feature', 'checkout'],
        ['retries', 3],
      ])
    })
  })

  describe('never throws into the caller', () => {
    it('swallows and logs a throwing captureException', () => {
      const provider = makeProvider()
      provider.captureException.mockImplementation(() => {
        throw new Error('provider down')
      })
      setProvider(provider)

      expect(captureException(new Error('boom'))).toBeUndefined()
      expect(warnText(warn)).toContain('captureException failed')
    })

    it('swallows a throw from every synchronous provider method', () => {
      const provider = makeProvider()
      const fail = (): never => {
        throw new Error('provider down')
      }
      provider.captureMessage.mockImplementation(fail)
      provider.addBreadcrumb.mockImplementation(fail)
      provider.setUser.mockImplementation(fail)
      provider.setTag.mockImplementation(fail)
      provider.installGlobalHandlers.mockImplementation(fail)
      setProvider(provider)

      expect(captureMessage('x')).toBeUndefined()
      expect(() => addBreadcrumb({ message: 'x' })).not.toThrow()
      expect(() => setUser({ id: 'x' })).not.toThrow()
      expect(() => setTag('x', 'y')).not.toThrow()
      const cleanup = installGlobalHandlers()
      expect(() => cleanup()).not.toThrow()
      const text = warnText(warn)
      for (const operation of [
        'captureMessage',
        'addBreadcrumb',
        'setUser',
        'setTag',
        'installGlobalHandlers',
      ]) {
        expect(text).toContain(`${operation} failed`)
      }
    })

    it('swallows a throwing global-handler cleanup', () => {
      const provider = makeProvider()
      provider.installGlobalHandlers.mockImplementation(() => () => {
        throw new Error('cleanup broke')
      })
      setProvider(provider)

      const cleanup = installGlobalHandlers()
      expect(provider.installGlobalHandlers).toHaveBeenCalledTimes(1)
      expect(() => cleanup()).not.toThrow()
      expect(warnText(warn)).toContain('installGlobalHandlers cleanup failed')
    })

    it('resolves false when flush rejects and passes the timeout through', async () => {
      const provider = makeProvider()
      setProvider(provider)
      await expect(flush(250)).resolves.toBe(true)
      expect(provider.flush).toHaveBeenCalledWith(250)

      provider.flush.mockImplementation(async () => {
        throw new Error('network')
      })
      await expect(flush()).resolves.toBe(false)
      expect(warnText(warn)).toContain('flush failed')
    })

    it('drops a report made from inside another report instead of recursing', () => {
      const provider = makeProvider()
      let nested: string | undefined = 'not called'
      provider.captureException.mockImplementation(() => {
        nested = captureException(new Error('nested'))
        return 'outer-id'
      })
      setProvider(provider)

      expect(captureException(new Error('outer'))).toBe('outer-id')
      expect(nested).toBeUndefined()
      expect(provider.captureException).toHaveBeenCalledTimes(1)
    })

    it('accepts new reports after a failed one', () => {
      const provider = makeProvider()
      provider.captureException.mockImplementationOnce(() => {
        throw new Error('once')
      })
      setProvider(provider)

      expect(captureException(new Error('a'))).toBeUndefined()
      expect(captureException(new Error('b'))).toBe('exception-id')
    })
  })
})
