/**
 * Tests for the server-only browser guard.
 *
 * @module
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

beforeEach(() => {
  vi.resetAllMocks()
  vi.resetModules()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('browser guard', () => {
  it('loads on a server (no browser globals)', async () => {
    await expect(import('../browser-guard.js')).resolves.toBeDefined()
  })

  it('loads where browser globals exist beside a Node runtime (jsdom tests, SSR)', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})

    await expect(import('../browser-guard.js')).resolves.toBeDefined()
  })

  it('throws, naming the package, when evaluated in a browser bundle', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})
    vi.stubGlobal('process', { versions: {} })

    await expect(import('../browser-guard.js')).rejects.toThrow(
      /@molecule\/api-ai-speech-deepgram is SERVER-ONLY/,
    )
  })

  it('throws in a browser that has no process global at all', async () => {
    vi.stubGlobal('window', {})
    vi.stubGlobal('document', {})
    vi.stubGlobal('process', undefined)

    await expect(import('../browser-guard.js')).rejects.toThrow(/SERVER-ONLY/)
  })
})
