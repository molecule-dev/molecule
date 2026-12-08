import { registerHooks } from 'node:module'
import { cookieParserFactory } from '../../../../packages/api/bonds/middleware/cookie-parser-express/src/provider.ts'

const unusedSerializer =
  'data:text/javascript,export function stringifySetCookie() {throw new Error("The fixture only exercises the signing contract")}'
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === 'cookie') return { url: unusedSerializer, shortCircuit: true }
    return next(specifier, context)
  },
})
const { importCookieKey, verifyCookie } =
  await import('../../../../packages/api/bonds/middleware/cookie-parser-hono/src/serialize.ts')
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
const header = `current=${encodeURIComponent(rust)}; old=${wire}; invalid=${wire}x; first="rust%20cookie"; first=ignored; data=j:%7B%22number%22%3A42%7D; falsy=j:false`
const express = { headers: { cookie: header } }
let called = false
cookieParserFactory([current, previous])(express, {}, () => {
  called = true
})
if (!called) throw new Error('Express cookie middleware did not continue')
process.stdout.write(
  JSON.stringify({
    accepted,
    acceptedByPrevious,
    header,
    plain: express.cookies,
    signed: express.signedCookies,
  }),
)
