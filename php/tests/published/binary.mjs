import { createProvider as pdfProvider } from '@molecule/api-pdf-molecule'
import { createProvider as imageProvider } from '@molecule/api-image-molecule'
import { PDFDocument } from 'pdf-lib'
const doc = await PDFDocument.create()
doc.addPage()
doc.addPage()
doc.setTitle('Report')
doc.setAuthor('Writer')
doc.setSubject('Topic')
doc.setCreator('Creator')
doc.setCreationDate(new Date('2023-04-05T06:07:08Z'))
doc.setModificationDate(new Date('2025-03-11T01:02:03Z'))
const bytes = Buffer.from(await doc.save()).toString('base64')
const out = { image: [], pdf: [] }
for (const [kind, create] of Object.entries({ image: imageProvider, pdf: pdfProvider })) {
  const api = create({ apiKey: 'fixture', servicesUrl: 'https://media.example.test/v1' })
  const run = async (method, args, status = 200) => {
    const response =
      status === 200
        ? { data: 'AP9h', bytes: 3, format: 'png', width: 2, height: 3 }
        : { error: 'Limit', errorKey: 'usage.limit' }
    const item = { method, args, status, response }
    globalThis.fetch = async (url, options) => {
      if (options.headers.authorization !== 'Bearer fixture' || options.method !== 'POST')
        throw new Error('Invalid request')
      item.request = { url, body: JSON.parse(options.body) }
      return new Response(JSON.stringify(response), { status })
    }
    const input = [...args]
    if (kind === 'image' || method === 'addWatermark') input[0] = Buffer.from(input[0])
    if (method === 'merge') input[0] = input[0].map((s) => Buffer.from(s))
    if (kind === 'pdf' && method.startsWith('get')) input[0] = Buffer.from(input[0], 'base64')
    try {
      const result = await api[method](...input)
      item.result = Buffer.isBuffer(result) ? result.toString('base64') : result
    } catch (e) {
      item.error = [e.message, e.status, e.errorKey]
    }
    out[kind].push(item)
  }
  if (kind === 'pdf') {
    await run('render', ['<p>test</p>', { format: 'A4' }])
    await run('fromHTML', ['<b>x</b>'])
    await run('render', [''])
    await run('fromTemplate', [])
    for (const pdfs of [[], ['first', 'second'], [''], Array(21).fill('doc')])
      await run('merge', [pdfs])
    for (const args of [
      ['doc', 'draft', { opacity: 0.3 }],
      ['', 'test'],
      ['doc', ' '],
      ['doc', '😀'.repeat(101)],
    ])
      await run('addWatermark', args)
    for (const method of ['getPageCount', 'getMetadata']) await run(method, [bytes])
  } else {
    for (const options of [
      [{ op: 'flip' }, { op: 'resize', width: 40 }],
      [],
      Array(7).fill({ op: 'flop' }),
    ])
      await run('transform', ['data', options])
    await run('flip', [''])
    for (const [method, args] of Object.entries({
      resize: [{ width: 32 }],
      crop: [{ left: 2, top: 3, width: 8, height: 9 }],
      convert: ['jpeg', 90],
      thumbnail: [100],
      optimize: [],
      rotate: [{ angle: 90 }],
      flip: [],
      flop: [],
      getMetadata: [],
    }))
      await run(method, ['data', ...args])
  }
  for (const status of [401, 402, 413, 429, 503, 500])
    await run(kind === 'pdf' ? 'fromHTML' : 'flip', ['data'], status)
}
console.log(JSON.stringify(out))
