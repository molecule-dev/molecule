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
for (const { type, body, rawChunks, declaredLength, route, options } of cases) {
  const headers = { 'content-type': type }
  if (declaredLength !== undefined) headers['content-length'] = String(declaredLength)
  const stream = rawChunks
    ? new ReadableStream({
        start(controller) {
          for (const bytes of rawChunks) controller.enqueue(new Uint8Array(bytes))
          controller.close()
        },
      })
    : body
  const request = {
    fetchRequest: new Request('http://127.0.0.1/rust-body-contract', {
      method: 'POST',
      headers,
      body: stream,
      duplex: 'half',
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
  observations.push({ status, data, rawBody: status === 200 ? (request.rawBody ?? null) : null })
}
process.stdout.write(JSON.stringify(observations))
