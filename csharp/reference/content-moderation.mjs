import * as core from '@molecule/api-content-moderation'
import { createClassifier as openai } from '@molecule/api-content-moderation-openai'
import { createClassifier as molecule } from '@molecule/api-content-moderation-molecule'
import assert from 'node:assert/strict'
const rows = [],
  trace = []
function read(fn) {
  try {
    return fn()?.name ?? null
  } catch (e) {
    return e.message
  }
}
function snapshot() {
  trace.push([
    core.hasProvider(),
    read(core.getProvider),
    read(core.requireProvider),
    core.hasClassifier(),
    read(core.getClassifier),
    read(core.requireClassifier),
  ])
}
snapshot()
core.setProvider({ name: 'demo' })
snapshot()
const entry = {
  category_scores: { a: 0.1, b: 0.8, c: 0.8, d: 0.3 },
  categories: { a: true, b: false, c: false, d: true },
}
for (const name of ['openai', 'molecule']) {
  const url = 'https://service.example/v1/'
  const normal = name === 'openai' ? { results: [entry] } : { categories: [], flagged: false }
  async function run(image, options, reply = normal, status = 200, apiKey = 'fixture') {
    const classifier = (name === 'molecule' ? molecule : openai)({
      servicesUrl: url,
      baseUrl: url,
      apiKey,
    })
    core.setClassifier(classifier)
    const requests = []
    const text = typeof reply === 'string' ? reply : JSON.stringify(reply)
    globalThis.fetch = async (url, init) => {
      assert.equal(init.redirect, 'manual')
      requests.push({
        url,
        method: init.method,
        headers: init.headers,
        body: JSON.parse(init.body),
      })
      return new Response(text, { status, headers: { 'retry-after': '2.2' } })
    }
    let outcome
    try {
      outcome = {
        result: await (image
          ? core.requireClassifier().checkImage(Buffer.from([1, 2]), options)
          : core.requireClassifier().check('sample', options)),
      }
    } catch (e) {
      outcome = {
        error: e.message,
        status: e.status,
        errorKey: e.errorKey,
        retryAfterSeconds: e.retryAfterSeconds,
      }
    }
    rows.push({ name, image, options, text, status, apiKey, requests, outcome })
  }
  for (const image of [true, false]) {
    for (const threshold of [undefined, 0, 0.2, 0.8, 1])
      for (const categories of [undefined, [], ['b', 'd'], ['unknown']])
        await run(image, { threshold, categories, mimeType: 'image/png' })
    await run(image, {}, normal, 200, '')
    for (const code of [301, 401, 402, 403, 413, 429, 500, 503])
      await run(
        image,
        {},
        { error: 'private', errorKey: code === 429 ? 'broker.error.rateLimited' : 'invalid' },
        code,
      )
    for (const reply of [
      'malformed',
      null,
      {},
      [],
      { results: [{}] },
      { results: [{ ...entry, category_scores: { a: -1 } }] },
      { results: [{ ...entry, category_scores: { a: 1.02 } }] },
      { results: [{ ...entry, category_scores: { a: 'x' } }] },
    ])
      await run(image, {}, reply)
  }
  snapshot()
}
console.log(JSON.stringify({ rows, trace }))
