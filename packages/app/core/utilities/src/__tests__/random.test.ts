import { afterEach, expect, it, vi } from 'vitest'

import { uuid } from '../random.js'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('creates a v4 UUID when the host has no Web Crypto global', () => {
  vi.stubGlobal('crypto', undefined)
  expect(uuid).not.toThrow()
  expect(uuid()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
})
