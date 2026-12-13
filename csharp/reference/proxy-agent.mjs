import {
  getProxyAgent,
  getProxyAgents,
  getProxyUrl,
  resetProxyAgents,
  shouldProxy,
} from '@molecule/api-proxy-agent'

const keys = [
  'http_proxy',
  'HTTP_PROXY',
  'https_proxy',
  'HTTPS_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'no_proxy',
  'NO_PROXY',
]
function withEnv(env, fn) {
  const saved = {}
  for (const k of keys) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
  for (const [k, v] of Object.entries(env)) process.env[k] = v
  resetProxyAgents()
  try {
    return fn()
  } finally {
    resetProxyAgents()
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  }
}

const scenarios = [
  { env: {}, url: 'https://api.stripe.com/v1' },
  { env: { HTTPS_PROXY: 'http://proxy.internal:8080' }, url: 'https://api.stripe.com/v1' },
  { env: { HTTP_PROXY: 'http://proxy.internal:8080' }, url: 'http://example.com/a' },
  { env: { HTTPS_PROXY: 'http://proxy.internal:8080' }, url: 'http://example.com/a' },
  { env: { ALL_PROXY: 'http://all.internal:3128' }, url: 'https://api.openai.com/v1' },
  {
    env: {
      HTTPS_PROXY: 'http://proxy.internal:8080',
      NO_PROXY: 'localhost,.internal.local,example.com:8443',
    },
    url: 'https://sub.internal.local/x',
  },
  {
    env: {
      HTTPS_PROXY: 'http://proxy.internal:8080',
      NO_PROXY: 'localhost,.internal.local,example.com:8443',
    },
    url: 'https://example.com:8443/x',
  },
  {
    env: {
      HTTPS_PROXY: 'http://proxy.internal:8080',
      NO_PROXY: 'localhost,.internal.local,example.com:8443',
    },
    url: 'https://example.com:443/x',
  },
  {
    env: { HTTPS_PROXY: 'http://proxy.internal:8080', NO_PROXY: '*' },
    url: 'https://api.stripe.com/v1',
  },
]

const rows = scenarios.map(({ env, url }) =>
  withEnv(env, () => {
    const proxyUrl = getProxyUrl(url) ?? null
    const flag = shouldProxy(url)
    const a1 = getProxyAgent(url)
    const a2 = getProxyAgent(url)
    const aNoKa = getProxyAgent(url, { keepAlive: false })
    const pair = getProxyAgents(url)
    return {
      env,
      url,
      proxyUrl,
      shouldProxy: flag,
      hasAgent: Boolean(a1),
      memoized: Boolean(a1) ? a1 === a2 : true,
      distinctKeepAlive: Boolean(a1) ? a1 !== aNoKa : true,
      agentKey: pair ? (pair.httpsAgent ? 'httpsAgent' : 'httpAgent') : null,
    }
  }),
)

console.log(JSON.stringify(rows))
