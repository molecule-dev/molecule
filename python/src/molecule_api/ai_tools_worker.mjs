import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { loadPinned, serve } from './native_node_worker.mjs'

const factories = new Set([
  'buildTools',
  'createDeferredToolCatalog',
  'createLocalBackend',
  'createSandboxBackend',
  'createPlaywrightFeedback',
  'discoverSkills',
  'readFeedbackSources',
  'runPlaywrightFeedback',
])
const methods = new Set([
  'readFile',
  'writeFile',
  'readDir',
  'deleteFile',
  'run',
  'readFileForUpdate',
  'writeFileAndCheck',
  'replaceFileAndCheck',
])
const turnHooks = new Set(['outlineLargeHtml', 'excludedTestTitles', 'yieldOnFirstFailureFor'])
const observed = new Set(['onFileDiff', 'onFileChange'])

await serve(async (_setup, _callbacks, host) => {
  const native = await loadPinned(process.argv[2], '@molecule/api-ai-tools', '2.2.4')
  const sessions = new Map()
  const feedback = new Map()
  const emits = new Map()
  const turn = new AsyncLocalStorage()

  function backend(key, options, signal) {
    const operations = Object.fromEntries(
      options.methods
        .filter((name) => methods.has(name))
        .map((name) => [
          name,
          (...args) => host('backend', [key, name, args], signal ?? turn.getStore()?.signal),
        ]),
    )
    return { projectRoot: options.projectRoot, hostFs: options.hostFs, ...operations }
  }

  function toolConfig(key, settings, hooks) {
    const config = { ...settings }
    for (const kind of hooks) {
      if (kind === 'blockCommand') continue
      if (turnHooks.has(kind)) config[kind] = () => turn.getStore()?.values[kind]
      else if (observed.has(kind)) {
        config[kind] = (...args) => {
          // This notification does not block the native file operation.
          void host('hook', [key, kind, args], turn.getStore()?.signal).catch(() => {})
        }
      } else config[kind] = (...args) => host('hook', [key, kind, args], turn.getStore()?.signal)
    }
    return config
  }

  return async (operation, args, signal) => {
    signal.throwIfAborted()
    switch (operation) {
      case 'utility': {
        const [name, values] = args
        if (
          factories.has(name) ||
          !Object.hasOwn(native, name) ||
          typeof native[name] !== 'function'
        )
          throw new Error('Unknown utility')
        return native[name](...values)
      }
      case 'describe':
        return Object.keys(native)
          .filter((name) => !factories.has(name) && typeof native[name] === 'function')
          .sort()
      case 'tools.build': {
        if (sessions.size >= 128) throw new Error('Too many open tool sets')
        const [key, options, config] = args
        const list = native.buildTools(
          backend(key, options),
          toolConfig(key, config, options.hooks),
        )
        const id = randomUUID()
        sessions.set(id, new Map(list.map((tool) => [tool.name, tool])))
        return {
          id,
          tools: list.map(({ name, description, parameters }) => ({
            name,
            description,
            parameters,
          })),
        }
      }
      case 'tools.execute': {
        const tool = sessions.get(args[0])?.get(args[1])
        if (!tool) throw new Error('Unknown tool')
        return turn.run({ signal, values: args[3] }, () => tool.execute(args[2]))
      }
      case 'tools.close':
        return sessions.delete(args[0])
      case 'skills.discover':
        return native.discoverSkills(backend(args[0], args[1], signal))
      case 'feedback.readSources': {
        const [key, options, roots, suiteFiles] = args
        return native.readFeedbackSources(backend(key, options, signal), roots, suiteFiles)
      }
      case 'feedback.open': {
        const [key, observe] = args
        const id = randomUUID()
        feedback.set(
          id,
          native.createPlaywrightFeedback({
            load: () => host('feedback.load', [key]),
            run: async (spec, sources, revision, emit, checkpointSignal, lastRun) => {
              const run = randomUUID()
              emits.set(run, emit)
              try {
                return await host(
                  'feedback.run',
                  [key, run, spec, sources, revision, lastRun],
                  checkpointSignal,
                )
              } catch (error) {
                if (!checkpointSignal.aborted) throw error
                return {
                  spec: spec.path,
                  revision,
                  durationMs: 0,
                  status: 'cancelled',
                  failures: [],
                }
              } finally {
                emits.delete(run)
              }
            },
            ...(observe
              ? {
                  onResult: (result) => {
                    void host('feedback.result', [key, result]).catch(() => {})
                  },
                }
              : {}),
          }),
        )
        return id
      }
      case 'feedback.emit':
        emits.get(args[0])?.(args[1])
        return
      case 'feedback.operation': {
        const [key, method, values] = args
        const checkpoint = feedback.get(key)
        if (
          !checkpoint ||
          !['changed', 'check', 'failingSpecs', 'revision', 'record', 'close'].includes(method)
        )
          throw new Error('Unknown feedback operation')
        if (method === 'close') feedback.delete(key)
        return checkpoint[method](...values)
      }
      case 'feedback.runNative': {
        const [key, binding, spec, sourceFiles, revision, options] = args
        const { commandTemplate, ...settings } = options
        if (typeof commandTemplate !== 'string' || !commandTemplate.includes('{flags}'))
          throw new Error('A scoped Playwright command template is required')
        return native.runPlaywrightFeedback(
          backend(key, binding, signal),
          spec,
          sourceFiles,
          revision,
          {
            ...settings,
            command: (flags) =>
              commandTemplate.replace('{flags}', flags.map(native.shellQuote).join(' ')),
            signal,
          },
        )
      }
      default:
        throw new Error('Unknown AI tools operation')
    }
  }
})
