import { createReadStream } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { loadPinned, serve } from './native_node_worker.mjs'

const providerCalls = new Set([
  'find',
  'verifyEgress',
  'reconcileEgressPolicy',
  'reconcileCreateAttempts',
  'activate',
  'getTemplate',
  'commitTemplate',
  'listTemplates',
  'removeTemplate',
])
const sandboxCalls = new Set([
  'start',
  'stop',
  'sleep',
  'wake',
  'exec',
  'readFile',
  'writeFile',
  'readDir',
  'deleteFile',
  'setIdleAction',
])
const journalMethods = [
  'begin',
  'assertCreateAllowed',
  'get',
  'forApp',
  'findWorkspace',
  'recordAppProvenance',
  'recordVolume',
  'markVolumeWorkspace',
  'recordAddress',
  'markState',
  'markMachineAdopted',
  'recordMachineCreateOutcome',
  'recordMachineObservation',
  'recordMachineProvenance',
  'markMachineCreateFailed',
  'assertGeneration',
  'retire',
  'authorizeDestruction',
  'reclaimable',
  'forget',
]

await serve(async (setup, callbacks, host) => {
  for (const [name, value] of Object.entries(setup.environment ?? {})) {
    if (
      /^(FLY_|SANDBOX_EGRESS_|SANDBOX_TEMPLATE_|AWS_)/.test(name) ||
      ['NODE_ENV', 'BUCKET_NAME'].includes(name)
    )
      process.env[name] = value
  }
  const native = await loadPinned(process.argv[2], '@molecule/api-code-sandbox-flyio', '1.5.6')
  const config = { ...setup.config }
  const handles = new Map()
  const locks = new Map()

  if (callbacks.has('journal.begin')) {
    const journal = Object.fromEntries(
      journalMethods.map((name) => [name, (...args) => host(`journal.${name}`, args)]),
    )
    if (callbacks.has('journal.withLock')) {
      journal.withLock = async (attempt, body) => {
        const key = randomUUID()
        locks.set(key, body)
        try {
          return await host('journal.withLock', [attempt, key])
        } finally {
          locks.delete(key)
        }
      }
    }
    config.createAttemptJournal = journal
  }

  const provider = native.createProvider(config)
  function describe(handle) {
    if (!handle) return null
    handles.delete(handle.id)
    handles.set(handle.id, handle)
    if (handles.size > 1024) handles.delete(handles.keys().next().value)
    return { id: handle.id, status: handle.status, previewUrl: handle.previewUrl }
  }

  async function requireSandbox(id) {
    const sandbox = handles.get(id) ?? (await provider.get(id))
    if (!sandbox?.id) throw Object.assign(new Error('Sandbox unavailable'), { status: 404 })
    return sandbox
  }

  return async (operation, args, signal) => {
    signal.throwIfAborted()
    if (providerCalls.has(operation)) return provider[operation](...args)
    switch (operation) {
      case 'create':
        return describe(await provider.create(args[0], signal))
      case 'get':
        return describe(await provider.get(args[0]))
      case 'list':
        return (await provider.list(args[0])).map(describe)
      case 'destroy':
        await provider.destroy(args[0], signal)
        handles.delete(args[0])
        return
      case 'destroyApp':
        return provider.destroyApp(args[0], args[1] ?? undefined, signal)
      case 'destroyAttempt':
        return provider.destroyAttempt(args[0], signal)
      case 'journal.runLocked': {
        const body = locks.get(args[0])
        if (!body) throw new Error('Unknown Fly lifecycle lock')
        return body(signal, args[1])
      }
      case 'sandbox.operation': {
        const [id, method, inputs] = args
        if (!sandboxCalls.has(method)) throw new Error('Unsupported Fly sandbox operation')
        const sandbox = await requireSandbox(id)
        const result = await sandbox[method](...inputs)
        return { sandbox: describe(sandbox), result }
      }
      case 'sandbox.importFiles': {
        const [id, path, archive] = args
        const sandbox = await requireSandbox(id)
        return sandbox.importFiles(path, createReadStream(archive, { signal }))
      }
      case 'sandbox.importFilesFrom': {
        const [id, path, sourcePath, options, transfer] = args
        const sandbox = await requireSandbox(id)
        const source = {
          exportArchive: async (sourcePath, limits) => {
            const lease = await host('archive.open', [transfer, sourcePath, limits], signal)
            return {
              ...lease,
              dispose: () => host('archive.dispose', [transfer]),
            }
          },
        }
        return sandbox.importFilesFrom(path, source, sourcePath, { ...options, signal })
      }
      default:
        throw new Error('Unsupported Fly provider operation')
    }
  }
})
