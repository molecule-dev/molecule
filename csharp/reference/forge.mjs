import { setClient } from '@molecule/api-http'
const result = []
const repo = {
  full_name: 'owner/name',
  clone_url: 'https://example.invalid/project.git',
  private: false,
  default_branch: 'main',
  size: 5,
  pushed_at: 'pushed',
  description: 'details',
  updated_at: 'updated',
  path_with_namespace: 'owner/name',
  http_url_to_repo: 'https://example.invalid/namespace.git',
  visibility: 'internal',
  statistics: { repository_size: 2560 },
  last_activity_at: 'last',
  owner: { username: 'owner' },
  name: 'name',
  created_at: 'created',
}
const sparse = {
  full_name: 'owner/two',
  clone_url: 'two',
  path_with_namespace: 'owner/two',
  http_url_to_repo: 'two',
  name: 'two',
  owner: { username: 'owner' },
  created_at: 'created',
}
for (const name of ['github', 'gitlab', 'gitea', 'smolforge']) {
  const { provider: p } = await import('@molecule/api-git-provider-' + name)
  const calls = [],
    bases = []
  const hosts = [
    p.defaultHost,
    'dev.invalid:9000',
    'a',
    'git.example.test',
    'bad host',
    'user@host',
    'https://host',
    'host/path',
    'host:123456',
    '-host',
    '',
  ]
  for (const host of hosts) {
    try {
      bases.push(p.apiBaseForHost(host))
    } catch (e) {
      bases.push(e.message)
    }
  }
  const input = {
    host: 'dev.invalid:9000',
    token: 'sample',
    perPage: 23,
    page: 2,
    path: "a/b c/雪%&!'+",
  }
  const list = [repo, {}, sparse]
  const responses = [
    name === 'smolforge' ? { repositories: list } : list,
    null,
    name === 'smolforge' ? { repository: repo } : repo,
    sparse,
    {},
    404,
    503,
  ]
  setClient({
    get: async (url, options) => {
      calls.push([url, options])
      const data = responses.shift()
      if (typeof data === 'number')
        throw Object.assign(new Error('unavailable'), { response: { status: data } })
      return { data }
    },
  })
  const repos = [
    await p.listRepositories(input),
    await p.listRepositories({ ...input, host: p.defaultHost, token: null }),
  ]
  for (let i = 0; i < 5; i++) {
    try {
      repos.push(await p.getRepository(input))
    } catch (e) {
      repos.push(e.response.status)
    }
  }
  const { id, label, defaultHost, auth, basicAuthUsername } = p
  result.push({
    meta: { id, label, defaultHost, auth, basicAuthUsername },
    hosts,
    bases,
    list,
    input,
    repos,
    calls,
  })
}
console.log(JSON.stringify(result))
