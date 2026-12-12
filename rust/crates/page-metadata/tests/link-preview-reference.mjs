import assert from 'node:assert/strict'

import { getLinkPreview, resolveUrl } from '@molecule/api-link-preview'

const origin = new URL(process.argv[2])
assert.equal(origin.protocol, 'http:')
assert.equal(origin.hostname, '127.0.0.1')
const entries = new Map()
const cache = {
  async get(key) {
    return entries.get(key)?.value
  },
  async set(key, value, ttl) {
    entries.set(key, { ttl, value })
  },
}
const options = { allowPrivateNetworks: true, cache, cacheTtlMs: 15_125, maxRedirects: 1 }
const redirectedUrl = new URL('/start', origin).href
const redirected = await getLinkPreview(redirectedUrl, options)
assert.deepEqual(await getLinkPreview(redirectedUrl, options), redirected)
const lateHead = await getLinkPreview(new URL('/late-head', origin).href, options)
const refusals = []
for (const path of ['/json', '/loop', '/unavailable']) {
  try {
    await getLinkPreview(new URL(path, origin).href, options)
    throw new Error('fixture request was unexpectedly accepted')
  } catch (error) {
    assert.equal(typeof error.code, 'string')
    refusals.push(error.code)
  }
}
const image = resolveUrl('../cover.png', new URL('/pages/final', origin).href)
process.stdout.write(
  JSON.stringify({ redirected, lateHead, refusals, image, ttl: entries.get(redirectedUrl).ttl }),
)
