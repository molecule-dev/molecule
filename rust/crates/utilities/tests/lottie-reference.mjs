import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'

const [, , module, payload] = process.argv
const { toLottie } = await import(pathToFileURL(module))
for (const { doc, options, actual } of JSON.parse(payload)) {
  const expected = JSON.parse(JSON.stringify(toLottie(doc, options)))
  assert.deepEqual(actual, expected)
}
