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
  const first = Object.fromEntries(
    methods.map((method) => [
      method,
      (...args) => {
        calls.push([method, args])
        return { method, args }
      },
    ]),
  )
  service.setProvider(first)
  state.push(service.hasProvider(), service.getProvider() === first, get(name) === first)
  const responses = []
  const samples = []
  for (const method of methods) {
    const args = Array.from({ length: service[method].length }, (_, index) => method + '-' + index)
    samples.push([method, args])
    responses.push(await service[method](...args))
  }
  const second = Object.fromEntries(
    methods.map((key) => [
      key,
      () => {
        throw new Error('rejected ' + key)
      },
    ]),
  )
  service.setProvider(second)
  state.push(service.getProvider() === second)
  for (const [method, args] of samples) {
    try {
      await service[method](...args)
    } catch (error) {
      state.push(error.message)
    }
  }
  unbond(name)
  state.push(service.hasProvider())
  service.setProvider(first)
  results[pkg] = { samples, methods, state, calls, responses }
}
validateBonds()
process.stdout.write(JSON.stringify(results))
