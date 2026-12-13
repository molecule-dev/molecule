import {
  getProxyAgent,
  getProxyAgents,
  getProxyUrl,
  resetProxyAgents,
  shouldProxy,
} from '@molecule/api-proxy-agent'

const envKeys = [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'npm_config_http_proxy',
  'npm_config_https_proxy',
  'npm_config_no_proxy',
]

const scenarios = [
  { name: 'none', env: {}, urls: ['https://api.stripe.com/v1', 'http://example.test/x'] },
  {
    name: 'https-and-http',
    env: {
      HTTPS_PROXY: 'http://proxy.internal:8080',
      HTTP_PROXY: 'http://http-proxy.internal:3128',
    },
    urls: ['https://api.stripe.com/v1', 'http://example.test/x'],
  },
  {
    name: 'all-proxy-fallback',
    env: { ALL_PROXY: 'http://all.internal:9000' },
    urls: ['https://api.example.test', 'http://api.example.test'],
  },
  {
    name: 'no-proxy-rules',
    env: {
      HTTPS_PROXY: 'http://proxy.internal:8080',
      HTTP_PROXY: 'http://proxy.internal:8080',
      NO_PROXY: 'localhost, .internal.local, exact.test:8443, [::1]',
    },
    urls: [
      'https://localhost/api',
      'https://sub.internal.local/v1',
      'https://internal.local/v1',
      'https://notinternal.local/v1',
      'https://exact.test:8443/v1',
      'https://exact.test:9000/v1',
      'http://[::1]:8080/health',
      'https://public.example.test/v1',
    ],
  },
  {
    name: 'no-proxy-wildcard',
    env: { HTTPS_PROXY: 'http://proxy.internal:8080', NO_PROXY: '*' },
    urls: ['https://api.stripe.com/v1'],
  },
]

const results = []
for (const scenario of scenarios) {
  for (const key of envKeys) delete process.env[key]
  Object.assign(process.env, scenario.env)
  resetProxyAgents()
  const rows = scenario.urls.map((url) => {
    const proxyUrl = getProxyUrl(url) ?? null
    const proxied = shouldProxy(url)
    const a1 = getProxyAgent(url)
    const a2 = getProxyAgent(url)
    const aNoKa = getProxyAgent(url, { keepAlive: false })
    const agents = getProxyAgents(url)
    return {
      url,
      proxyUrl,
      proxied,
      sameInstance: Boolean(a1) && a1 === a2,
      diffKeepAlive: Boolean(a1) && a1 !== aNoKa,
      agentKey: agents ? Object.keys(agents)[0] : null,
    }
  })
  resetProxyAgents()
  results.push({ name: scenario.name, env: scenario.env, rows })
}
console.log(JSON.stringify(results))
