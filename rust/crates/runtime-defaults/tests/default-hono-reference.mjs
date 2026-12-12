import { randomBytes } from 'node:crypto'
import { pathToFileURL } from 'node:url'

const moduleUrl = pathToFileURL(process.env.MOLECULE_TEST_DEFAULT_HONO_JS_MODULE)
const { mountDefaultRoutes, setupDefaultBonds } = await import(moduleUrl)
const { get } = await import(new URL('../../api-bond/dist/index.js', moduleUrl))
const env = {
  JWT_HMAC_SECRET: randomBytes(32).toString('hex'),
  APP_ORIGIN: 'https://app.example.test',
}

function rejects(options) {
  try {
    setupDefaultBonds(options)
    return false
  } catch {
    return true
  }
}

const missingKeyRejected = rejects({ env: {} })
const unpairedDatabaseRejected = rejects({ env, pool: {} })
const email = { sendMail: async () => ({ accepted: [] }) }
const rateLimit = { check: async () => ({ allowed: true }) }
setupDefaultBonds({ env, email, rateLimit })
const overrides = {
  email: get('email') === email,
  limiter: get('rate-limit') === rateLimit,
}
setupDefaultBonds({ env })
const categories = [
  'config',
  'device',
  'email',
  'jwt',
  'middleware:body-parser',
  'middleware:body-parser:json-factory',
  'middleware:cookie-parser',
  'middleware:cookie-parser:factory',
  'middleware:cors',
  'middleware:cors:factory',
  'password',
  'rate-limit',
]
const routes = []
let globalMiddleware = 0
const router = Object.fromEntries(
  ['get', 'post', 'patch', 'delete'].map((method) => [
    method,
    (path) => routes.push([method.toUpperCase(), path]),
  ]),
)
router.use = () => globalMiddleware++
mountDefaultRoutes(router)
process.stdout.write(
  JSON.stringify({
    missingKeyRejected,
    unpairedDatabaseRejected,
    globalMiddleware,
    overrides,
    bonds: Object.fromEntries(categories.map((category) => [category, Boolean(get(category))])),
    routes,
  }),
)
