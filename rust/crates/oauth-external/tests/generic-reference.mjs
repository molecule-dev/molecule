import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [module, base] = process.argv.slice(2)
assert.equal(new URL(base).hostname, '127.0.0.1')
const { createProvider } = await import(pathToFileURL(module))
const config = {
  id: 'rust-example',
  clientId: 'rust-client',
  clientSecret: 'rust-secret:',
  authorizationUrl: `${base}authorize?preserve=1&preserve=2&client_id=bad`,
  tokenUrl: `${base}token`,
  revocationUrl: `${base}revoke`,
  redirectUri: 'https://rust-app.example/oauth',
  scopes: ['read', 'write'],
  scopeDelimiter: ',',
}
const outputs = []
for (const method of ['body', 'header']) {
  const client = createProvider({ clientAuthMethod: method, userAgent: 'rust-client-test' })
  const auth = new URL(
    client.getAuthorizationUrl(config, {
      state: 'rust-state',
      codeChallenge: 'rust-challenge',
      additionalParams: { prompt: 'consent' },
    }),
  )
  const { expiresAt, ...exchange } = await client.getToken(config, 'rust-code&+', {
    codeVerifier: 'rust-verifier',
    additionalParams: { audience: 'rust-audience' },
  })
  const { expiresAt: refreshedAt, ...refresh } = await client.refreshToken(
    config,
    exchange.refreshToken,
  )
  assert.ok(Number.isFinite(Date.parse(expiresAt)))
  assert.ok(Number.isFinite(Date.parse(refreshedAt)))
  const json = await client.request(refresh, `${base}json`, {
    method: 'POST',
    headers: { 'x-rust-fixture': 'present' },
    body: { hello: 'rust-resource' },
  })
  const text = await client.request(refresh, `${base}text`)
  await assert.rejects(client.getToken(config, 'rust-rejected'), /token response reported an error/)
  await assert.rejects(client.getToken(config, 'rust-missing'), /missing access_token/)
  await assert.rejects(client.getToken(config, 'rust-invalid-expiry'), /invalid expiration/)
  await assert.rejects(client.getToken(config, 'rust-redirect'), /token request failed \(307\)/)
  await client.revokeToken(config, refresh.accessToken)
  outputs.push({
    authorization: Object.fromEntries(auth.searchParams),
    preserved: auth.searchParams.getAll('preserve'),
    exchange,
    refresh,
    json,
    text,
  })
}
process.stdout.write(JSON.stringify(outputs))
