import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { buffer, text as readStdin } from 'node:stream/consumers'
import {
  setProvider as setAnalytics,
  resetBondFailureThrottleForTests,
} from '@molecule/api-analytics'
import { createProvider as aes } from '@molecule/api-encryption-aes'
import { setProvider as setEncryption } from '@molecule/api-encryption'
import {
  createProvider as mirror,
  encodeMirrorId,
  decodeMirrorId,
} from '@molecule/api-uploads-mirror'
import {
  createProvider as encrypt,
  encodeEncryptedId,
  parseEncryptedId,
} from '@molecule/api-uploads-encrypted'

const { directory, key, input, context, csharpId, ids } = JSON.parse(await readStdin(process.stdin))
process.env.FILE_UPLOAD_PATH = directory
const { provider } = await import('@molecule/api-uploads-filesystem')

const bondFailures = []
setAnalytics({
  identify: async () => {},
  track: async (event) => {
    if (event.name === 'bond.failure') {
      bondFailures.push({
        bond: event.properties?.bond,
        operation: event.properties?.operation,
        errorName: event.properties?.errorName,
      })
    }
  },
  page: async () => {},
})

const targets = ['local', 'backup'].map((name) => ({ name, provider }))
const replicas = mirror({ targets })
const storage = encrypt({ inner: replicas, encryption: aes({ key }), chunkBytes: 4096 })
const plain = (await buffer(await storage.getFile(csharpId, { expectContext: context }))).toString(
  'base64',
)
const locations = await replicas.locate(parseEncryptedId(csharpId).innerId)
let mismatch
try {
  await storage.getFile(csharpId, { expectContext: 'wrong' })
} catch (e) {
  mismatch = [e.name, e.message]
}
await storage.deleteFile(csharpId)

const file = storage.upload(
  context,
  Readable.from([Buffer.from(input, 'base64')]),
  { filename: 'data', encoding: '7bit', mimeType: 'application/octet-stream' },
  (e) => {
    throw e
  },
)
await file.uploadPromise

const samples = [
  ...ids,
  encodeEncryptedId(context, 'file.more'),
  encodeMirrorId([
    { target: 'a', id: 'file.more' },
    { target: 'b', id: 'æ' },
  ]),
  encodeMirrorId([
    { target: 'a', id: '1' },
    { target: 'a', id: '2' },
  ]),
  encodeMirrorId([{ target: 'bad.', id: 'ok' }]),
  encodeMirrorId([]),
]
const errors = []
for (const list of [[], [targets[0], targets[0]], [{ name: 'bad.', provider }]]) {
  try {
    mirror({ targets: list })
  } catch (e) {
    errors.push(e.message)
  }
}

// Verify encrypted telemetry: missing bond -> lazy bond -> empty context -> tampered decrypt -> abort
resetBondFailureThrottleForTests()
bondFailures.length = 0

const lazyEncrypted = encrypt({ inner: provider })
let unbondedErr
const fUnbonded = lazyEncrypted.upload(
  'ctx',
  Readable.from([Buffer.from('hello')]),
  { filename: 'a.txt', encoding: '7bit', mimeType: 'text/plain' },
  (e) => {
    unbondedErr = [e.name, e.message]
  },
)
await fUnbonded.uploadPromise.catch(() => {})

// Non-streaming encryption provider
resetBondFailureThrottleForTests()
const noStreamEncrypted = encrypt({
  inner: provider,
  encryption: {
    encrypt: async (s) => s,
    decrypt: async (s) => s,
    hash: async (s) => s,
    verify: async () => true,
  },
})
let noStreamErr
const fNoStream = noStreamEncrypted.upload(
  'ctx',
  Readable.from([Buffer.from('hello')]),
  { filename: 'a.txt', encoding: '7bit', mimeType: 'text/plain' },
  (e) => {
    noStreamErr = [e.name, e.message]
  },
)
await fNoStream.uploadPromise.catch(() => {})

// Empty context error
resetBondFailureThrottleForTests()
const emptyCtxEncrypted = encrypt({
  inner: provider,
  encryption: aes({ key }),
  context: () => '',
})
let emptyCtxErr
const fEmptyCtx = emptyCtxEncrypted.upload(
  'ctx',
  Readable.from([Buffer.from('hello')]),
  { filename: 'a.txt', encoding: '7bit', mimeType: 'text/plain' },
  (e) => {
    emptyCtxErr = [e.name, e.message]
  },
)
await fEmptyCtx.uploadPromise.catch(() => {})

// Lazy bond succeeds once bonded
setEncryption(aes({ key }))
const fLazyOk = lazyEncrypted.upload(
  'lazy-ctx',
  Readable.from([Buffer.from('lazy-secret')]),
  { filename: 'a.txt', encoding: '7bit', mimeType: 'text/plain' },
  (e) => {
    throw e
  },
)
await fLazyOk.uploadPromise
const lazyInnerId = parseEncryptedId(fLazyOk.id).innerId
// Tamper ciphertext on disk and verify decrypt tracks bond failure
const storedPath = join(directory, lazyInnerId)
const rawCipher = readFileSync(storedPath)
rawCipher[rawCipher.length - 1] ^= 0xff
writeFileSync(storedPath, rawCipher)
resetBondFailureThrottleForTests()
let tamperThrew = false
try {
  const s = await lazyEncrypted.getFile(fLazyOk.id)
  await buffer(s)
} catch {
  tamperThrew = true
}
await lazyEncrypted.deleteFile(fLazyOk.id)

// Stream error during encrypt tracks uploads-encrypted:encrypt
resetBondFailureThrottleForTests()
const errStream = new Readable({
  read() {
    this.destroy(new Error('source-broken'))
  },
})
const fEncErr = lazyEncrypted.upload(
  'ctx',
  errStream,
  { filename: 'broken.bin', encoding: 'binary', mimeType: 'application/octet-stream' },
  () => {},
)
await fEncErr.uploadPromise.catch(() => {})

// Encrypted abortUpload
const stalledEnc = new Readable({ read() {} })
stalledEnc.push(Buffer.from('partial'))
const fEncAbort = lazyEncrypted.upload(
  'ctx',
  stalledEnc,
  { filename: 'a.bin', encoding: 'binary', mimeType: 'application/octet-stream' },
  () => {},
)
const fEncAbortPromise = fEncAbort.uploadPromise
await lazyEncrypted.abortUpload(fEncAbort)
let encAbortErr
try {
  await fEncAbortPromise
} catch (e) {
  encAbortErr = [e.name, e.message]
}

const encTelemetry = [...bondFailures]

// Mirror telemetry & abort & rollback cleanup
resetBondFailureThrottleForTests()
bondFailures.length = 0

const failingTarget = {
  upload: () => {
    const err = new Error('boom-upload')
    const p = Promise.reject(err)
    p.catch(() => {})
    return {
      id: 'fail-id',
      fieldname: 'f',
      filename: 'f',
      encoding: '7bit',
      mimetype: 'text/plain',
      size: 0,
      uploaded: false,
      uploadPromise: p,
    }
  },
  abortUpload: async () => {
    throw new Error('boom-abort')
  },
  deleteFile: async () => {
    throw new Error('boom-delete')
  },
  getFile: async () => {
    throw new Error('boom-get')
  },
  headFile: async () => {
    throw new Error('boom-head')
  },
}
const failingDeleteProvider = {
  ...provider,
  deleteFile: async () => {
    throw new Error('cleanup-delete-failed')
  },
}
const rollbackMirror = mirror({
  targets: [
    { name: 'primary', provider: failingDeleteProvider, required: true },
    { name: 'broken', provider: failingTarget, required: true },
  ],
})
let rollbackThrew = false
const fRollback = rollbackMirror.upload(
  'f',
  Readable.from([Buffer.from('data')]),
  { filename: 'a.txt', encoding: '7bit', mimeType: 'text/plain' },
  () => {},
)
try {
  await fRollback.uploadPromise
} catch {
  rollbackThrew = true
}
// Clean up leaked file on disk from failingDeleteProvider
const rbCopies = decodeMirrorId(fRollback.id)
if (rbCopies?.[0]?.id) await provider.deleteFile(rbCopies[0].id).catch(() => {})

// Mirror get fallback + head failure + abort failure
const mixedMirror = mirror({
  targets: [
    { name: 'flaky', provider: failingTarget, required: false },
    { name: 'solid', provider, required: true },
  ],
})
const fMixed = mixedMirror.upload(
  'f',
  Readable.from([Buffer.from('hello-mirror')]),
  { filename: 'm.txt', encoding: '7bit', mimeType: 'text/plain' },
  () => {},
)
await fMixed.uploadPromise
const locateWithErr = await mixedMirror.locate('raw-id')
const mixedGet = (await buffer(await mixedMirror.getFile(fMixed.id))).toString('utf8')
await mixedMirror.getFile('raw-id').catch(() => {})
await mixedMirror.abortUpload({
  id: encodeMirrorId([{ target: 'flaky', id: '1' }]),
  fieldname: 'f',
  filename: 'f',
  encoding: '7bit',
  mimetype: 'text/plain',
  size: 0,
  uploaded: false,
})
await mixedMirror.deleteFile(fMixed.id)

// Mirror abort on unknown target & failing abort target
let abortUnknownErr
try {
  await mixedMirror.abortUpload({
    id: encodeMirrorId([{ target: 'ghost', id: '1' }]),
    fieldname: 'f',
    filename: 'f',
    encoding: '7bit',
    mimetype: 'text/plain',
    size: 0,
    uploaded: false,
  })
} catch (e) {
  abortUnknownErr = e.message
}

const mirrorTelemetry = [...bondFailures]

console.log(
  JSON.stringify({
    plain,
    locations,
    mismatch,
    id: file.id,
    errors,
    targets: replicas.targets,
    samples: samples.map((id) => ({
      id,
      mirror: decodeMirrorId(id),
      isMirror: replicas.isMirrorId(id),
      encrypted: parseEncryptedId(id),
      isEncrypted: storage.isEncryptedId(id),
    })),
    unbondedErr,
    noStreamErr,
    emptyCtxErr,
    tamperThrew,
    encAbortErr,
    encTelemetry: [...new Set(encTelemetry.map((x) => `${x.bond}:${x.operation}`))].sort(),
    rollbackThrew,
    locateWithErr,
    mixedGet,
    abortUnknownErr,
    mirrorTelemetry: [...new Set(mirrorTelemetry.map((x) => `${x.bond}:${x.operation}`))].sort(),
  }),
)
