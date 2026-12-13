import { get, unbond, validateBonds } from '@molecule/api-bond'
import classes from '../fixtures/core.json' with { type: 'json' }

const results = {}
for (const name of Object.keys(classes)) {
  const pkg = '@molecule/api-' + name
  const service = await import(pkg)
  const missing = () => {
    try {
      service.getProvider()
    } catch (error) {
      return error.message
    }
    throw new Error('Expected missing provider for ' + name)
  }
  const state = [service.hasProvider(), missing()]
  const methods = Object.keys(service)
    .filter((key) => !['getProvider', 'setProvider', 'hasProvider'].includes(key))
    .sort()
  const calls = []
  const first = new Proxy(
    {},
    {
      get:
        (_, method) =>
        (...args) => {
          calls.push([method, args])
          return { method, args }
        },
    },
  )
  service.setProvider(first)
  state.push(service.hasProvider(), service.getProvider() === first, get(name) === first)
  const responses = []
  const samples = []
  for (const method of methods) {
    const args = Array.from({ length: service[method].length }, (_, index) => method + '-' + index)
    samples.push([method, args])
    if (method === 'getOptionalProvider') responses.push(service.getOptionalProvider() === first)
    else responses.push(await service[method](...args))
  }
  const second = new Proxy(
    {},
    {
      get: (_, key) => () => {
        throw new Error('rejected ' + key)
      },
    },
  )
  service.setProvider(second)
  state.push(service.getProvider() === second)
  for (const [method, args] of samples) {
    try {
      if (method === 'getOptionalProvider') state.push(service.getOptionalProvider() === second)
      else await service[method](...args)
    } catch (error) {
      state.push(error.message)
    }
  }
  unbond(name)
  state.push(service.hasProvider())
  let validation = null
  try {
    validateBonds()
  } catch (error) {
    validation = error.message
  }
  if (service.getOptionalProvider) state.push(service.getOptionalProvider())
  const unsupported = {}
  service.setProvider({})
  for (const [method, args] of samples) {
    if (
      !['geolocation', 'image', 'cron'].includes(name) ||
      !['rotate', 'flip', 'flop', 'autocomplete', 'getTimezone', 'close'].includes(method)
    )
      continue
    try {
      unsupported[method] = (await service[method](...args)) ?? null
    } catch (e) {
      unsupported[method] = e.message
    }
  }
  service.setProvider(first)
  results[pkg] = { samples, methods, state, calls, responses, validation, unsupported }
}
validateBonds()
process.stdout.write(JSON.stringify(results))
