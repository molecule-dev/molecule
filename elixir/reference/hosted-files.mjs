import * as pdf from '@molecule/api-pdf-molecule'
import * as image from '@molecule/api-image-molecule'
import { PDFDocument } from 'pdf-lib'
const doc = await PDFDocument.create()
doc.addPage()
doc.addPage()
doc.setTitle('Titre été')
doc.setAuthor('Ada Lovelace')
doc.setCreator('Fixture')
doc.setSubject('Data')
doc.setCreationDate(new Date('2020-04-04T12:03:00Z'))
doc.setModificationDate(new Date('2023-02-01T04:05:06Z'))
const document = Buffer.from(await doc.save())
const kind = process.argv[2]
const data = { bytes: 4 }
const big = { bytes: 8388609 }
const sets = {
  pdf: [
    pdf,
    pdf.PDF_SERVICE_LIMITS,
    [
      ['render', ['<p>hello</p>', { format: 'A4' }]],
      ['fromHTML', ['test', null]],
      ['render', ['', null]],
      ['render', [{ chars: 2000001 }, null]],
      ['fromTemplate', ['a', {}, null]],
      ...[
        [data, data],
        [],
        [{ bytes: 0 }],
        [big],
        Array(21).fill(data),
        Array(4).fill({ bytes: 6500000 }),
      ].map((arr) => ['merge', [arr]]),
      ...[
        [data, 'hi', { opacity: 0.3 }],
        [data, '', null],
        [big, 'hi', null],
        [{ bytes: 0 }, 'hi', null],
        [data, 'x'.repeat(201), null],
      ].map((args) => ['addWatermark', args]),
      ['getPageCount', [{ doc: true }]],
      ['getMetadata', [{ doc: true }]],
    ],
  ],
  image: [
    image,
    image.IMAGE_SERVICE_LIMITS,
    [
      ['transform', [data, [{ op: 'flip' }, { op: 'flop' }]]],
      ['transform', [data, []]],
      ['transform', [data, Array(7).fill({ op: 'crop' })]],
      ['transform', [big, []]],
      ['transform', [{ bytes: 0 }, []]],
      ['resize', [data, { width: 20 }]],
      ['crop', [data, { left: 2, top: 4 }]],
      ['convert', [data, 'png', null]],
      ['convert', [data, 'jpeg', 85]],
      ['thumbnail', [data, 40]],
      ['optimize', [data, null]],
      ['optimize', [data, { quality: 86 }]],
      ['rotate', [data, { angle: 90 }]],
      ['flip', [data]],
      ['flop', [data]],
      ['getMetadata', [data]],
    ],
  ],
}
const [pkg, limits, tests] = sets[kind]
const rows = []
function decode(v) {
  if (Array.isArray(v)) return v.map(decode)
  if (v?.bytes !== undefined) return Buffer.alloc(v.bytes, 255)
  if (v?.chars) return 'x'.repeat(v.chars)
  if (v?.doc) return document
  return v ?? undefined
}
for (const [[op, args], status = 200, key = 'fixture'] of [
  ...tests.map((t) => [t]),
  ...[400, 401, 402, 413, 429, 502, 503].map((n) => [tests[0], n]),
  [tests[0], 200, ''],
]) {
  const row = { op, args, status, key }
  globalThis.fetch = async (url, o) => {
    row.request = [url, o.method, o.headers.authorization, JSON.parse(o.body)]
    row.raw =
      status === 502
        ? 'bad'
        : JSON.stringify(
            status === 200 ? { data: 'AP8B', bytes: 3 } : { error: 'failed', errorKey: 'e' },
          )
    return new Response(row.raw, { status })
  }
  try {
    const provider = pkg.createProvider({
      apiKey: key,
      servicesUrl: 'https://example.test/services/',
    })
    const value = await provider[op](...decode(args))
    row.value = Buffer.isBuffer(value) ? value.toString('hex') : value
  } catch (e) {
    row.error = [e.status, e.errorKey, e.message]
  }
  rows.push(row)
}
console.log(JSON.stringify({ limits, rows, document: document.toString('base64') }))
