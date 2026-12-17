/**
 * Tests for the server-only browser guard.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

describe('@molecule/api-icalendar-default browser guard', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
    vi.resetModules()
  })

  it('loads on a server runtime', async () => {
    await expect(import('../browser-guard.js')).resolves.toBeDefined()
  })

  it('loads under a DOM test environment that still has a node runtime', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})

    await expect(import('../browser-guard.js')).resolves.toBeDefined()
    await expect(import('../index.js')).resolves.toHaveProperty('provider')
  })

  it('throws a SERVER-ONLY error naming the package when evaluated in a browser', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})
    vi.stubGlobal('process', { versions: {} })

    await expect(import('../browser-guard.js')).rejects.toThrow(
      /@molecule\/api-icalendar-default is SERVER-ONLY/,
    )
  })

  it('runs before anything else when a browser bundle imports the package entry point', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})
    vi.stubGlobal('process', { versions: {} })

    await expect(import('../index.js')).rejects.toThrow(
      /@molecule\/api-icalendar-default is SERVER-ONLY/,
    )
  })

  it('needs both browser globals before it throws', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('process', { versions: {} })

    await expect(import('../browser-guard.js')).resolves.toBeDefined()
  })
})
