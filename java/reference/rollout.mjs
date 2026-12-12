import * as api from '@molecule/api-deploy-rollout'
import * as bond from '@molecule/api-deploy-rollout-default'
const out = [api.hasProvider()]
try {
  api.getProvider()
} catch (e) {
  out.push(e.message)
}
const provider = bond.createProvider()
api.setProvider(provider)
out.push(api.hasProvider(), api.getProvider() === provider, bond.provider.name, provider.name)
const rows = []
for (const inplace of [false, true])
  for (const mode of [
    'normal',
    'resume',
    'cancel',
    'capacity',
    'soak',
    'failProbe',
    'ready',
    'create',
    'join',
    'destroy',
    'replace',
    'restore',
    'none',
    'drain',
    'leave',
    'flap',
  ]) {
    const trace = []
    let time = 0,
      probes = 0,
      cancels = 0
    const current = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
    const policy = {
      replicas: 3,
      minHealthy: mode === 'capacity' ? 3 : 1,
      soakMs: ['soak', 'failProbe', 'flap'].includes(mode) ? 4 : 0,
      soakProbeMs: 2,
      soakGraceMs: 8,
      rollback: mode === 'none' ? 'none' : 'reverse',
    }
    const op = (step, id, arg) => {
      trace.push([step, id, arg])
      if (
        (step === mode && step !== 'ready' && id !== 'a') ||
        (step === 'replace' && id === 'b' && ['restore', 'none'].includes(mode))
      )
        throw Error(step + ' failed')
    }
    const instances = {
      list: () => (mode === 'resume' ? current : []),
      create: (i) => {
        op('create', String(i))
        return { id: String(i) }
      },
      waitReady: (m, n) => {
        op('ready', m.id, n)
        return mode !== 'ready'
      },
      isServing: (m) => {
        op('probe', m.id)
        return (
          mode !== 'failProbe' &&
          !(mode === 'flap' && ++probes === 2) &&
          !(mode === 'capacity' && m.id === 'b')
        )
      },
      join: (m) => op('join', m.id),
      leave: (m) => op('leave', m.id),
      destroy: (m) => op('destroy', m.id),
      drain: (m, n) => op('drain', m.id, n),
      replace: (m) => op('replace', m.id),
      restore: (m) => op('restore', m.id),
    }
    const opts = {
      provider: instances,
      machines: current,
      current,
      policy,
      betweenMs: 3,
      now: () => time,
      sleep: (ms) => {
        time += ms
      },
      isCancelled: () => mode === 'cancel' && ++cancels === 2,
      log: (line) => trace.push(line),
    }
    let result
    try {
      result = inplace ? await api.runInPlaceRollout(opts) : await api.runRollout(opts)
      if (!inplace) result.description = bond.describeRolloutResult(result, 3)
    } catch (e) {
      result = {
        message: e.message,
        errorKey: e.errorKey,
        role: e.role,
        failed: e.failed,
        rolledBack: e.rolledBack,
        rollbackFailures: e.rollbackFailures,
        outcome: e.outcome,
      }
    }
    rows.push({
      inplace,
      mode,
      policy,
      resolved: bond.resolveRolloutPolicy(policy, 3),
      trace,
      time,
      result,
    })
  }
console.log(
  JSON.stringify({ out, rows }, (_, value) => (value instanceof Error ? value.message : value)),
)
