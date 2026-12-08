import { registerHooks } from 'node:module'

const localTranslations =
  'data:text/javascript,export const t = (_key, _args, options) => options.defaultValue'
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@molecule/api-i18n') return { url: localTranslations, shortCircuit: true }
    return next(specifier, context)
  },
})
const { provider, jsonParserFactory } =
  await import('../../../../packages/api/bonds/middleware/body-parser-hono/src/provider.ts')
hooks.deregister()

const cases = JSON.parse((await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''))
const observations = []
for (const { type, body, declaredLength, route, options } of cases) {
  const headers = { 'content-type': type }
  if (declaredLength !== undefined) headers['content-length'] = String(declaredLength)
  const request = {
    fetchRequest: new Request('http://127.0.0.1/rust-body-contract', {
      method: 'POST',
      headers,
      body,
    }),
  }
  let status = 200
  let data
  const response = {
    status(code) {
      status = code
      return this
    },
    send(body) {
      data = body
    },
  }
  const next = (error) => {
    if (error) {
      status = 500
      data = { error: 'Internal Server Error' }
    } else {
      data = request.body
    }
  }
  await (route ? jsonParserFactory(options) : provider)(request, response, next)
  observations.push({ status, data })
}
process.stdout.write(JSON.stringify(observations))
