import { setClient } from '@molecule/api-http'
const result = {}
for (const kind of ['github', 'gitlab', 'gitea', 'smolforge']) {
  const { provider: p } = await import('@molecule/api-git-provider-' + kind)
  const metadata = JSON.parse(JSON.stringify(p))
  const row = {
    name: 'sample',
    owner: { username: 'org' },
    full_name: 'org/sample',
    path_with_namespace: 'org/sample',
    clone_url: 'https://example.test/org/sample.git',
    http_url_to_repo: 'https://example.test/org/sample.git',
    size: 3,
    statistics: { repository_size: 1536 },
    default_branch: 'main',
    private: true,
    visibility: 'internal',
    description: 'demo',
    last_activity_at: 'gitlab',
    updated_at: 'gitea',
    pushed_at: 'github',
  }
  const rows = [row, {}, { ...row, size: null, statistics: null, private: null, visibility: null }]
  const cases = []
  for (const [method, input, data, status = 200] of [
    [
      'listRepositories',
      { host: p.defaultHost, page: 3, perPage: 20, token: 'fixture' },
      kind === 'smolforge' ? { repositories: rows } : rows,
    ],
    [
      'getRepository',
      { host: 'custom.example.test:8443', path: 'group/sub/path +', token: null },
      kind === 'smolforge' ? { repository: row } : row,
    ],
    ['getRepository', { host: p.defaultHost, path: 'a/b', token: 'fixture' }, {}],
    ['getRepository', { host: p.defaultHost, path: 'a/b', token: null }, {}, 404],
    ['getRepository', { host: p.defaultHost, path: 'a/b', token: null }, {}, 503],
    ['getRepository', { host: 'invalid/host', path: 'a/b', token: null }, {}],
  ]) {
    const c = { method, input, data, status }
    setClient({
      get: async (url, options) => {
        c.request = { url, ...options }
        if (status !== 200) throw Object.assign(Error('http'), { response: { status } })
        return { data }
      },
    })
    try {
      c.result = await p[method](input)
    } catch (e) {
      if (e.response) c.http = e.response.status
      else c.error = e.message
    }
    cases.push(c)
  }
  result[kind] = { metadata, cases }
}
console.log(JSON.stringify(result))
