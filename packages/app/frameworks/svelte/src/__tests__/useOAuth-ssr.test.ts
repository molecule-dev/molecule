/**
 * SSR safety tests for `useOAuth`: verifies components calling `useOAuth()`
 * initialize cleanly in Node (`window === undefined`) without throwing.
 *
 * @module
 */

import type * as Svelte from 'svelte'
import { describe, expect, it, vi } from 'vitest'

const { mockAuthClient } = vi.hoisted(() => ({
  mockAuthClient: {
    getState: vi.fn(() => ({
      status: 'loading',
      initialized: false,
      authenticated: false,
      user: null,
      loading: false,
      error: null,
    })),
    onAuthChange: vi.fn(() => () => undefined),
    setSession: vi.fn(),
    refresh: vi.fn(async () => ({ user: null })),
  },
}))

vi.mock('svelte', async (importOriginal) => {
  const actual = await importOriginal<typeof Svelte>()
  return {
    ...actual,
    onDestroy: vi.fn(),
  }
})

vi.mock('../context.js', () => ({
  useAuthClient: () => mockAuthClient,
}))

import { useOAuth } from '../hooks/useOAuth.js'

describe('useOAuth SSR compatibility', () => {
  it('initializes and computes OAuth URLs cleanly when window is undefined', () => {
    expect(typeof window).toBe('undefined')

    const oauth = useOAuth({
      baseURL: '/api',
      oauthProviders: ['github', 'google'],
      oauthEndpoint: '/oauth',
    })

    expect(oauth.providers).toEqual(['github', 'google'])
    expect(oauth.getOAuthUrl('github')).toBe('/api/oauth/github')
  })
})
