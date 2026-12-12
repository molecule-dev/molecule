import { readFileSync } from 'node:fs'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
import { createProvider as encrypt, parseEncryptedId } from '@molecule/api-uploads-encrypted'
import {
  createProvider as mirror,
  decodeMirrorId,
  encodeMirrorId,
} from '@molecule/api-uploads-mirror'
import { createProvider as aes } from '@molecule/api-encryption-aes'
const { folder, key, body, phpId, info } = JSON.parse(readFileSync(0, 'utf8'))
process.env.FILE_UPLOAD_PATH = folder
const { provider: inner } = await import('@molecule/api-uploads-filesystem')
const contents = Buffer.from(body, 'base64')
const send = async (provider) => {
  const file = provider.upload('résumé', Readable.from([contents]), info, () => {})
  await file.uploadPromise
  return file
}
const read = async (provider, id) => {
  const s = await provider.getFile(id)
  return s ? (await buffer(s)).toString('base64') : null
}
if (key) {
  const provider = encrypt({ inner, encryption: aes({ key }), chunkBytes: 4096 })
  const file = await send(provider)
  let error
  try {
    await provider.getFile(file.id, { expectContext: 'other' })
  } catch (e) {
    error = e.message
  }
  const ids = [file.id, phpId, 'enc1.bad', 'enc1.YWJj.', 'legacy', 'enc1.YWJj.a.b.c']
  console.log(
    JSON.stringify({
      id: file.id,
      size: file.size,
      plaintext: await read(provider, phpId),
      error,
      ids,
      parsed: ids.map(parseEncryptedId),
    }),
  )
} else {
  const targets = [
    { name: 'a', provider: inner },
    { name: 'b', provider: inner },
  ]
  const provider = mirror({ targets })
  const file = await send(provider)
  const copies = decodeMirrorId(file.id)
  const locations = await provider.locate(file.id)
  await inner.deleteFile(copies[0].id)
  const fallback = await read(provider, file.id)
  await inner.deleteFile(copies[1].id)
  const ids = [
    file.id,
    encodeMirrorId([
      { target: 'a', id: 'résumé/file' },
      { target: 'b', id: 'id.2' },
    ]),
    'mir1.',
    'other',
    'mir1.bm90LWpzb24',
    encodeMirrorId([copies[0], copies[0]]),
    encodeMirrorId([{ target: '!', id: 'x' }]),
  ]
  const failed = {
    ...inner,
    upload() {
      throw new Error('offline')
    },
  }
  const events = []
  const run = (required) =>
    mirror({
      targets: [targets[0], { name: 'b', provider: failed, required }],
      onTargetFailure: ({ target, operation }) => events.push([target, operation]),
    })
  const optional = run(false)
  const stored = await send(optional)
  const success = decodeMirrorId(stored.id).map((c) => c.target)
  await optional.deleteFile(stored.id)
  let error
  try {
    await send(run(true))
  } catch (e) {
    error = e.message
  }
  console.log(
    JSON.stringify({
      targets: provider.targets,
      locations,
      fallback,
      ids,
      parsed: ids.map(decodeMirrorId),
      events,
      error,
      success,
    }),
  )
}
