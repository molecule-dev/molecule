import { readdir } from 'node:fs/promises'
import * as bond from '@molecule/api-bond'

const contracts = {}
for (const file of await readdir(new URL('../../lib/molecule/core/', import.meta.url))) {
  const name = file.replace(/\.rb$/, '').replaceAll('_', '-')
  const core = await import('@molecule/api-' + name)
  const trace = { calls: [] }
  trace.before = core.hasProvider()
  try {
    core.getProvider()
  } catch (error) {
    trace.error = error.message
  }
  trace.required = false
  try {
    bond.validateBonds()
  } catch (error) {
    if (!error.message.includes(name)) throw error
    trace.required = true
  }
  if (core.getOptionalProvider) trace.optional = core.getOptionalProvider()
  const provider = {}
  const operations = Object.keys(core).filter(
    (key) => !['getProvider', 'hasProvider', 'setProvider', 'getOptionalProvider'].includes(key),
  )
  for (const key of operations) {
    provider[key] = (...args) => ({ operation: key, received: args })
  }
  core.setProvider(provider)
  trace.installed =
    core.hasProvider() && bond.get(name) === provider && core.getProvider() === provider
  for (const key of operations) {
    const args = Array.from({ length: core[key].length }, (_, index) => ({ index }))
    trace.calls.push({ key, args, result: await core[key](...args) })
  }
  bond.bond(name, {})
  trace.replaced = core.getProvider() !== provider
  core.setProvider(null)
  trace.reset = core.hasProvider()
  bond.unexpectBond(name)
  contracts[name] = trace
}
console.log(JSON.stringify(contracts))
