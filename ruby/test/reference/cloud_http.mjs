import http from 'node:http'

const out = { httpRelay: [], supabase: [], elasticsearch: [] }

function normHeaders(h) {
  if (!h) return {}
  if (h instanceof Headers) {
    const obj = {}
    h.forEach((v, k) => {
      obj[k.toLowerCase()] = v
    })
    return obj
  }
  const obj = {}
  for (const [k, v] of Object.entries(h)) obj[k.toLowerCase()] = v
  return obj
}

// 1. @molecule/api-http-relay
{
  const relayMod = await import('@molecule/api-http-relay')
  const { authorizationFor, createRelayClient, createRelayFetch, isRelayError } = relayMod

  out.httpRelay.push({
    name: 'authorization_for',
    op: 'authorizationFor',
    args: ['proj_1:mac_abc', 'alreadyEncoded==', 'Basic proj_2:mac_xyz'],
    replies: [],
    calls: [],
    outcome: {
      result: [
        authorizationFor('proj_1:mac_abc'),
        authorizationFor('alreadyEncoded=='),
        authorizationFor('Basic proj_2:mac_xyz'),
      ],
    },
  })

  async function runClient(name, relayOpts, op, args, replies, useFetch = false) {
    const calls = []
    let idx = 0
    const mockFetch = async (url, init = {}) => {
      const method = (init.method ?? 'GET').toUpperCase()
      const body = typeof init.body === 'string' ? init.body : null
      calls.push({ url: String(url), method, headers: normHeaders(init.headers), body })
      const reply = replies[idx++] ?? {
        status: 200,
        headers: { 'x-relay-status': '200' },
        body: '{}',
      }
      if (reply.throwError) throw new Error(reply.throwError)
      const raw = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body ?? {})
      return new Response(raw, { status: reply.status ?? 200, headers: reply.headers ?? {} })
    }
    const opts = { ...relayOpts, fetch: mockFetch }
    if (relayOpts.bypassHost) {
      opts.bypass = (u) => u.hostname === relayOpts.bypassHost
    }
    let outcome
    try {
      if (useFetch) {
        const rf = createRelayFetch(opts)
        const init = args[1]?.streaming ? { method: 'POST', body: new ReadableStream() } : args[1]
        const res = await rf(args[0], init)
        outcome = {
          result: {
            status: res.status,
            statusText: res.statusText,
            url: res.url || args[0],
            redirected: res.redirected,
            headers: normHeaders(res.headers),
            body: await res.text(),
          },
        }
      } else {
        const client = createRelayClient(opts)
        const res = await client[op](...args)
        outcome = {
          result: {
            status: res.status,
            statusText: res.statusText,
            headers: res.headers,
            data: res.data,
          },
        }
      }
    } catch (e) {
      outcome = {
        error: e.message,
        isRelay: isRelayError(e),
        ...(isRelayError(e) ? { kind: e.kind, code: e.code, status: e.status ?? null } : {}),
        ...(e.response ? { responseStatus: e.response.status, responseData: e.response.data } : {}),
      }
    }
    out.httpRelay.push({ name, relayOpts, op, args, replies, useFetch, calls, outcome })
  }

  const base = { relayUrl: 'https://relay.test/api/egress-relay', credential: 'proj1:sec1' }

  await runClient(
    'get_json_with_params',
    base,
    'get',
    [
      '/items',
      {
        baseURL: 'https://api.example.test',
        params: { q: 'hi', skip: undefined, page: 2 },
        headers: { 'X-Custom': 'yes' },
      },
    ],
    [
      {
        status: 200,
        headers: {
          'x-relay-status': '200',
          'access-control-allow-origin': '*',
          'content-type': 'application/json',
          'x-upstream': 'ok',
        },
        body: { items: [1, 2] },
      },
    ],
  )

  await runClient(
    'post_json_body',
    base,
    'post',
    ['https://api.example.test/orders', { total: 42 }, { headers: { Authorization: 'Bearer up' } }],
    [
      {
        status: 200,
        headers: { 'x-relay-status': '201', 'content-type': 'application/json' },
        body: { id: 'o-1' },
      },
    ],
  )

  await runClient(
    'text_response',
    base,
    'get',
    ['https://api.example.test/plain', { responseType: 'text' }],
    [
      {
        status: 200,
        headers: { 'x-relay-status': '200', 'content-type': 'text/plain' },
        body: 'hello world',
      },
    ],
  )

  await runClient(
    'non_json_as_null',
    base,
    'get',
    ['https://api.example.test/html'],
    [
      {
        status: 200,
        headers: { 'x-relay-status': '200', 'content-type': 'text/html' },
        body: '<html>hi</html>',
      },
    ],
  )

  await runClient(
    'upstream_402_not_relay_error',
    base,
    'get',
    ['https://api.stripe.test/v1/charges'],
    [
      {
        status: 200,
        headers: { 'x-relay-status': '402', 'content-type': 'application/json' },
        body: { error: 'card_declined' },
      },
    ],
  )

  await runClient(
    'relay_refused_403',
    base,
    'get',
    ['https://blocked.test/'],
    [
      {
        status: 403,
        headers: { 'x-relay-error': '1', 'content-type': 'application/json' },
        body: { error: 'Host blocked: blocked.test' },
      },
    ],
  )

  await runClient(
    'relay_unavailable_502',
    base,
    'get',
    ['https://api.example.test/'],
    [{ status: 502, headers: {}, body: 'Bad Gateway' }],
  )

  await runClient(
    'relay_network_error',
    base,
    'get',
    ['https://api.example.test/'],
    [{ throwError: 'ECONNREFUSED' }],
  )

  await runClient(
    'relay_protocol_error',
    base,
    'get',
    ['https://api.example.test/'],
    [{ status: 200, headers: {}, body: 'not a relay' }],
  )

  await runClient(
    'redirect_302_cross_origin_downgrade',
    base,
    'post',
    [
      'https://a.example.test/start',
      { a: 1 },
      { headers: { Authorization: 'Bearer secret', Cookie: 's=1', 'X-Keep': 'ok' } },
    ],
    [
      {
        status: 200,
        headers: { 'x-relay-status': '302', location: 'https://b.example.test/final' },
        body: '',
      },
      {
        status: 200,
        headers: { 'x-relay-status': '200', 'content-type': 'application/json' },
        body: { ok: true },
      },
    ],
  )

  await runClient(
    'redirect_307_preserves_post',
    base,
    'post',
    ['https://a.example.test/v1', { x: 2 }, { headers: { Authorization: 'Bearer stay' } }],
    [
      { status: 200, headers: { 'x-relay-status': '307', location: '/v2' }, body: '' },
      {
        status: 200,
        headers: { 'x-relay-status': '200', 'content-type': 'application/json' },
        body: { v: 2 },
      },
    ],
  )

  await runClient(
    'redirect_manual_fetch',
    base,
    'fetch',
    ['https://a.example.test/r', { redirect: 'manual' }],
    [
      {
        status: 200,
        headers: {
          'x-relay-status': '302',
          'content-type': 'text/plain',
          location: 'https://b.example.test/next',
        },
        body: '',
      },
    ],
    true,
  )

  await runClient(
    'redirect_error_mode',
    base,
    'get',
    ['https://a.example.test/r', { redirect: 'error' }],
    [
      {
        status: 200,
        headers: { 'x-relay-status': '301', location: 'https://a.example.test/next' },
        body: '',
      },
    ],
  )

  await runClient(
    'redirect_too_many',
    { ...base, maxRedirects: 1 },
    'get',
    ['https://a.example.test/r1'],
    [
      { status: 200, headers: { 'x-relay-status': '302', location: '/r2' }, body: '' },
      { status: 200, headers: { 'x-relay-status': '302', location: '/r3' }, body: '' },
    ],
  )

  await runClient(
    'redirect_non_http_scheme',
    base,
    'get',
    ['https://a.example.test/r1'],
    [
      {
        status: 200,
        headers: { 'x-relay-status': '302', location: 'file:///etc/passwd' },
        body: '',
      },
    ],
  )

  await runClient(
    'bypass_relay_self',
    base,
    'fetch',
    ['https://relay.test/api/egress-relay', { method: 'GET' }],
    [{ status: 200, headers: { 'content-type': 'text/plain' }, body: 'direct-self' }],
    true,
  )

  await runClient(
    'bypass_predicate',
    { ...base, bypassHost: 'local.internal' },
    'fetch',
    ['https://local.internal/health', { method: 'GET' }],
    [{ status: 200, headers: { 'content-type': 'text/plain' }, body: 'direct-bypass' }],
    true,
  )

  await runClient('missing_url', { credential: 'p:m' }, 'get', ['https://a.example.test/'], [])
  await runClient(
    'missing_cred',
    { relayUrl: 'https://relay.test/api/egress-relay' },
    'get',
    ['https://a.example.test/'],
    [],
  )
  await runClient(
    'invalid_url',
    { relayUrl: 'not a url', credential: 'p:m' },
    'get',
    ['https://a.example.test/'],
    [],
  )
  await runClient(
    'streaming_body_rejected',
    base,
    'fetch',
    ['https://a.example.test/up', { streaming: true }],
    [],
    true,
  )
}

// 2. @molecule/api-external-auth-supabase
{
  const supa = await import('@molecule/api-external-auth-supabase')

  async function runSupa(name, fn, replies = []) {
    const calls = []
    let idx = 0
    globalThis.fetch = async (url, init = {}) => {
      const headers = normHeaders(init.headers)
      calls.push({
        url: String(url),
        method: (init.method ?? 'GET').toUpperCase(),
        apikey: headers.apikey,
        authorization: headers.authorization,
      })
      const reply = replies[idx++] ?? { status: 200, body: {} }
      if (reply.throwError) throw new Error(reply.throwError)
      return new Response(JSON.stringify(reply.body ?? {}), {
        status: reply.status ?? 200,
        headers: { 'content-type': 'application/json' },
      })
    }
    let outcome
    try {
      const res = await fn()
      outcome = { result: res === undefined ? null : res }
    } catch (e) {
      outcome = { error: e.message }
    }
    out.supabase.push({ name, replies, calls, outcome })
  }

  supa.resetSupabase()
  await runSupa('empty_token_unconfigured', () => supa.provider.verifyUserToken(''))
  await runSupa('nonempty_token_unconfigured', () => supa.provider.verifyUserToken('some-jwt'))
  await runSupa('service_client_missing_key', () => supa.getServiceClient())

  supa.configureSupabase({ url: 'https://proj.supabase.test', anonKey: 'anon-pub-key' })
  await runSupa('has_service_role_false', () => supa.hasServiceRole())
  await runSupa('verify_valid_user', () => supa.provider.verifyUserToken('user-jwt-1'), [
    { status: 200, body: { id: 'uid-123', email: 'alice@example.test', aud: 'authenticated' } },
  ])
  await runSupa('verify_user_without_email', () => supa.provider.verifyUserToken('user-jwt-2'), [
    { status: 200, body: { id: 'uid-456' } },
  ])
  await runSupa('verify_401_null', () => supa.provider.verifyUserToken('bad-jwt'), [
    { status: 401, body: { message: 'invalid jwt' } },
  ])
  await runSupa('verify_network_error_null', () => supa.provider.verifyUserToken('err-jwt'), [
    { throwError: 'network down' },
  ])

  supa.configureSupabase({ serviceRoleKey: 'svc-role-secret' })
  await runSupa('has_service_role_true', () => supa.hasServiceRole())
  await runSupa('service_client_ready', () => {
    const c = supa.getServiceClient()
    return Boolean(c)
  })

  supa.resetSupabase()
  process.env.VITE_SUPABASE_URL = 'https://vite.supabase.test'
  process.env.VITE_SUPABASE_PUBLISHABLE_KEY = 'vite-pub-key'
  try {
    await runSupa('env_vite_fallback', () => supa.provider.verifyUserToken('vite-jwt'), [
      { status: 200, body: { id: 'uid-vite', email: 'v@example.test' } },
    ])
  } finally {
    delete process.env.VITE_SUPABASE_URL
    delete process.env.VITE_SUPABASE_PUBLISHABLE_KEY
    supa.resetSupabase()
  }
}

// 3. @molecule/api-search-elasticsearch
{
  const { createProvider } = await import('@molecule/api-search-elasticsearch')
  let nextReply = { status: 200, body: {} }
  let recorded = []

  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      recorded.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization ?? null,
        contentType: req.headers['content-type'] ?? null,
        body: rawBody.length > 0 ? rawBody : null,
      })
      const reply = nextReply
      res.writeHead(reply.status ?? 200, {
        'content-type': 'application/json',
        'x-elastic-product': 'Elasticsearch',
      })
      res.end(JSON.stringify(reply.body ?? {}))
    })
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const baseUrl = `http://127.0.0.1:${port}`

  try {
    const provider = createProvider({
      node: baseUrl,
      apiKey: 'es-api-key',
      indexPrefix: 'pref',
      maxRetries: 0,
    })
    const basicProvider = createProvider({
      node: baseUrl,
      username: 'elastic',
      password: 'secret',
      maxRetries: 0,
    })

    async function runEs(name, target, op, args, reply = { status: 200, body: {} }) {
      recorded = []
      nextReply = reply
      let outcome
      try {
        const res = await target[op](...args)
        if (op === 'search' && res && typeof res.processingTimeMs === 'number') {
          const { processingTimeMs, ...rest } = res
          outcome = { result: rest }
        } else {
          outcome = { result: res === undefined ? null : res }
        }
      } catch (e) {
        outcome = { error: e.message, errorName: e.name }
      }
      out.elasticsearch.push({ name, op, args, reply, calls: recorded, outcome })
    }

    await runEs(
      'create_index_schema',
      provider,
      'createIndex',
      [
        'items',
        {
          fields: {
            title: 'text',
            category: 'keyword',
            price: 'number',
            active: 'boolean',
            created: 'date',
            loc: 'geo',
          },
          filterableFields: ['category'],
        },
      ],
      { status: 200, body: { acknowledged: true } },
    )

    await runEs('create_index_exists', provider, 'createIndex', ['items'], {
      status: 400,
      body: { error: { type: 'resource_already_exists_exception', reason: 'exists' }, status: 400 },
    })

    await runEs('create_index_text_filterable_err', provider, 'createIndex', [
      'items',
      { fields: { title: 'text' }, filterableFields: ['title'] },
    ])

    await runEs(
      'index_doc',
      provider,
      'index',
      ['items', 'doc-1', { title: 'Ruby', category: 'lang', price: 10 }],
      {
        status: 201,
        body: { _id: 'doc-1', result: 'created' },
      },
    )

    await runEs('bulk_empty', provider, 'bulkIndex', ['items', []])

    await runEs(
      'bulk_partial_fail',
      provider,
      'bulkIndex',
      [
        'items',
        [
          { id: 'd1', document: { title: 'One' } },
          { id: 'd2', document: { title: 'Two' } },
        ],
      ],
      {
        status: 200,
        body: {
          errors: true,
          items: [
            { index: { _id: 'd1', status: 201 } },
            { index: { _id: 'd2', status: 400, error: { type: 'mapper_parsing_exception' } } },
          ],
        },
      },
    )

    await runEs(
      'bulk_incomplete',
      provider,
      'bulkIndex',
      ['items', [{ id: 'd1', document: { title: 'One' } }]],
      {
        status: 200,
        body: { errors: false, items: [] },
      },
    )

    await runEs('get_doc_found', provider, 'getDocument', ['items', 'doc-1'], {
      status: 200,
      body: { _id: 'doc-1', found: true, _source: { title: 'Ruby', category: 'lang' } },
    })

    await runEs('get_doc_404', provider, 'getDocument', ['items', 'missing'], {
      status: 404,
      body: { _id: 'missing', found: false },
    })

    await runEs(
      'search_full',
      provider,
      'search',
      [
        'items',
        {
          text: 'Ruby',
          filters: { category: 'lang' },
          sort: [{ field: 'price', direction: 'asc' }],
          highlight: true,
          facets: ['category'],
          page: 2,
          perPage: 5,
        },
      ],
      {
        status: 200,
        body: {
          hits: {
            total: { value: 12, relation: 'eq' },
            hits: [
              {
                _id: 'doc-1',
                _score: 1.5,
                _source: { title: 'Ruby', category: 'lang', price: 10 },
                highlight: { title: ['<em>Ruby</em>'] },
              },
            ],
          },
          aggregations: { category: { buckets: [{ key: 'lang', doc_count: 12 }] } },
        },
      },
    )

    await runEs(
      'search_browse_mode',
      provider,
      'search',
      ['items', { text: '   ', highlight: true }],
      {
        status: 200,
        body: {
          hits: { total: 1, hits: [{ _id: 'doc-1', _score: 1, _source: { title: 'Ruby' } }] },
        },
      },
    )

    await runEs('search_bad_page', provider, 'search', ['items', { text: 'x', page: 0 }])

    await runEs(
      'suggest_prefix',
      provider,
      'suggest',
      ['items', 'Rub', { limit: 3, fields: ['title'] }],
      {
        status: 200,
        body: {
          hits: { hits: [{ _id: 'doc-1', _score: 2.0, _source: { price: 10, title: 'Ruby' } }] },
        },
      },
    )

    await runEs('suggest_fuzzy', provider, 'suggest', ['items', 'Rby', { fuzzy: true }], {
      status: 200,
      body: { hits: { hits: [{ _id: 'doc-1', _score: 1.2, _source: { title: 'Ruby' } }] } },
    })

    await runEs('delete_doc', provider, 'delete', ['items', 'doc-1'], {
      status: 200,
      body: { result: 'deleted' },
    })
    await runEs('delete_index', provider, 'deleteIndex', ['items'], {
      status: 200,
      body: { acknowledged: true },
    })

    await runEs('basic_auth_401', basicProvider, 'getDocument', ['items', 'doc-1'], {
      status: 401,
      body: { error: { type: 'security_exception', reason: 'unauthorized' } },
    })
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }

  // Closed port connectivity test
  const deadProvider = createProvider({ node: baseUrl, maxRetries: 0, requestTimeout: 1000 })
  try {
    await deadProvider.getDocument('items', 'doc-1')
  } catch (e) {
    out.elasticsearch.push({
      name: 'connectivity_error',
      op: 'getDocument',
      args: ['items', 'doc-1'],
      reply: { throwError: 'ECONNREFUSED' },
      calls: [],
      outcome: { error: e.message, errorName: e.name },
    })
  }
}

console.log(JSON.stringify(out))
