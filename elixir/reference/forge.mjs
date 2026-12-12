import { bond } from '@molecule/api-bond'
import assert from 'node:assert/strict'
const out = {}
for (const id of ['github', 'gitlab', 'gitea', 'smolforge']) {
  const { provider: p } = await import('@molecule/api-git-provider-' + id)
  const headers = [null, 'fixture'].map((token) => p.apiHeaders(token))
  const bases = [
    p.defaultHost,
    'private.example.test:8443',
    '',
    'a/b',
    'a@b',
    'bad:abc',
    'host:123456',
  ].map((host) => {
    try {
      return [host, p.apiBaseForHost(host)]
    } catch (e) {
      return [host, { error: e.message }]
    }
  })
  const input = {
    host: p.defaultHost,
    token: 'fixture',
    path: 'group/sub dir/r#1',
    perPage: 12,
    page: 3,
  }
  const row = {
    full_name: 'group/demo',
    path_with_namespace: 'group/demo',
    name: 'demo',
    owner: { username: 'group' },
    clone_url: 'https://example.test/demo.git',
    http_url_to_repo: 'https://example.test/demo.git',
    size: 9,
    statistics: { repository_size: 1536 },
    updated_at: 'update',
    pushed_at: 'push',
    last_activity_at: 'activity',
    private: false,
    visibility: 'public',
    default_branch: 'main',
    description: 'test',
  }
  const rows = [
    row,
    {},
    {
      ...row,
      visibility: 'internal',
      size: 'not available',
      private: true,
      updated_at: null,
      created_at: 'created',
      statistics: null,
    },
    {
      full_name: 'a',
      clone_url: 'b',
      path_with_namespace: 'a',
      http_url_to_repo: 'b',
      name: 'b',
      owner: { username: 'a' },
    },
  ]
  const responses = [
    id === 'smolforge' ? { repositories: rows } : rows,
    id === 'smolforge' ? { repository: row } : row,
    {},
    row,
  ]
  const calls = []
  let status = 200
  bond('http-client', {
    get: async (url, options) => {
      if (status !== 200) throw Object.assign(Error('upstream'), { response: { status } })
      calls.push({ url, ...options })
      return { data: responses[calls.length - 1] }
    },
  })
  const results = [await p.listRepositories(input)]
  for (let i = 0; i < 3; i++) results.push(await p.getRepository(input))
  status = 404
  assert.equal(await p.getRepository(input), null)
  await assert.rejects(p.listRepositories(input), /upstream/)
  status = 503
  await assert.rejects(p.getRepository(input), /upstream/)
  out[id] = { descriptor: p, headers, bases, input, responses, calls, results }
}
console.log(JSON.stringify(out))
