import { setClient } from '@molecule/api-http'
const repo = {
  full_name: 'group/name',
  clone_url: 'https://test.example/group/name.git',
  private: false,
  default_branch: 'dev',
  size: 20,
  pushed_at: 'pushed',
  updated_at: 'updated',
  created_at: 'created',
  last_activity_at: 'active',
  description: 'description',
  path_with_namespace: 'group/name',
  http_url_to_repo: 'https://test.example/group/project.git',
  statistics: { repository_size: 1536 },
  visibility: 'private',
  owner: { username: 'group' },
  name: 'name',
}
const hosts = [
  'test.example:4567',
  'x',
  'test.example/path',
  '-bad',
  'test.example@invalid',
  'test.example:300000',
  '',
]
const path = 'group/nested + café'
const results = {}
for (const id of ['github', 'gitlab', 'gitea', 'smolforge']) {
  const { provider: p } = await import('@molecule/api-git-provider-' + id)
  const calls = []
  const inputs = { host: hosts[0], token: 'sample' }
  let reply = [
    repo,
    {},
    { ...repo, statistics: null, private: null, visibility: null, updated_at: null },
  ]
  if (id === 'smolforge') reply = { repositories: reply }
  setClient({
    get: async (...args) => {
      calls.push(args)
      if (typeof reply === 'number')
        throw Object.assign(new Error('status'), { response: { status: reply } })
      return { data: reply }
    },
  })
  const list = await p.listRepositories({ ...inputs, page: 2, perPage: 14 })
  const single = []
  for (reply of [id === 'smolforge' ? { repository: repo } : repo, {}, null, 404, 500]) {
    try {
      single.push(await p.getRepository({ ...inputs, path }))
    } catch (e) {
      if (e.response?.status !== 500) throw e
      single.push(500)
    }
  }
  const bases = [p.defaultHost, ...hosts].map((host) => {
    try {
      return p.apiBaseForHost(host)
    } catch (e) {
      return e.message
    }
  })
  results[id] = {
    metadata: [p.id, p.label, p.defaultHost, p.auth, p.basicAuthUsername, p.apiHeaders(null)],
    bases,
    list,
    single,
    calls,
  }
}
console.log(JSON.stringify({ repo, path, hosts, results }))
