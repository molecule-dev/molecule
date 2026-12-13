import { createClassifier as openai } from '@molecule/api-content-moderation-openai'
import { createClassifier as hosted } from '@molecule/api-content-moderation-molecule'
const cases = []
for (const broker of [true, false])
  for (let i = 0; i < 176; i++) {
    const apiKey = i % 37 ? 'fixture' : ''
    const base = 'https://example.test' + (i % 3 ? '/v1' : '') + '///'
    const config = { apiKey, baseUrl: base, servicesUrl: base, model: i % 4 ? 'custom' : undefined }
    const c = (broker ? hosted : openai)(config)
    const categories = [undefined, [], ['a'], ['b', 'c'], ['unknown']][i % 5]
    const threshold = [undefined, 0, 0.5, 0.8, 1][Math.floor(i / 4) % 5]
    const options = { categories, threshold, mimeType: i % 4 ? 'image/png' : undefined }
    const status = [401, 402, 413, 429, 503, 500, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200][
      i % 16
    ]
    const data =
      status !== 200
        ? { code: i % 3 ? 'broker.error.disabled' : 'private', error: 'sensitive' }
        : i % 11 === 0
          ? {}
          : i % 13 === 0
            ? []
            : broker
              ? { flagged: true, categories: [{ category: 'b', score: 0.65, flagged: true }] }
              : {
                  results: [
                    i % 7 === 0
                      ? {}
                      : {
                          categories: { a: true, b: false, c: false },
                          category_scores: { a: 0.25, b: 0.5, c: i % 9 === 0 ? 2 : 0.5 },
                        },
                  ],
                }
    const body = i % 23 === 0 ? 'bad' : JSON.stringify(data)
    const test = {
      broker,
      config,
      name: c.name,
      options,
      status,
      body,
      image: i % 2 === 0,
      large: i === 174 && broker,
    }
    globalThis.fetch = async (url, { method, headers, body: payload, redirect }) => {
      test.request = { url, method, headers, body: JSON.parse(payload), redirect }
      return new Response(body, { status, headers: { 'retry-after': '3.2' } })
    }
    try {
      test.result = test.image
        ? await c.checkImage(
            test.large ? new Uint8Array(4194305) : new Uint8Array([0, 5, 199, 255]),
            options,
          )
        : await c.check('example π', options)
    } catch (e) {
      test.error = {
        status: e.status,
        message: e.message,
        errorKey: e.errorKey,
        retryAfterSeconds: e.retryAfterSeconds,
      }
    }
    cases.push(test)
  }
console.log(JSON.stringify(cases))
