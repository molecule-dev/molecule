const cases = {}
const subscription = {
  endpoint: 'https://push.invalid/send',
  keys: { auth: 'example', p256dh: 'example' },
}
const payload = { title: 'Hello' }
const result = { statusCode: 201, headers: { 'retry-after': '2' }, body: 'accepted' }
const params = {
  text: ['🌱', 'hello'],
  targetLang: 'fr',
  protect: ['🌱'],
  context: 'garden',
  sourceLang: 'en',
  ignored: 1,
}
function errorInfo(e) {
  return {
    message: e.message,
    status: e.status,
    errorKey: e.errorKey,
    statusCode: e.statusCode,
    headers: e.headers,
    body: e.body,
  }
}
for (const kind of ['push-notifications', 'ai-translation']) {
  const { createProvider } = await import('@molecule/api-' + kind + '-molecule')
  const rows = (cases[kind] = [])
  const push = kind === 'push-notifications'
  const op = push ? 'send' : 'translate'
  const base = push ? [subscription, payload, { ttl: 2 }] : [params]
  const success = push ? result : { translations: [{ text: 'bonjour' }] }
  async function check(steps, status = 200, body = success, apiKey = 'sample') {
    const settings = { apiKey, servicesUrl: 'https://broker.invalid/api///' }
    const provider = createProvider(settings)
    const calls = [],
      outcomes = []
    const text = typeof body === 'string' ? body : JSON.stringify(body)
    globalThis.fetch = async (url, options) => {
      calls.push([
        url,
        options.method,
        Object.fromEntries(new Headers(options.headers)),
        JSON.parse(options.body),
      ])
      return new Response(text, { status })
    }
    for (const [operation, ...args] of steps) {
      try {
        const value = await provider[operation](...args)
        if (operation === 'sendMany')
          for (const entry of value) if (entry.error) entry.error = errorInfo(entry.error)
        if (operation === 'getUsage') value.characterLimit = String(value.characterLimit)
        outcomes.push({ result: value ?? null })
      } catch (e) {
        outcomes.push(errorInfo(e))
      }
    }
    rows.push({ steps, settings, status, text, calls, outcomes })
  }
  await check([[op, ...base]])
  await check([[op, ...base]], 200, success, '')
  for (const code of [401, 402, 413, 429, 503])
    await check([[op, ...base]], code, { error: 'fixture', errorKey: 'test.key' })
  await check([[op, ...base]], 502, 'gateway')
  if (push) {
    await check(
      [
        ['configure'],
        ['getPublicKey'],
        ['fetchPublicKey'],
        ['fetchPublicKey'],
        ['getPublicKey'],
        ['generateVapidKeys'],
      ],
      200,
      { publicKey: 'key' },
    )
    for (const sub of [
      null,
      {},
      { endpoint: 'x' },
      { ...subscription, endpoint: 'x'.repeat(2049) },
      { ...subscription, keys: { auth: 'x', p256dh: 'x'.repeat(513) } },
    ])
      await check([['send', sub, payload]])
    for (const msg of [null, {}, { title: '🌱'.repeat(1600) }])
      await check([['send', subscription, msg]])
    for (const statusCode of [404, 410, 429])
      await check([['send', subscription, payload]], 200, { ...result, statusCode })
    await check([['sendMany', [subscription, {}], payload]])
  } else {
    await check([
      ['getSupportedLanguages'],
      ['getUsage'],
      ['translate', params],
      ['translate', { text: 'text', targetLang: 'es', protect: [], sourceLang: '', context: '' }],
      ['getUsage'],
    ])
    await check([['translate', params], ['getUsage']], 400, '')
  }
}
console.log(JSON.stringify(cases))
