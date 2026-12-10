import assert from 'node:assert/strict'
import { text } from 'node:stream/consumers'
import { pathToFileURL } from 'node:url'

const { createS3DeployTarget } = await import(pathToFileURL(process.argv[2]))
const fixture = JSON.parse(await text(process.stdin))
let manifest
const client = {
  async send(command) {
    if (command.constructor.name === 'HeadObjectCommand') {
      throw Object.assign(new Error('synthetic missing object'), {
        $metadata: { httpStatusCode: 404 },
      })
    }
    assert.equal(command.constructor.name, 'PutObjectCommand')
    assert.ok(command.input.Key.startsWith('rust-'))
    if (command.input.Key.endsWith('/manifest.json')) manifest = JSON.parse(command.input.Body)
    return {}
  },
}
const target = createS3DeployTarget({
  client,
  bucket: 'rust-reference-s3',
  name: fixture.name,
  keyPrefix: fixture.prefix,
  publicBaseUrl: fixture.publicBaseUrl,
})
const release = await target.deploy({
  siteId: 'rust-site',
  releaseId: 'rust-addresses',
  files: fixture.files.map((file) => ({ ...file, body: Buffer.from('rust-public-file') })),
  routing: fixture.routing,
})
process.stdout.write(
  JSON.stringify({
    target: release.target,
    origin: release.origin,
    routing: release.routing,
    manifestRouting: manifest.routing,
    files: manifest.files,
  }),
)
