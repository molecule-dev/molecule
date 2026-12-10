import { pathToFileURL } from 'node:url'

const [modulePath, cases] = process.argv.slice(2)
const { getProxyUrl, shouldProxy, getProxyAgent, getProxyAgents, resetProxyAgents } = await import(
  pathToFileURL(modulePath)
)
const keys = ['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']

const results = JSON.parse(cases).map(({ env, targets }) => {
  for (const key of keys) {
    delete process.env[key]
    delete process.env[key.toUpperCase()]
  }
  Object.assign(process.env, env)
  return targets.map((target) => {
    const proxy = getProxyUrl(target)
    const agent = getProxyAgent(target)
    const options = getProxyAgents(target)
    const result = {
      proxy: proxy ? new URL(proxy).href : null,
      shouldProxy: shouldProxy(target),
      transport: Object.keys(options ?? {})[0] ?? null,
      reused: !!agent && agent === getProxyAgent(target),
      separateKeepAlive: !!agent && agent !== getProxyAgent(target, { keepAlive: false }),
      replacedAfterReset: false,
    }
    resetProxyAgents()
    result.replacedAfterReset = !!agent && agent !== getProxyAgent(target)
    resetProxyAgents()
    return result
  })
})
process.stdout.write(JSON.stringify(results))
