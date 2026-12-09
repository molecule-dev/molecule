import { Console } from 'node:console'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const maxFrame = 24 * 1024 * 1024
const output = process.stdout
globalThis.console = new Console({ stdout: process.stderr, stderr: process.stderr })

/** Load a pinned ESM entry from a runtime installed for this project. */
export async function loadPinned(packages, name, version) {
  const directory = join(packages, 'node_modules', name)
  const manifest = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  if (manifest.name !== name || manifest.version !== version) {
    throw new Error('Native package pin did not match')
  }
  return import(pathToFileURL(join(directory, 'dist', 'index.js')).href)
}

async function send(message) {
  const encoded = JSON.stringify(message) + '\n'
  if (Buffer.byteLength(encoded) > maxFrame)
    throw new Error('Native response exceeds the frame limit')
  if (!output.write(encoded)) await once(output, 'drain')
}

/** Serve a closed operation table over standard I/O. */
export async function serve(setup) {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const operations = new Map()
  const callbacks = new Map()
  let callbackId = 0
  let handler

  async function host(name, args, signal) {
    signal?.throwIfAborted()
    if (callbacks.size >= 64) throw new Error('Native callback limit exceeded')
    const id = ++callbackId
    let stop
    try {
      const response = new Promise((resolve, reject) => {
        callbacks.set(id, { resolve, reject })
        stop = () => {
          void send({ type: 'callback-cancel', id }).catch(() => {})
          reject(signal.reason)
        }
        signal?.addEventListener('abort', stop, { once: true })
      })
      // The pipe can close between checking the signal and writing the message.
      void response.catch(() => {})
      await send({ type: 'callback', id, name, args })
      return await response
    } finally {
      signal?.removeEventListener('abort', stop)
      callbacks.delete(id)
    }
  }

  async function run(message, signal) {
    try {
      if (!handler) throw new Error('Native package is unconfigured')
      const result = await handler(message.name, message.args, signal)
      await send({ id: message.id, ok: true, result })
    } catch (error) {
      // Error messages from provider SDKs can include credentials or signed requests.
      const code = signal.aborted ? 'Cancelled' : error?.status === 404 ? 'NotFound' : 'Operation'
      await send({ id: message.id, ok: false, code })
    }
  }

  try {
    for await (const line of lines) {
      if (Buffer.byteLength(line) > maxFrame)
        throw new Error('Native request exceeds the frame limit')
      const message = JSON.parse(line)
      if (message.type === 'setup') {
        if (handler) throw new Error('Native package is already configured')
        handler = await setup(message.config, new Set(message.callbacks), host)
      } else if (message.type === 'callback-result') {
        const callback = callbacks.get(message.id)
        if (message.ok) callback?.resolve(message.result)
        else callback?.reject(new Error('Host callback failed'))
      } else if (message.type === 'cancel') {
        operations.get(message.id)?.controller.abort()
      } else if (message.type === 'request') {
        if (operations.size >= 64 || operations.has(message.id)) {
          await send({ id: message.id, ok: false, code: 'Busy' })
          continue
        }
        const controller = new AbortController()
        const task = run(message, controller.signal).finally(() => operations.delete(message.id))
        operations.set(message.id, { controller, task })
        // Pending tasks are drained below. A closed output stream has no receiver.
        void task.catch(() => {})
      }
    }
  } finally {
    for (const { controller } of operations.values()) controller.abort()
    for (const callback of callbacks.values())
      callback.reject(new Error('The Python worker closed'))
    await Promise.allSettled(Array.from(operations.values(), ({ task }) => task))
  }
}
