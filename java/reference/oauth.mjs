import { readFile } from 'node:fs/promises'
import ts from 'typescript'
import { deepStrictEqual } from 'node:assert'
const source = ts.createSourceFile(
  'types.d.ts',
  await readFile(
    new URL('./node_modules/@molecule/api-oauth/dist/types.d.ts', import.meta.url),
    'utf8',
  ),
  ts.ScriptTarget.Latest,
  true,
)
const shapes = {}
for (const node of source.statements) {
  if (ts.isInterfaceDeclaration(node))
    shapes[node.name.text] = node.members.map((field) => [
      field.name.text,
      field.type.getText(source),
      !!field.questionToken,
    ])
  if (ts.isTypeAliasDeclaration(node) && ts.isFunctionTypeNode(node.type))
    shapes[node.name.text] = [
      node.type.parameters.map((field) => [
        field.name.text,
        field.type.getText(source),
        !!field.questionToken,
      ]),
      node.type.type.getText(source),
    ]
}
const rows = []
for (const key of Object.keys(process.env))
  if (key.startsWith('OAUTH_') || key === 'APP_ORIGIN') delete process.env[key]
for (const name of [
  'apple',
  'discord',
  'facebook',
  'github',
  'gitlab',
  'google',
  'linkedin',
  'microsoft',
  'slack',
  'twitter',
]) {
  const prefix = 'OAUTH_' + name.toUpperCase() + '_'
  const provider = await import('@molecule/api-oauth-' + name)
  const input = {
    state: 'state +#&/☃',
    redirectUri: 'https://demo.test/return?x=1&y=two',
    codeChallenge: 'a=b~+',
  }
  function test(params) {
    const config = Object.fromEntries(
      Object.entries(process.env).filter(([k]) => k.startsWith(prefix) || k === 'APP_ORIGIN'),
    )
    let url = null,
      error = null
    try {
      url = provider.getAuthorizeUrl(params)
    } catch (e) {
      error = e.message
    }
    rows.push({ name, config, params, url, error })
  }
  test(input)
  process.env[prefix + 'CLIENT_ID'] = 'fixture id ~*'
  test({ state: '' })
  test({ state: '  ' })
  test({ state: 'login' })
  test(input)
  test({ ...input, codeChallengeMethod: 'plain' })
  process.env.APP_ORIGIN = 'https://demo.test'
  test({ state: 'login' })
  for (const value of [
    'https://proxy.test/authorize?keep=1&scope=discard',
    'file:///invalid',
    'https://fixture@fixture.test/path',
    'http://127.0.0.1:4567/auth',
  ]) {
    process.env[prefix + 'AUTHORIZE_URL'] = value
    test(input)
  }
  delete process.env.APP_ORIGIN
}
deepStrictEqual(Object.keys(await import('@molecule/api-oauth')), [])
console.log(JSON.stringify({ shapes, rows }))
