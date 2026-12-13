import * as p from '@molecule/api-external-auth-supabase'
for (const k of Object.keys(process.env)) if (/^(VITE_)?SUPABASE_/.test(k)) delete process.env[k]
const states = []
const url = 'https://fixture.invalid/'
for (const settings of [
  {},
  { url },
  { anonKey: 'example' },
  { serviceRoleKey: 'service' },
  { url, anonKey: 'example', serviceRoleKey: 'service' },
]) {
  p.resetSupabase()
  p.configureSupabase(settings)
  const row = { settings, has: p.hasServiceRole() }
  for (const k of ['getAnonClient', 'getServiceClient']) {
    try {
      row[k] = p[k]() === p[k]()
    } catch (e) {
      row[k] = e.message
    }
  }
  states.push(row)
}
const rows = []
for (const [token, status, body] of [
  ['', 200, {}],
  ['valid', 200, { id: 'user', email: 'a@example.test' }],
  ['valid', 200, { id: 'user' }],
  ['valid', 200, { id: 'user', email: 3 }],
  ['unknown', 200, { id: '' }],
  ['invalid', 200, { id: 5 }],
  ['old', 401, { message: 'Invalid' }],
  ['denied', 403, {}],
  ['bad', 400, {}],
]) {
  const row = { token, status, body }
  p.configureSupabase({ url, anonKey: 'anon' })
  const prev = globalThis.fetch
  globalThis.fetch = async (url, options) => {
    const headers = new Headers(options.headers)
    row.request = [
      url.toString(),
      options.method,
      headers.get('authorization'),
      headers.get('apikey'),
    ]
    return Response.json(body, { status })
  }
  try {
    row.value = await p.provider.verifyUserToken(token)
  } finally {
    globalThis.fetch = prev
  }
  rows.push(row)
}
p.resetSupabase()
console.log(JSON.stringify({ states, rows }))
