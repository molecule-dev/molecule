/**
 * Tests for the optional process-lifecycle readiness check.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { ProcessLifecycleRegistrar } from '../lifecycle.js'
import { registerLifecycleIntegration } from '../lifecycle.js'

describe('registerLifecycleIntegration', () => {
  beforeEach(() => {
    vi.resetAllMocks()
  })

  it('registers a non-critical storage readiness check that runs the probe', async () => {
    const registerReadinessCheck = vi.fn<ProcessLifecycleRegistrar['registerReadinessCheck']>()
    const ping = vi.fn(async () => {})
    registerLifecycleIntegration({ ping }, async () => ({ registerReadinessCheck }))

    await vi.waitFor(() => expect(registerReadinessCheck).toHaveBeenCalledTimes(1))
    const check = registerReadinessCheck.mock.calls[0]?.[0]
    expect(check).toMatchObject({ name: 'storage', critical: false, timeoutMs: 2_000 })
    await check?.check()
    expect(ping).toHaveBeenCalledTimes(1)
  })

  it('passes a failing probe through as a failing check', async () => {
    const registerReadinessCheck = vi.fn<ProcessLifecycleRegistrar['registerReadinessCheck']>()
    const failure = new Error('container missing')
    registerLifecycleIntegration(
      {
        ping: async () => {
          throw failure
        },
      },
      async () => ({ registerReadinessCheck }),
    )
    await vi.waitFor(() => expect(registerReadinessCheck).toHaveBeenCalledTimes(1))
    await expect(registerReadinessCheck.mock.calls[0]?.[0].check()).rejects.toBe(failure)
  })

  it('does nothing when the lifecycle package is not installed', async () => {
    const load = vi.fn(async (): Promise<ProcessLifecycleRegistrar> => {
      throw new Error("Cannot find package '@molecule/api-process-lifecycle'")
    })
    expect(() => registerLifecycleIntegration({ ping: async () => {} }, load)).not.toThrow()
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1))
  })
})
