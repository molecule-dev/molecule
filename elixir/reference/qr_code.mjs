import { generateQrCode, createQrCodeHandler, parseColor } from '@molecule/api-qr-code'
import jsQR from 'jsqr'
import { PNG } from 'pngjs'

const decodePng = (buf) => {
  const png = PNG.sync.read(buf)
  const res = jsQR(new Uint8ClampedArray(png.data), png.width, png.height)
  return { width: png.width, height: png.height, decoded: res?.data ?? null }
}

if (process.argv[2] === 'decode-png') {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  const buf = Buffer.concat(chunks)
  console.log(JSON.stringify(decodePng(buf)))
  process.exit(0)
}

const svg = await generateQrCode('https://molecule.dev/test', {
  size: 220,
  margin: 3,
  fgColor: '#112233',
  bgColor: '#fafafa',
})
const dataUrl = await generateQrCode('TICKET-99', { format: 'dataUrl', errorCorrection: 'H' })
const pngBuf = await generateQrCode('https://molecule.dev/qr', {
  format: 'png',
  size: 256,
  errorCorrection: 'Q',
})

const runHandler = async (opts, req) => {
  const handle = createQrCodeHandler(opts)
  const out = { status: null, headers: {}, json: null, text: null, bufferLen: null }
  await handle(req, {
    setHeader: (k, v) => {
      out.headers[k] = v
    },
    setStatus: (s) => {
      out.status = s
    },
    sendBuffer: (b) => {
      out.bufferLen = b.byteLength
      out.decoded = decodePng(b)
    },
    sendText: (t) => {
      out.text = t
    },
    sendJson: (j) => {
      out.json = j
    },
  })
  return out
}

const handlerCases = [
  await runHandler({}, { params: { value: '' }, query: {} }),
  await runHandler(
    {
      validate: () => {
        throw new Error('Forbidden value')
      },
    },
    { params: { value: 'abc' }, query: {} },
  ),
  await runHandler({}, { params: { value: 'abc' }, query: { format: 'bmp' } }),
  await runHandler({ maxSize: 512 }, { params: { value: 'abc' }, query: { size: '600' } }),
  await runHandler({}, { params: { value: 'abc' }, query: { size: '-5' } }),
  await runHandler({}, { params: { value: 'abc' }, query: { errorCorrection: 'Z' } }),
  await runHandler({}, { params: { value: 'abc' }, query: { margin: '-1' } }),
  await runHandler(
    {},
    { params: { value: 'hello%2Fworld' }, query: { format: 'png', size: '180' } },
  ),
  await runHandler({}, { params: { value: 'hello' }, query: { format: 'dataUrl' } }),
  await runHandler(
    {},
    { params: { value: 'hello' }, query: { format: 'svg', fgColor: '#123', bgColor: '#fff' } },
  ),
]

const errors = []
for (const fn of [
  () => generateQrCode(''),
  () => generateQrCode('x', { margin: -1 }),
  () => generateQrCode('x', { format: 'gif' }),
  () => parseColor('not-a-color'),
]) {
  try {
    await fn()
  } catch (e) {
    errors.push(e.message)
  }
}

console.log(
  JSON.stringify({
    svgHasHeader: svg.startsWith(
      '<svg xmlns="http://www.w3.org/2000/svg" width="220" height="220"',
    ),
    dataUrlPrefix: dataUrl.startsWith('data:image/svg+xml;base64,'),
    pngDecoded: decodePng(pngBuf),
    colors: ['#000', '#12ab34', 'abc'].map((c) => parseColor(c)),
    handlerCases,
    errors,
  }),
)
