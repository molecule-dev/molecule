import {
  configureSupabase,
  resetSupabase,
  getAnonClient,
  getServiceClient,
  hasServiceRole,
  provider,
} from '@molecule/api-external-auth-supabase'
for (const name of [
  'SUPABASE_URL',
  'SUPABASE_ANON_KEY',
  'SUPABASE_SERVICE_ROLE_KEY',
  'VITE_SUPABASE_URL',
  'VITE_SUPABASE_ANON_KEY',
  'VITE_SUPABASE_PUBLISHABLE_KEY',
])
  delete process.env[name]
const errors = []
for (const [config, fn] of [
  [{}, getAnonClient],
  [{}, getServiceClient],
  [{ url: 'https://example.test' }, getAnonClient],
  [{ anonKey: 'test' }, getAnonClient],
  [{ serviceRoleKey: 'test' }, getServiceClient],
]) {
  resetSupabase()
  configureSupabase(config)
  try {
    fn()
  } catch (e) {
    errors.push(e.message)
  }
}
resetSupabase()
const roles = [hasServiceRole()]
const rows = []
let row
globalThis.fetch = async (url, options) => {
  const headers = new Headers(options.headers)
  row.request = {
    url: String(url),
    method: options.method,
    key: headers.get('apikey'),
    authorization: headers.get('authorization'),
  }
  return new Response(JSON.stringify(row.profile), {
    status: row.status,
    headers: { 'content-type': 'application/json' },
  })
}
configureSupabase({ url: 'https://example.test/', anonKey: 'public-fixture' })
const initial = getAnonClient()
roles.push(initial === getAnonClient())
configureSupabase({ serviceRoleKey: 'server-fixture' })
roles.push(initial === getAnonClient(), hasServiceRole(), getServiceClient() === getServiceClient())
for (const [profile, token = 'session', status = 200] of [
  [{ id: 'x' }, ''],
  [{ id: 'user', email: 'test@example.test' }],
  [{ id: 'user', email: 13 }],
  [{ id: 1 }],
  [{ id: '' }],
  [{ id: 'user' }, 'invalid', 401],
]) {
  row = { profile, token, status }
  row.result = await provider.verifyUserToken(token)
  rows.push(row)
}
resetSupabase()
roles.push(hasServiceRole())
process.stdout.write(JSON.stringify({ rows, roles, errors }))
