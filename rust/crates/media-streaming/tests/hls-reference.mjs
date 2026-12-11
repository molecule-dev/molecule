import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { pathToFileURL } from 'node:url'

const [module, input, outputBasePath, outputPath, encodedProfiles] = process.argv.slice(2)
const { createProvider, generateMasterPlaylist, generateMediaPlaylist } = await import(
  pathToFileURL(module)
)
const profiles = JSON.parse(encodedProfiles)
const provider = createProvider({ outputBasePath, segmentDuration: 1, hlsVersion: 4 })
const manifest = await provider.createStream(await readFile(input), { outputPath })
const directory = join(outputPath, manifest.id)
for (const { index, uri } of manifest.segments) {
  assert.deepEqual(
    await provider.getSegment(manifest.id, index),
    await readFile(join(directory, basename(uri))),
  )
}
const result = await provider.transcode(input, profiles)
const master = await readFile(join(outputBasePath, result.id, 'master.m3u8'), 'utf8')
assert.equal(master, generateMasterPlaylist(result.variants))

process.stdout.write(
  JSON.stringify({
    manifest,
    result,
    master,
    playlist: await readFile(join(directory, 'index.m3u8'), 'utf8'),
    generated: provider.generateManifest(manifest.segments, { segmentDuration: 2 }),
    event: generateMediaPlaylist(manifest.segments, { playlistType: 'event', mediaSequence: 12 }),
    precision: generateMediaPlaylist(
      [-0, 0.0078125, 0.0234375, 1.00000049].map((duration, index) => ({
        duration,
        index,
        uri: `/rust-precision/${index}.ts`,
      })),
    ),
  }),
)
