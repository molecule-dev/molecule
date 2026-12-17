/**
 * The optional process-lifecycle wiring: a non-critical storage readiness check when
 * `@molecule/api-process-lifecycle` is present, and nothing at all when it is not.
 *
 * @module
 */

import { beforeEach, describe, expect, it, vi } from 'vitest'

const { mockRegisterReadinessCheck } = vi.hoisted(() => ({
  mockRegisterReadinessCheck: vi.fn(),
}))

vi.mock('@molecule/api-process-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  registerReadinessCheck: mockRegisterReadinessCheck,
}))

describe('registerLifecycleIntegration', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.resetModules()
  })

  it('registers a non-critical storage readiness check that runs the probe', async () => {
    const { registerLifecycleIntegration } = await import('../lifecycle.js')
    const ping = vi.fn(async () => undefined)

    registerLifecycleIntegration({ ping })

    await vi.waitFor(() => expect(mockRegisterReadinessCheck).toHaveBeenCalledTimes(1))
    expect(mockRegisterReadinessCheck).toHaveBeenCalledWith({
      name: 'storage',
      critical: false,
      timeoutMs: 2_000,
      description: 'Cloud Storage bucket answers a metadata request',
      check: ping,
    })
  })

  it('does nothing when the package is not installed', async () => {
    const { registerLifecycleIntegration } = await import('../lifecycle.js')

    expect(() =>
      registerLifecycleIntegration({ ping: async () => undefined }, () =>
        Promise.reject(new Error('Cannot find package @molecule/api-process-lifecycle')),
      ),
    ).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(mockRegisterReadinessCheck).not.toHaveBeenCalled()
  })
})
