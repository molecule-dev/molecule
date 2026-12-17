import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { configScope, resolveBaseUrl, resolveConfig } from '../client.js'

const ENV_KEYS = [
  'INFISICAL_PROJECT_ID',
  'INFISICAL_ENVIRONMENT',
  'INFISICAL_CLIENT_ID',
  'INFISICAL_CLIENT_SECRET',
  'INFISICAL_TOKEN',
  'INFISICAL_BASE_URL',
] as const

const originalEnv = new Map(ENV_KEYS.map((key) => [key, process.env[key]]))

/** Restores the environment variables this file touches. */
function restoreEnv(): void {
  for (const [key, value] of originalEnv) {
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
}

describe('resolveBaseUrl', () => {
  it('defaults to Infisical Cloud US', () => {
    expect(resolveBaseUrl(undefined)).toBe('https://app.infisical.com/api')
    expect(resolveBaseUrl('   ')).toBe('https://app.infisical.com/api')
  })

  it('drops trailing slashes', () => {
    expect(resolveBaseUrl('https://eu.infisical.com/api///')).toBe('https://eu.infisical.com/api')
  })

  it('appends /api to a bare origin', () => {
    expect(resolveBaseUrl('https://infisical.example.com')).toBe(
      'https://infisical.example.com/api',
    )
    expect(resolveBaseUrl('http://localhost:8080/')).toBe('http://localhost:8080/api')
  })

  it('keeps an explicit sub-path', () => {
    expect(resolveBaseUrl('https://tools.example.com/infisical/api')).toBe(
      'https://tools.example.com/infisical/api',
    )
  })

  it.each([
    'not a url',
    'ftp://infisical.example.com/api',
    'https://' + 'user:pass' + '@infisical.example.com/api',
    'https://infisical.example.com/api?region=eu',
    'https://infisical.example.com/api#top',
  ])('rejects %s without echoing it', (value) => {
    let thrown: unknown
    try {
      resolveBaseUrl(value)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(TypeError)
    expect(String(thrown)).toContain('INFISICAL_BASE_URL must be an absolute http(s) URL')
    expect(String(thrown)).not.toContain('pass')
  })
})

describe('resolveConfig', () => {
  beforeEach(() => {
    for (const key of ENV_KEYS) delete process.env[key]
  })

  afterEach(restoreEnv)

  it('reads every setting from the environment at call time', () => {
    process.env.INFISICAL_PROJECT_ID = ' proj-1 '
    process.env.INFISICAL_ENVIRONMENT = 'prod'
    process.env.INFISICAL_CLIENT_ID = 'id'
    process.env.INFISICAL_CLIENT_SECRET = 'secret\n'
    process.env.INFISICAL_BASE_URL = 'https://eu.infisical.com'

    expect(resolveConfig({})).toEqual({
      baseUrl: 'https://eu.infisical.com/api',
      projectId: 'proj-1',
      environment: 'prod',
      secretPath: '/',
      auth: { kind: 'universal', clientId: 'id', clientSecret: 'secret' },
    })
  })

  it('prefers options over the environment', () => {
    process.env.INFISICAL_PROJECT_ID = 'env-project'
    process.env.INFISICAL_ENVIRONMENT = 'dev'
    process.env.INFISICAL_BASE_URL = 'https://eu.infisical.com/api'

    expect(
      resolveConfig({
        projectId: 'option-project',
        environment: 'staging',
        secretPath: '/billing',
        baseUrl: 'https://vault.example.com/api',
        token: 'option-token',
      }),
    ).toEqual({
      baseUrl: 'https://vault.example.com/api',
      projectId: 'option-project',
      environment: 'staging',
      secretPath: '/billing',
      auth: { kind: 'token', token: 'option-token' },
    })
  })

  it('treats blank values as unset', () => {
    process.env.INFISICAL_PROJECT_ID = 'proj'
    process.env.INFISICAL_ENVIRONMENT = 'prod'
    process.env.INFISICAL_TOKEN = 'env-token'

    expect(resolveConfig({ projectId: '  ', token: '' })).toMatchObject({
      projectId: 'proj',
      auth: { kind: 'token', token: 'env-token' },
    })
  })

  it('uses Universal Auth over INFISICAL_TOKEN only when a full client credential pair resolves', () => {
    process.env.INFISICAL_PROJECT_ID = 'proj'
    process.env.INFISICAL_ENVIRONMENT = 'prod'
    process.env.INFISICAL_TOKEN = 'env-token'
    process.env.INFISICAL_CLIENT_ID = 'env-id'

    expect(resolveConfig({}).auth).toEqual({ kind: 'token', token: 'env-token' })
    expect(resolveConfig({ clientSecret: 'option-secret' }).auth).toEqual({
      kind: 'universal',
      clientId: 'env-id',
      clientSecret: 'option-secret',
    })
    process.env.INFISICAL_CLIENT_SECRET = 'env-secret'
    expect(resolveConfig({}).auth).toEqual({
      kind: 'universal',
      clientId: 'env-id',
      clientSecret: 'env-secret',
    })
    expect(resolveConfig({ token: 'option-token' }).auth).toEqual({
      kind: 'token',
      token: 'option-token',
    })
  })

  it('rejects a secret path that does not start with /', () => {
    process.env.INFISICAL_PROJECT_ID = 'proj'
    process.env.INFISICAL_ENVIRONMENT = 'prod'
    process.env.INFISICAL_TOKEN = 'token'

    expect(() => resolveConfig({ secretPath: 'billing' })).toThrow(TypeError)
  })

  it.each([
    [{}, 'INFISICAL_PROJECT_ID'],
    [{ projectId: 'proj' }, 'INFISICAL_ENVIRONMENT'],
    [{ projectId: 'proj', environment: 'prod' }, 'INFISICAL_CLIENT_ID'],
    [{ projectId: 'proj', environment: 'prod', clientId: 'id' }, 'INFISICAL_CLIENT_SECRET'],
  ])('throws configNotConfiguredError for a missing setting (%o → %s)', (options, key) => {
    let thrown: unknown
    try {
      resolveConfig(options)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toMatchObject({ statusCode: 503, errorKey: 'config.notConfigured' })
    expect(String(thrown)).toContain(`${key} is not set`)
  })
})

describe('configScope', () => {
  const base = {
    baseUrl: 'https://app.infisical.com/api',
    projectId: 'proj',
    environment: 'prod',
    secretPath: '/',
    auth: { kind: 'token', token: 'token-a' },
  } as const

  it('is stable for the same configuration and never contains the credential', () => {
    expect(configScope(base)).toBe(configScope({ ...base }))
    expect(configScope(base)).not.toContain('token-a')
  })

  it('changes with the environment, folder or credential', () => {
    const scopes = new Set([
      configScope(base),
      configScope({ ...base, environment: 'dev' }),
      configScope({ ...base, secretPath: '/billing' }),
      configScope({ ...base, auth: { kind: 'token', token: 'token-b' } }),
      configScope({ ...base, auth: { kind: 'universal', clientId: 'id', clientSecret: 's' } }),
    ])
    expect(scopes.size).toBe(5)
  })
})
