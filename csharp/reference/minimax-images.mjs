import { createProvider } from '@molecule/api-ai-image-generation-minimax'
const cases = []
const good = { url: 'https://example.invalid/a', b64_json: 'YQ==', revised_prompt: 'new' }
const bad = { error: { message: 'unavailable', code: 19 } }
for (const op of ['edit', 'generate'])
  for (const apiKey of ['', 'fixture'])
    for (const model of [undefined, 'MiniMax-H3-Image-Highspeed', 'other']) {
      const inputs = [
        {},
        { n: 0 },
        { n: 1.5 },
        { n: 10 },
        { n: 11 },
        { size: 'auto' },
        { size: ' 123x234 ' },
        { size: 'abc' },
        { mask: 'Yg==' },
        { images: Array(16).fill('YQ==') },
        {
          images: [
            ' /9j/ ',
            'UklGRgAAAABXRUJQ',
            ' https://example.invalid/ ',
            'mm_file:foo',
            'data:image/png;base64,aA==',
          ],
          responseFormat: 'base64',
        },
      ]
      for (const [i, input] of inputs.entries())
        for (const [status, reply] of [
          [200, { data: [good] }],
          [200, { data: [bad, good, {}] }],
          [200, { data: [bad, { error: {} }] }],
          [200, {}],
          [400, bad],
          [429, { error: { type: 'quota' } }],
          [503, 'retry later'],
        ]) {
          const config = {
            apiKey,
            baseUrl: ' https://images.example.invalid/v1/// ',
            disablePromptEnhanced: i % 2 === 0,
          }
          const row = {
            op,
            input: { model, image: 'YQ==', prompt: 'flowers', ...input },
            config,
            status,
            reply: typeof reply === 'string' ? reply : JSON.stringify(reply),
            calls: [],
          }
          globalThis.fetch = async (url, init) => {
            row.calls.push({
              url,
              headers: init.headers,
              method: init.method,
              body: JSON.parse(init.body),
            })
            return new Response(row.reply, { status })
          }
          try {
            row.result = await createProvider(config)[op](row.input)
          } catch (e) {
            row.error = e.message
            row.errorStatus = e.status ?? e.statusCode
            row.code = e.code
            row.key = e.errorKey
          }
          cases.push(row)
        }
    }
console.log(JSON.stringify(cases))
