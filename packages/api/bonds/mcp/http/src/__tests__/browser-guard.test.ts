/**
 * Tests for the server-only browser guard.
 *
 * @module
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

describe('@molecule/api-mcp-http browser guard', () => {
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
  })

  it('throws a SERVER-ONLY error naming the package when evaluated in a browser', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})
    vi.stubGlobal('process', { versions: {} })

    await expect(import('../browser-guard.js')).rejects.toThrow(
      /@molecule\/api-mcp-http is SERVER-ONLY/,
    )
  })

  it('evaluates the guard before the rest of the package', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})
    vi.stubGlobal('process', { versions: {} })

    await expect(import('../index.js')).rejects.toThrow(/@molecule\/api-mcp-http is SERVER-ONLY/)
  })
})
