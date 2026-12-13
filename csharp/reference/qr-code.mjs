import { text as readStdin } from 'node:stream/consumers'
import jsQR from 'jsqr'
import { PNG } from 'pngjs'
import {
  PNG_CONTENT_TYPE,
  SVG_CONTENT_TYPE,
  createQrCodeHandler,
  generateQrCode,
  parseColor,
} from '@molecule/api-qr-code'

const inputText = (await readStdin(process.stdin)).trim()
const input = inputText ? JSON.parse(inputText) : null

if (input?.decodePngBase64) {
  const png = PNG.sync.read(Buffer.from(input.decodePngBase64, 'base64'))
  const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height)
  console.log(JSON.stringify({ width: png.width, height: png.height, data: decoded?.data ?? null }))
  process.exit(0)
}

async function runHandler(options, value, query) {
  const handle = createQrCodeHandler(options)
  let status = 200
  const headers = {}
  let kind = null
  let body = null
  await handle(
    { params: { value }, query },
    {
      setHeader: (n, v) => {
        headers[n] = v
      },
      setStatus: (s) => {
        status = s
      },
      sendBuffer: (buf) => {
        kind = 'buffer'
        const png = PNG.sync.read(buf)
        const decoded = jsQR(new Uint8ClampedArray(png.data), png.width, png.height)
        body = { width: png.width, height: png.height, data: decoded?.data ?? null }
      },
      sendText: (txt) => {
        kind = 'text'
        body = txt
      },
      sendJson: (j) => {
        kind = 'json'
        body = j
      },
    },
  )
  return { status, headers, kind, body }
}

const errors = []
for (const fn of [
  () => generateQrCode(''),
  () => generateQrCode('ok', { margin: -1 }),
  () => generateQrCode('ok', { format: 'gif' }),
  () => generateQrCode('ok', { format: 'png', size: 0 }),
  () => parseColor('not-a-color'),
]) {
  try {
    await fn()
    errors.push(null)
  } catch (e) {
    errors.push(e.message)
  }
}

const pngBuf = await generateQrCode('TICKET-2026-XYZ', {
  format: 'png',
  size: 220,
  errorCorrection: 'H',
  margin: 3,
  fgColor: '#123',
  bgColor: '#fafafa',
})
const pngParsed = PNG.sync.read(pngBuf)
const pngDecoded = jsQR(new Uint8ClampedArray(pngParsed.data), pngParsed.width, pngParsed.height)

console.log(
  JSON.stringify({
    contentTypes: [SVG_CONTENT_TYPE, PNG_CONTENT_TYPE],
    colors: [parseColor('#000'), parseColor('#ff00aa'), parseColor('abc')],
    errors,
    pngMeta: { width: pngParsed.width, height: pngParsed.height, data: pngDecoded?.data ?? null },
    handlerCases: [
      await runHandler({}, '', {}),
      await runHandler(
        {
          validate: (v) => {
            if (v.startsWith('bad')) throw new Error('blocked')
          },
        },
        'bad-code',
        {},
      ),
      await runHandler({}, 'ok', { format: 'bmp' }),
      await runHandler({}, 'ok', { size: '0' }),
      await runHandler({ maxSize: 300 }, 'ok', { size: '301' }),
      await runHandler({}, 'ok', { errorCorrection: 'Z' }),
      await runHandler({}, 'ok', { margin: '-2' }),
      await runHandler({}, 'https%3A%2F%2Fmolecule.dev%2Fqr', { format: 'png', size: '240' }),
      await runHandler({}, 'HELLO-SVG', {
        format: 'svg',
        size: '180',
        fgColor: '#111',
        bgColor: '#eee',
      }),
      await runHandler({}, 'HELLO-URL', { format: 'dataUrl', size: '180' }),
    ],
  }),
)
