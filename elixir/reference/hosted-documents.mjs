import * as speech from '@molecule/api-ai-speech-molecule'
import * as image from '@molecule/api-ai-image-generation-molecule'
import * as pdf from '@molecule/api-document-text-molecule'
import * as ocr from '@molecule/api-ocr-molecule'
import * as shot from '@molecule/api-screenshots-molecule'
const url = 'https://example.test/'
const html = '<h1>Hi</h1>'
const img = { size: 4, mimeType: 'image/png' }
const setups = {
  'ai-image-generation': [
    image,
    image.IMAGE_GENERATION_SERVICE_LIMITS,
    'generate',
    {
      images: [{ base64: 'AQID', revisedPrompt: 'test', seed: 0, url: 'ignore' }, {}],
      model: 'ok',
    },
    [
      ...[
        {},
        { n: 4, model: 'gpt-image-1-mini', size: '1024x1536', quality: 'high', ignore: true },
        { prompt: ' ' },
        { prompt: 'x'.repeat(2001) },
        { n: 0 },
        { n: 5 },
        { n: 1.5 },
        { quality: 'auto' },
        { size: 'small' },
        { model: 'bad' },
      ].map((o) => [{ prompt: 'sunset', ...o }]),
    ],
  ],
  'ai-speech': [
    speech,
    speech.SPEECH_SERVICE_LIMITS,
    'synthesize',
    { audio: 'AP8B', contentType: 'audio/mpeg' },
    [
      [{ input: 'first' }],
      [{ input: 'two', voice: 'abc', responseFormat: 'mp3', speed: 2, model: 'model', ignored: 1 }],
      [{ input: 'three', speed: 0 }],
      [
        { audioSize: 4, filename: 'a.wav', model: 'test', prompt: 'hi', language: 'en' },
        undefined,
        'transcribe',
      ],
      [{ audioSize: 0 }, undefined, 'transcribe'],
      [{ audioSize: 12582913 }, undefined, 'transcribe'],
    ],
  ],

  'document-text': [
    pdf,
    pdf.DOCUMENT_TEXT_SERVICE_LIMITS,
    'extract',
    { text: 'hello', pageCount: 1 },
    [
      [{ size: 4 }],
      [
        { size: 4, password: 'abc' },
        { maxPages: 500, includePages: false, ignored: true },
      ],
      ...[
        {},
        { size: 0 },
        { size: 8388609 },
        { size: 4, password: '' },
        { size: 4, password: 'x'.repeat(257) },
      ].map((v) => [v]),
      ...[1, { maxPages: 0 }, { maxPages: 501 }, { maxPages: 1.5 }, { includePages: 0 }, {}].map(
        (o) => [{ size: 4 }, o],
      ),
    ],
  ],
  ocr: [
    ocr,
    ocr.OCR_SERVICE_LIMITS,
    'recognize',
    { text: 'a', pages: [] },
    [[img], [img, { language: 'de', extra: 'x' }], [{ size: 0 }], [{ size: 8388609 }]],
  ],
  screenshots: [
    shot,
    shot.SCREENSHOT_SERVICE_LIMITS,
    'captureWithMeta',
    { data: 'AP8B', mimeType: 'image/png' },
    [
      [{ url }],
      [
        { html },
        {
          width: 1250,
          height: 16,
          scale: 1,
          fullPage: true,
          delayMs: 0,
          quality: 100,
          format: 'jpeg',
        },
      ],
      [{ html }, undefined, 'capture'],
      ...[{}, null, { url, html }, { url: '' }, { url: 'file:///tmp' }, { html: '' }].map((s) => [
        s,
      ]),
      ...[
        1,
        { width: 15 },
        { height: 3841 },
        { scale: 3.1 },
        { scale: 1.5 },
        { quality: 0 },
        { delayMs: 5001 },
        { delayMs: 1.5 },
        { format: 'jpg' },
        { fullPage: 'yes' },
        { fullPage: true },
        { width: 3840, height: 3840, scale: 2 },
      ].map((o) => [{ url }, o]),
    ],
  ],
}
const [pkg, limits, method, ok, tests] = setups[process.argv[2]]
const rows = []
for (const [
  [source, options, op = method],
  status = 200,
  raw = JSON.stringify(ok),
  key = 'fixture',
] of [
  ...tests.map((t) => [t]),
  ...[401, 402, 413, 429, 503, 500].map((n) => [
    tests[0],
    n,
    JSON.stringify({ error: 'failed', errorKey: 'broker.error.capacityPaused' }),
  ]),
  [tests[0], 200, 'bad'],
  [tests[0], 200, '{}', ''],
  ...(pkg === shot || pkg === speech
    ? []
    : [
        [tests[0], 200, '{}'],
        [tests[0], 200, '[]'],
      ]),
]) {
  const row = {
    op,
    source,
    options,
    status,
    raw: op === 'transcribe' ? '{"text":"example"}' : raw,
    key,
  }
  globalThis.fetch = async (url, o) => {
    row.request = [url, o.method, o.headers.authorization, JSON.parse(o.body)]
    return new Response(row.raw, { status })
  }
  try {
    const provider = pkg.createProvider({
      apiKey: key,
      servicesUrl: 'https://example.test/services/',
    })
    let input = source
    if (typeof source?.size === 'number') {
      const buffer = Buffer.alloc(source.size + 2, 255)
      input = { ...source, data: buffer.subarray(1, 1 + source.size) }
    }
    if (op === 'transcribe') input = { ...source, audio: Buffer.alloc(source.audioSize, 255) }
    const value = await provider[op](input, options)
    if (op === 'synthesize') value.audio = Buffer.from(value.audio).toString('hex')
    row.value = Buffer.isBuffer(value) ? value.toString('hex') : value
  } catch (e) {
    row.error = [e.status, e.errorKey, e.message]
  }
  rows.push(row)
}
console.log(JSON.stringify({ limits, rows }))
