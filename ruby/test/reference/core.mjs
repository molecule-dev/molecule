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
  if (name === 'instance-leadership') {
    trace.idle = [core.isLeader(), core.leadershipState(), await core.releaseLeadership()]
  }
  trace.required = false
  try {
    bond.validateBonds()
  } catch (error) {
    if (!error.message.includes(name)) throw error
    trace.required = true
  }
  if (core.getOptionalProvider) trace.optional = core.getOptionalProvider()
  let received
  const provider = new Proxy(
    {},
    {
      get:
        (_, key) =>
        (...args) => {
          received = { operation: key, received: args }
          return received
        },
    },
  )
  const operations = Object.keys(core).filter(
    (key) => !['getProvider', 'hasProvider', 'setProvider', 'getOptionalProvider'].includes(key),
  )
  core.setProvider(provider)
  trace.installed =
    core.hasProvider() && bond.get(name) === provider && core.getProvider() === provider
  for (const key of operations) {
    if (key === 'isContentValidationError') {
      trace.validation = [
        null,
        {},
        { code: 'CONTENT_VALIDATION' },
        { code: 'CONTENT_VALIDATION', path: 1 },
        { code: 'wrong', path: 'x' },
        { code: 'CONTENT_VALIDATION', path: 'article' },
      ].map((error) => [error, core[key](error)])
      continue
    }
    const args = Array.from({ length: core[key].length }, (_, index) => ({ index }))
    received = undefined
    const result = await core[key](...args)
    if (!received) throw new Error('No provider call for ' + name + '.' + key)
    trace.calls.push({ key, args, received, result: result ?? null })
  }
  bond.bond(name, {})
  trace.replaced = core.getProvider() !== provider
  trace.unsupported = []
  const optional = {
    'emails-inbound': ['replyTo'],
    pdf: ['getMetadata', 'toImages'],
    image: ['rotate', 'flip', 'flop'],
    geolocation: ['autocomplete', 'getTimezone'],
  }
  for (const key of optional[name] ?? []) {
    const args = Array(core[key].length).fill(null)
    let error
    try {
      await core[key](...args)
    } catch (reason) {
      error = reason.message
    }
    if (!error) throw new Error('Expected optional capability rejection for ' + key)
    trace.unsupported.push({ key, args, error })
  }
  core.setProvider(null)
  trace.reset = core.hasProvider()
  bond.unexpectBond(name)
  contracts[name] = trace
}
console.log(JSON.stringify(contracts))
