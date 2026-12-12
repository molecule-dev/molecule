import {
  createProcessLifecycleProvider,
  createLifecycleMiddleware,
  mountLifecycleRoutes,
} from '@molecule/api-process-lifecycle-express'
const provider = createProcessLifecycleProvider({ now: () => 1 })
const routes = new Map()
mountLifecycleRoutes({ get: (url, fn) => routes.set(url, fn) }, provider, {
  drainingResponseHeaders: () => ({ 'Retry-After': '5' }),
})
const middleware = createLifecycleMiddleware(provider)
const result = []
async function request(path) {
  const headers = {}
  let code
  const res = {
    setHeader: (name, value) => (headers[name.toLowerCase()] = value),
    status(value) {
      code = value
      return this
    },
    json(body) {
      result.push({ path, code, headers, body })
    },
  }
  middleware({ path }, res, () => {})
  await routes.get(path)({ path }, res)
}
await request('/health/live')
await request('/health/ready')
provider.markReady()
await provider.runWarmup()
await request('/health/ready')
await request('/health/ready')
provider.startDraining('stop')
await request('/health/ready')
await request('/health/live')
await provider.runShutdownHooks()
await request('/health/live')
console.log(JSON.stringify(result))
