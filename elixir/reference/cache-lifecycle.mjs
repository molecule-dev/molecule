import { setProvider } from '@molecule/api-process-lifecycle'
import Memcached from 'memcached'
const name = process.argv[2]
const hooks = {}
setProvider({
  registerReadinessCheck(check) {
    hooks.ready = check
    return () => {}
  },
  registerShutdownHook(hook) {
    hooks.shutdown = hook
    return () => {}
  },
})
const api = await import('@molecule/api-cache-' + name)
for (let i = 0; i < 100 && !hooks.shutdown; i++)
  await new Promise((resolve) => setTimeout(resolve, 5))
const created = [api.defaultProviderCreated()]
await hooks.shutdown.run()
created.push(api.defaultProviderCreated())
await hooks.ready.check()
created.push(api.defaultProviderCreated())
await hooks.shutdown.run()
created.push(api.defaultProviderCreated())
await api.provider.ping()
created.push(api.defaultProviderCreated())
await api.closeDefaultProvider()
created.push(api.defaultProviderCreated())
const servers = ['a.test:11211', 'b.test:11212', 'c.test:11211']
const client = new Memcached(servers)
const routes = Object.fromEntries(
  Array.from({ length: 256 }, (_, i) => [
    'app:v1:user' + i,
    client.HashRing.get('app:v1:user' + i),
  ]),
)
client.end()
console.log(JSON.stringify({ hooks, created, servers, routes }))
