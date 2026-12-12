import { readdir } from 'node:fs/promises'
import * as bond from '@molecule/api-bond'

const contracts = {}
function capture(core) {
  let required
  try {
    required = core.requireProvider().id
  } catch (error) {
    required = error.message
  }
  const current = core.getProvider()?.id ?? null
  const state = { required, current, has: core.hasProvider() }
  if (core.getClassifier) {
    let value
    try {
      value = core.requireClassifier().id
    } catch (e) {
      value = e.message
    }
    state.classifier = [core.getClassifier()?.id ?? null, core.hasClassifier(), value]
  }
  if (core.getAllProviders) {
    state.names = Array.from(core.getAllProviders().keys())
    state.first = core.getProviderByName('first')?.id ?? null
    state.hasSecond = core.hasProvider('second')
  }
  if (core.requireProviderByName)
    state.channels = ['first', 'missing'].map((id) => {
      try {
        return core.requireProviderByName(id).id
      } catch (error) {
        return error.message
      }
    })
  return state
}
for (const file of await readdir(new URL('../../lib/molecule/interfaces/', import.meta.url))) {
  const name = file.replace(/\.rb$/, '').replaceAll('_', '-')
  const type = name === 'agent-run' ? 'agent-runtime' : name
  const core = await import('@molecule/api-' + name)
  const trace = [capture(core)]
  try {
    bond.validateBonds()
    throw new Error('Expected missing bond')
  } catch (error) {
    if (!error.message.includes(type)) throw error
  }
  if (core.getAllProviders) {
    for (const id of ['first', 'second']) {
      core.setProvider(id, { id })
      trace.push(capture(core))
    }
  }
  core.setProvider({ id: 'explicit' })
  trace.push(capture(core))
  bond.bond(type, { id: 'external' })
  trace.push(capture(core))
  core.setProvider(null)
  trace.push(capture(core))
  if (core.setClassifier) {
    core.setClassifier({ id: 'first' })
    trace.push(capture(core))
    core.setClassifier(null)
    trace.push(capture(core))
  }
  contracts[name] = trace
  bond.reset()
  bond.unexpectBond(type)
}
console.log(JSON.stringify(contracts))
