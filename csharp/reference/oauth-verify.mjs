import { setClient } from '@molecule/api-http'
import { bond } from '@molecule/api-bond'
import { resetBondFailureThrottleForTests } from '@molecule/api-analytics'

const extended = process.argv.includes('--extended')
const logEntries = []
const failureEvents = []
const silent = () => {}
bond('logger', {
  debug: silent,
  info: silent,
  warn: (...args) => logEntries.push({ level: 'warn', args }),
  error: (...args) => logEntries.push({ level: 'error', args }),
})
if (extended) {
  bond('analytics', {
    track: async (event) => {
      failureEvents.push(event)
    },
  })
}

const names = ['google', 'discord', 'facebook', 'twitter', 'github', 'gitlab', 'linkedin', 'slack']
const profile = {
  sub: 'u1',
  id: 'u2',
  name: 'Sample',
  username: 'handle',
  login: 'git',
  email: 'case@example.org',
  verified: true,
  email_verified: true,
  confirmed_at: '2025-01-01T00:00:00Z',
  global_name: 'Display',
  description: 'Note',
  bio: 'more',
  avatar: 'h',
  avatar_url: 'https://example.org/photo',
  profile_image_url: 'image_normal',
  picture: 'photo',
}

if (!extended) {
  const rows = []
  for (const name of names) {
    const prefix = 'OAUTH_' + name.toUpperCase() + '_'
    for (const field of ['USER_URL', 'TOKEN_URL', 'EMAILS_URL']) delete process.env[prefix + field]
    process.env[prefix + 'CLIENT_ID'] = 'fixture id'
    process.env[prefix + 'CLIENT_SECRET'] = 'test&value'
    const { verify } = await import('@molecule/api-oauth-' + name)
    const success = { access_token: 'issued' }
    const addresses = [
      { verified: true, email: 'other@example.org' },
      { verified: true, email: 'primary@example.org', primary: true },
    ]
    async function run(token, user, emails = []) {
      const requests = []
      if (name === 'twitter') user = { data: user }
      setClient({
        post: async (url, body, options) => {
          requests.push({ url, body, options })
          return { data: token }
        },
        get: async (url, options) => {
          requests.push({ url, options })
          return { data: requests.length === 2 ? user : emails }
        },
      })
      let outcome
      try {
        outcome = { result: await verify('code+1', 'verifier', 'https://app.example/callback') }
      } catch (error) {
        outcome = { error: error.message }
      }
      for (const request of requests)
        request.options.headers = Object.fromEntries(new Headers(request.options.headers))
      rows.push({ name, token, user, emails, requests, outcome })
    }
    await run(success, profile, addresses)
    await run(success, profile)
    for (const user of [
      { id: '42', sub: '43' },
      { id: 21, sub: 22 },
      {},
      { id: ' ', sub: ' ' },
      {
        ...profile,
        email_verified: 'true',
        verified: 1,
        confirmed_at: '2024-02-31T12:15:00Z',
        picture: { data: { url: 'photo' } },
      },
      {
        id: 'a',
        sub: 'b',
        given_name: 'First',
        family_name: 'Last',
        verified_email: true,
        email: 'a@example.org',
        'https://slack.com/user_image_512': 'image',
      },
      { ...profile, ok: false },
    ])
      await run(success, user)
    for (const token of [
      {},
      { error: 'invalid_grant' },
      { access_token: 'bad value' },
      { access_token: 42 },
      { ok: false, access_token: 'issued' },
    ])
      await run(token, profile)
  }
  process.stdout.write(JSON.stringify(rows))
} else {
  const REASONS = {
    200: 'OK',
    302: 'Found',
    400: 'Bad Request',
    401: 'Unauthorized',
    403: 'Forbidden',
    500: 'Internal Server Error',
    502: 'Bad Gateway',
  }

  const extendedRows = []

  async function runCase({
    name,
    label,
    config,
    code = 'code+1',
    verifier = 'pkce+verifier',
    redirectUri = 'https://app.example/callback',
    steps,
    matchMessage = true,
  }) {
    const prefix = 'OAUTH_' + name.toUpperCase() + '_'
    for (const field of ['CLIENT_ID', 'CLIENT_SECRET', 'USER_URL', 'TOKEN_URL', 'EMAILS_URL']) {
      delete process.env[prefix + field]
    }
    delete process.env.APP_ORIGIN
    for (const [k, v] of Object.entries(config)) {
      if (v !== null && v !== undefined) process.env[k] = v
    }
    resetBondFailureThrottleForTests()
    logEntries.length = 0
    failureEvents.length = 0

    const { verify } = await import('@molecule/api-oauth-' + name)
    const requests = []
    let idx = 0

    function respond(step) {
      if (step.throwMessage) {
        const err = new Error(step.throwMessage)
        if (step.status) err.response = { status: step.status, data: step.body ?? null }
        throw err
      }
      const status = step.status ?? 200
      if ([301, 302, 303, 307, 308].includes(status)) {
        throw new Error('fetch failed')
      }
      const data = step.rawText !== undefined ? null : (step.body ?? null)
      if (status >= 400) {
        const err = new Error(`HTTP ${status}: ${REASONS[status] ?? ''}`)
        err.response = { status, statusText: REASONS[status] ?? '', data }
        throw err
      }
      return { status, data }
    }

    setClient({
      post: async (url, body, options) => {
        requests.push({ method: 'POST', url, body, options })
        return respond(steps[idx++])
      },
      get: async (url, options) => {
        requests.push({ method: 'GET', url, options })
        return respond(steps[idx++])
      },
    })

    let outcome
    try {
      outcome = { result: await verify(code, verifier ?? undefined, redirectUri ?? undefined) }
    } catch (error) {
      outcome = { error: error.message, status: error.status ?? null }
    }

    for (const request of requests) {
      request.options.headers = Object.fromEntries(new Headers(request.options.headers))
    }

    extendedRows.push({
      name,
      label,
      config,
      code,
      verifier,
      redirectUri,
      steps,
      matchMessage,
      requests,
      outcome,
      failures: failureEvents.map((e) => ({ name: e.name, properties: e.properties })),
      logLevels: logEntries.map((e) => e.level),
    })
  }

  const formVal = (s) => new URLSearchParams({ v: s }).toString().slice(2)

  for (const name of names) {
    const prefix = 'OAUTH_' + name.toUpperCase() + '_'
    const baseConfig = {
      [prefix + 'CLIENT_ID']: 'fixture id',
      [prefix + 'CLIENT_SECRET']: 'sec&ret+1',
      APP_ORIGIN: 'https://origin.example',
    }
    const okToken = { status: 200, body: { access_token: 'tok+val' } }
    const okUser = { status: 200, body: name === 'twitter' ? { data: profile } : profile }
    const okEmails = {
      status: 200,
      body: [{ verified: true, primary: true, email: 'primary@example.org' }],
    }
    const okSteps = name === 'github' ? [okToken, okUser, okEmails] : [okToken, okUser]

    await runCase({
      name,
      label: 'missing_client_id',
      config: { [prefix + 'CLIENT_SECRET']: 'sec&ret+1', APP_ORIGIN: 'https://origin.example' },
      steps: okSteps,
    })

    await runCase({
      name,
      label: 'missing_client_secret',
      config: { [prefix + 'CLIENT_ID']: 'fixture id', APP_ORIGIN: 'https://origin.example' },
      steps: okSteps,
    })

    const customConfig = {
      ...baseConfig,
      [prefix + 'TOKEN_URL']: `https://custom.example/${name}/token`,
      [prefix + 'USER_URL']: `https://custom.example/${name}/user`,
      ...(name === 'github'
        ? { OAUTH_GITHUB_EMAILS_URL: 'https://custom.example/github/emails' }
        : {}),
    }
    await runCase({
      name,
      label: 'custom_urls_app_origin',
      config: customConfig,
      redirectUri: null,
      steps: okSteps,
    })

    await runCase({
      name,
      label: 'falsy_access_token_zero',
      config: baseConfig,
      steps: [{ status: 200, body: { access_token: 0 } }],
    })

    await runCase({
      name,
      label: 'falsy_access_token_invalid_grant',
      config: baseConfig,
      steps: [{ status: 200, body: { error: 'invalid_grant' } }],
    })

    await runCase({
      name,
      label: 'falsy_access_token_bad_verification_code',
      config: baseConfig,
      steps: [{ status: 200, body: { error: 'bad_verification_code' } }],
    })

    await runCase({
      name,
      label: 'http_400_invalid_grant',
      config: baseConfig,
      steps: [{ status: 400, body: { error: 'invalid_grant' } }],
    })

    await runCase({
      name,
      label: 'http_401_invalid_grant',
      config: baseConfig,
      steps: [{ status: 401, body: { error: 'invalid_grant' } }],
    })

    await runCase({
      name,
      label: 'http_400_non_json',
      config: baseConfig,
      steps: [{ status: 400, rawText: 'Bad Request plain text' }],
    })

    await runCase({
      name,
      label: 'http_401_non_json',
      config: baseConfig,
      steps: [{ status: 401, rawText: 'Unauthorized plain text' }],
    })

    await runCase({
      name,
      label: 'http_500_invalid_grant',
      config: baseConfig,
      steps: [{ status: 500, body: { error: 'invalid_grant' } }],
    })

    await runCase({
      name,
      label: 'http_302_redirect',
      config: baseConfig,
      steps: [{ status: 302 }],
    })

    await runCase({
      name,
      label: 'http_200_non_json',
      config: baseConfig,
      steps: [{ status: 200, rawText: '<html>not json</html>' }],
      matchMessage: false,
    })

    const basicCreds = Buffer.from('fixture id:sec&ret+1').toString('base64')
    await runCase({
      name,
      label: 'secret_redaction_token_error',
      config: baseConfig,
      steps: [
        {
          status: 502,
          throwMessage: `upstream fail s=sec&ret+1 es=${formVal('sec&ret+1')} c=code+1 ec=${formVal('code+1')} v=pkce+verifier ev=${formVal('pkce+verifier')} b=${basicCreds}`,
        },
      ],
    })

    await runCase({
      name,
      label: 'secret_redaction_user_error',
      config: baseConfig,
      steps: [
        okToken,
        {
          status: 500,
          throwMessage: `user fail s=sec&ret+1 c=code+1 v=pkce+verifier t=tok+val et=${formVal('tok+val')} b=${basicCreds}`,
        },
      ],
    })

    await runCase({
      name,
      label: 'secret_redaction_marker_collision',
      config: baseConfig,
      code: 'RED',
      steps: [
        {
          status: 500,
          throwMessage: 'leaked RED and sec&ret+1',
        },
      ],
    })

    if (name === 'facebook') {
      for (const subcode of [36007, 36008, 36009, 99999]) {
        await runCase({
          name,
          label: `facebook_subcode_${subcode}`,
          config: baseConfig,
          steps: [
            {
              status: 400,
              body: {
                error: {
                  type: 'OAuthException',
                  code: 100,
                  error_subcode: subcode,
                  message: 'Code issue',
                },
              },
            },
          ],
        })
      }
      await runCase({
        name,
        label: 'facebook_code_1_config_error',
        config: baseConfig,
        steps: [
          {
            status: 400,
            body: { error: { type: 'OAuthException', code: 1, message: 'Bad app secret' } },
          },
        ],
      })
    }

    if (name === 'slack') {
      for (const errCode of ['invalid_code', 'code_already_used', 'invalid_client']) {
        await runCase({
          name,
          label: `slack_400_${errCode}`,
          config: baseConfig,
          steps: [{ status: 400, body: { ok: false, error: errCode } }],
        })
      }
      for (const errCode of [
        'invalid_client',
        'invalid_client_id',
        'bad_client_secret',
        'invalid_code',
        'code_already_used',
        'invalid_grant',
      ]) {
        await runCase({
          name,
          label: `slack_200_ok_false_${errCode}`,
          config: baseConfig,
          steps: [{ status: 200, body: { ok: false, error: errCode } }],
        })
      }
    }

    if (name === 'twitter') {
      await runCase({
        name,
        label: 'twitter_400_invalid_request_auth_code',
        config: baseConfig,
        steps: [
          {
            status: 400,
            body: {
              error: 'invalid_request',
              error_description: 'Value passed for the authorization code was invalid, or expired.',
            },
          },
        ],
      })
      await runCase({
        name,
        label: 'twitter_400_invalid_request_other',
        config: baseConfig,
        steps: [
          {
            status: 400,
            body: {
              error: 'invalid_request',
              error_description: 'Missing required parameter',
            },
          },
        ],
      })
      await runCase({
        name,
        label: 'twitter_explicit_user_fields',
        config: {
          ...baseConfig,
          OAUTH_TWITTER_USER_URL: 'https://custom.example/2/users/me?user.fields=created_at',
        },
        steps: [okToken, okUser],
      })
      await runCase({
        name,
        label: 'twitter_relative_user_url',
        config: {
          ...baseConfig,
          OAUTH_TWITTER_USER_URL: '/2/users/me',
        },
        steps: [okToken, okUser],
      })
    }

    if (name === 'github') {
      await runCase({
        name,
        label: 'github_emails_403_fallback_public',
        config: baseConfig,
        steps: [okToken, okUser, { status: 403, body: { message: 'Forbidden' } }],
      })
      await runCase({
        name,
        label: 'github_emails_403_no_public_email',
        config: baseConfig,
        steps: [
          okToken,
          { status: 200, body: { id: 99, login: 'octo', name: 'Octo' } },
          { status: 403, body: { message: 'Forbidden' } },
        ],
      })
      await runCase({
        name,
        label: 'github_emails_non_array',
        config: baseConfig,
        steps: [okToken, okUser, { status: 200, body: { message: 'unexpected' } }],
      })
    }
  }

  process.stdout.write(JSON.stringify(extendedRows))
}
