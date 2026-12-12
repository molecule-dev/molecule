import * as mirror from '@molecule/api-uploads-mirror'
import { Readable } from 'node:stream'
import { buffer } from 'node:stream/consumers'
const objects = new Map()
function target(name) {
  const provider = {
    upload(field, stream) {
      const id = name + '.item'
      const file = { id, size: 0 }
      file.uploadPromise = buffer(stream).then((data) => {
        file.size = data.length
        objects.set(id, data)
      })
      return file
    },
    getFile: async (id) => (objects.has(id) ? Readable.from([objects.get(id)]) : null),
    deleteFile: async (id) => objects.delete(id),
    headFile: async (id) => (objects.has(id) ? { bytes: objects.get(id).length } : null),
  }
  return { name, provider }
}
const errors = []
for (const targets of [[], [target('a b')], [target('a'), target('a')], [{ name: 'a' }]]) {
  try {
    mirror.createProvider({ targets })
  } catch (e) {
    errors.push(e.message)
  }
}
const store = mirror.createProvider({
  targets: [target('first'), { ...target('second'), required: false }],
})
const info = { filename: 'my file.txt', encoding: '7bit', mimeType: 'text/plain' }
const file = store.upload('photo', Readable.from([Buffer.from('hello')]), info, (e) => {
  throw e
})
await file.uploadPromise
const { id, size } = file
const parsed = [
  id,
  'mir1.',
  'mir1.W10',
  'legacy',
  'mir1.!',
  mirror.encodeMirrorId([
    { target: 'first', id: 'a' },
    { target: 'first', id: 'b' },
  ]),
].map((value) => [value, store.parseId(value)])
objects.delete('first.item')
const locations = await store.locate(id)
const text = (await buffer(await store.getFile(id))).toString()
await store.deleteFile(id)
console.log(
  JSON.stringify({
    info,
    errors,
    id,
    size,
    parsed,
    locations,
    text,
    remaining: objects.size,
    targets: store.targets,
  }),
)
