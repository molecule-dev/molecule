const definitions = {
  'external-auth': [['verifyUserToken', 'test']],
  'instance-leadership': [
    ['isLeader'],
    ['leadershipState'],
    ['acquireLeadership', { name: 'cluster' }],
    ['releaseLeadership'],
  ],
  'deploy-rollout': [
    ['runRollout', { instances: [] }],
    ['runInPlaceRollout', { instances: [] }],
  ],
  content: [
    ['parseContent', { path: 'a.md', source: 'hello' }, { strict: true }],
    ['readContentDirectory', 'docs', { recursive: true }],
  ],
  'upstream-balancer': [
    ['pickUpstream', 'host', [{ key: 'a' }]],
    ['pickRetryUpstream', 'host', { key: 'a' }, [{ key: 'b' }]],
    ['noteUpstreamFailure', { key: 'a' }],
    ['noteUpstreamSuccess', { key: 'b' }],
    ['upstreamSuspect', { key: 'a' }],
    ['markUpstreamDraining', 'a'],
    ['clearUpstreamDraining', 'a'],
    ['upstreamDraining', { key: 'a' }],
    ['resetUpstreamBalancerForTest'],
  ],
  'emails-inbound': [
    ['parseWebhookPayload', { header: 'test' }, 'body'],
    ['verifySignature', { header: 'test' }, 'body'],
    ['supportsReply'],
    ['replyTo', { id: 'sample' }, { text: 'hello' }],
  ],
  'notification-center': [
    ['send', 'u', { title: 'hi' }],
    ['sendBulk', [{ userId: 'u' }]],
    ['getAll', 'u', { limit: 5 }],
    ['getUnreadCount', 'u'],
    ['markRead', 'u', 'id'],
    ['markAllRead', 'u'],
    ['deleteNotification', 'u', 'id'],
    ['getPreferences', 'u'],
    ['setPreferences', 'u', { enabled: true }],
  ],
  pdf: [
    ['fromHTML', '<p>example</p>', { format: 'A4' }],
    ['fromTemplate', 'invoice', { name: 'sample' }, { format: 'A4' }],
    ['merge', ['one', 'two']],
    ['addWatermark', 'pdf', 'text', { size: 12 }],
    ['getPageCount', 'pdf'],
    ['getMetadata', 'pdf'],
    ['toImages', 'pdf', { page: 1 }],
  ],
  paracrine: [],
  'project-archive': [],
  'content-moderation': [],
}
const result = {}
for (const [slug, operations] of Object.entries(definitions)) {
  const api = await import('@molecule/api-' + slug)
  const cases = []
  const capture = async (method, ...args) => {
    try {
      cases.push({ method, args, value: (await api[method](...args)) ?? null })
    } catch (e) {
      cases.push({ method, args, error: e.message })
    }
  }
  await capture('hasProvider')
  await capture('getProvider')
  if (api.requireProvider) await capture('requireProvider')
  if (slug === 'instance-leadership')
    for (const method of ['isLeader', 'leadershipState', 'releaseLeadership']) await capture(method)
  if (slug === 'content')
    for (const value of [
      null,
      { code: 'CONTENT_VALIDATION', path: 'docs' },
      { code: 'CONTENT_VALIDATION', path: 1 },
    ])
      await capture('isContentValidationError', value)
  if (slug === 'paracrine')
    for (const value of ['*', 'bot.1:s@a', '/invalid', 'a'.repeat(128), 'a'.repeat(129), 1])
      await capture('isParacrineAgentId', value)
  if (slug === 'content-moderation')
    for (const fn of ['hasClassifier', 'getClassifier', 'requireClassifier']) await capture(fn)
  if (slug === 'project-archive')
    for (const fn of ['hasExternalStateProviders', 'getExternalStateProvider'])
      await capture(fn, 'sqlite')
  if (slug === 'pdf' || slug === 'emails-inbound') {
    api.setProvider({})
    if (slug === 'pdf') {
      await capture('getMetadata', 'sample')
      await capture('toImages', 'sample')
    } else {
      await capture('supportsReply')
      await capture('replyTo', {}, {})
    }
  }
  const calls = []
  const provider = new Proxy(
    {},
    {
      get: (_, key) =>
        key === 'then'
          ? undefined
          : (...args) => {
              calls.push([key, args])
              return key === 'supportsReply' ? true : 'called-' + key
            },
    },
  )
  api.setProvider(provider)
  const after = [api.hasProvider(), api.getProvider() === provider]
  if (api.requireProvider) after.push(api.requireProvider() === provider)
  if (slug === 'project-archive') {
    const ext = { kind: 'sqlite' }
    api.setExternalStateProvider(ext)
    after.push(
      api.ARCHIVE_FORMAT_VERSION,
      api.hasExternalStateProviders(),
      api.getExternalStateProvider('sqlite') === ext,
      [...api.getExternalStateProviders().keys()],
    )
  }
  if (slug === 'paracrine') after.push(api.PARACRINE_BOND_TYPE, api.PARACRINE_BROADCAST)
  if (slug === 'content-moderation') {
    api.setClassifier(provider)
    after.push(
      api.hasClassifier(),
      api.getClassifier() === provider,
      api.requireClassifier() === provider,
    )
  }
  const returns = []
  for (const [method, ...args] of operations) returns.push((await api[method](...args)) ?? null)
  result[slug] = { cases, after, operations, calls, returns }
}
console.log(JSON.stringify(result))
