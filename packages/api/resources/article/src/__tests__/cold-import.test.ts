import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const RESOURCE_ACCESS_POLICIES_KEY = Symbol.for('@molecule/api-resource/access-policies')
const RESOURCE_ID_RESOLVERS_KEY = Symbol.for('@molecule/api-resource/id-resolvers')
const RESOURCE_TYPE_ALIASES_KEY = Symbol.for('@molecule/api-resource/type-aliases')

function getMap(key: symbol): Map<string, unknown> | undefined {
  return (globalThis as Record<symbol, Map<string, unknown> | undefined>)[key]
}

function clearRegistries(): void {
  getMap(RESOURCE_ACCESS_POLICIES_KEY)?.clear()
  getMap(RESOURCE_ID_RESOLVERS_KEY)?.clear()
  getMap(RESOURCE_TYPE_ALIASES_KEY)?.clear()
}

describe('cold-import article access policy registration (M8)', () => {
  beforeEach(() => {
    clearRegistries()
    vi.resetModules()
  })

  afterEach(() => {
    clearRegistries()
  })

  it('does not auto-register policies on bare import and respects registerAccessPolicy: false', async () => {
    const routerMod = await import('../router.js')

    expect(getMap(RESOURCE_ACCESS_POLICIES_KEY)?.has('article') ?? false).toBe(false)
    expect(getMap(RESOURCE_ACCESS_POLICIES_KEY)?.has('articles') ?? false).toBe(false)
    expect(getMap(RESOURCE_ID_RESOLVERS_KEY)?.has('article') ?? false).toBe(false)

    routerMod.createArticleRouter({ registerAccessPolicy: false })
    expect(getMap(RESOURCE_ACCESS_POLICIES_KEY)?.has('article') ?? false).toBe(false)
    expect(getMap(RESOURCE_ID_RESOLVERS_KEY)?.has('article') ?? false).toBe(false)

    // Pre-registered custom policy is preserved while canonical ID resolution is still registered.
    const customPolicy = vi.fn(() => true)
    const policies =
      getMap(RESOURCE_ACCESS_POLICIES_KEY) ??
      ((globalThis as Record<symbol, Map<string, unknown>>)[RESOURCE_ACCESS_POLICIES_KEY] =
        new Map())
    policies.set('article', customPolicy)

    routerMod.createArticleRouter({ registerAccessPolicy: true })
    expect(getMap(RESOURCE_ACCESS_POLICIES_KEY)?.get('article')).toBe(customPolicy)
    expect(getMap(RESOURCE_ACCESS_POLICIES_KEY)?.has('articles')).toBe(true)
    expect(getMap(RESOURCE_ID_RESOLVERS_KEY)?.has('article')).toBe(true)
    expect(getMap(RESOURCE_TYPE_ALIASES_KEY)?.get('articles')).toBe('article')
  })

  it('registers draft protection and canonical resolution on portable createArticleHandlers and lazy default handlers', async () => {
    const httpMod = await import('../handlers/http.js')

    // Cold import of portable handlers must not mutate global policy registries.
    expect(getMap(RESOURCE_ACCESS_POLICIES_KEY)?.has('article') ?? false).toBe(false)
    expect(getMap(RESOURCE_ID_RESOLVERS_KEY)?.has('article') ?? false).toBe(false)

    // Explicit opt-out keeps registry untouched.
    httpMod.createArticleHandlers({ registerAccessPolicy: false })
    expect(getMap(RESOURCE_ACCESS_POLICIES_KEY)?.has('article') ?? false).toBe(false)

    // Default createArticleHandlers() registers policy, resolver, and alias immediately.
    httpMod.createArticleHandlers()
    expect(getMap(RESOURCE_ACCESS_POLICIES_KEY)?.has('article')).toBe(true)
    expect(getMap(RESOURCE_ID_RESOLVERS_KEY)?.has('article')).toBe(true)
    expect(getMap(RESOURCE_TYPE_ALIASES_KEY)?.get('articles')).toBe('article')

    // Default lazy handler invocation also registers policy and resolver cleanly.
    clearRegistries()
    const fakeRes = {
      statusCode: 200,
      status(code: number) {
        this.statusCode = code
        return this
      },
      json() {
        return this
      },
      end() {
        return this
      },
      set() {
        return this
      },
      locals: {},
    }
    await httpMod.tags({ params: {}, query: {}, body: {}, headers: {} } as never, fakeRes as never)
    expect(getMap(RESOURCE_ACCESS_POLICIES_KEY)?.has('article')).toBe(true)
    expect(getMap(RESOURCE_ID_RESOLVERS_KEY)?.has('article')).toBe(true)
  })
})
