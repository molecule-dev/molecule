import { registerHooks } from 'node:module'

const unusedSerializer = 'data:text/javascript,export function stringifySetCookie() {throw new Error("The fixture only exercises the signing contract")}'
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cookie') return { url: unusedSerializer, shortCircuit: true }
    return next(specifier, context)
  },
})
const { importCookieKey, verifyCookie } = await import(
  '../../../../packages/api/bonds/middleware/cookie-parser-hono/src/serialize.ts'
)
hooks.deregister()

const { value, rust, current, previous } = JSON.parse(
  (await Array.fromAsync(process.stdin.setEncoding('utf8'))).join(''),
)
const currentKey = await importCookieKey(current)
const previousKey = await importCookieKey(previous)
const mac = rust.slice(rust.lastIndexOf('.') + 1)
const accepted = await verifyCookie(value, mac, currentKey)
const acceptedByPrevious = await verifyCookie(value, mac, previousKey)
const bytes = new TextEncoder().encode(value)
const signature = Buffer.from(await crypto.subtle.sign('HMAC', previousKey, bytes))
const wire = encodeURIComponent(`s:${value}.${signature.toString('base64').slice(0, -1)}`)
process.stdout.write(JSON.stringify({ accepted, acceptedByPrevious, wire }))
