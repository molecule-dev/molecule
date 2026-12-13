import * as p from '@molecule/api-proxy-agent'
const rows = []
for (const key of Object.keys(process.env)) if (/_proxy$/i.test(key)) delete process.env[key]
const all = 'http://proxy.test:3128'
for (const env of [
  {},
  { HTTP_PROXY: all },
  { HTTPS_PROXY: all },
  { ALL_PROXY: all },
  { http_proxy: 'localhost:8888', HTTP_PROXY: all, https_proxy: 'http://local:1234' },
  ...[
    '*',
    'example.org',
    'EXAMPLE.org,localhost',
    '*.example.org',
    '.example.org:443',
    'localhost:9000',
    '*example.org',
    '[::1]:8080',
    'example.org:80',
  ].map((no_proxy) => ({ no_proxy, ALL_PROXY: all })),
]) {
  Object.assign(process.env, env)
  for (const url of [
    'relative/path',
    'https://example.org',
    'http://example.org/hello',
    'http://localhost:9000',
    'http://localhost:9001',
    'https://app.example.org',
    'https://app.example.org:8080',
    'http://[::1]:8080',
    'https://notexample.org',
  ]) {
    const agent = p.getProxyAgent(url)
    const agents = p.getProxyAgents(url)
    rows.push({
      url,
      env,
      proxy: p.getProxyUrl(url) ?? null,
      enabled: p.shouldProxy(url),
      kind: agents ? Object.keys(agents) : [],
      keep: agent?.keepAlive ?? null,
      same: agent === p.getProxyAgent(url),
      distinct: agent !== p.getProxyAgent(url, { keepAlive: false }),
    })
  }
  for (const key of Object.keys(env)) delete process.env[key]
  p.resetProxyAgents()
}
console.log(JSON.stringify(rows))
