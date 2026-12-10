import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { inflateSync } from 'node:zlib'

const modulePath = process.env.MOLECULE_TEST_QR_CODE_JS_MODULE
const { buildMatrix, createQrCodeHandler, generateQrCode } = await import(pathToFileURL(modulePath))

const fixtures = [
  ['rust-café', 'L'],
  ['rust-東京', 'M'],
  ['rust-🦀🧪', 'Q'],
  ['rust-Я̆\u0000', 'H'],
  ['rust-nested/fixture=%2F', 'M'],
  ['rust-malformed-%XX-%2F', 'H'],
]
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')

function pngPixels(buffer) {
  const rows = []
  const width = buffer.readUInt32BE(16)
  for (let offset = 8; offset < buffer.length;) {
    const length = buffer.readUInt32BE(offset)
    const name = buffer.toString('ascii', offset + 4, offset + 8)
    if (name === 'IDAT') rows.push(buffer.subarray(offset + 8, offset + 8 + length))
    offset += length + 12
  }
  const filtered = inflateSync(Buffer.concat(rows))
  const rgb = []
  for (let offset = 0; offset < filtered.length; offset += width * 3 + 1) {
    if (filtered[offset] !== 0) throw new Error('Unexpected PNG predictor')
    rgb.push(filtered.subarray(offset + 1, offset + 1 + width * 3))
  }
  return sha(Buffer.concat(rgb))
}

const results = []
for (const [value, errorCorrection] of fixtures) {
  const options = { errorCorrection, size: 97, margin: 3, fgColor: '#468', bgColor: '#ffeedd' }
  const matrix = buildMatrix(value, errorCorrection, options.margin)
  const modules = []
  for (let row = 0; row < matrix.moduleCount; row++) {
    for (let col = 0; col < matrix.moduleCount; col++) modules.push(Number(matrix.isDark(row, col)))
  }
  const svg = await generateQrCode(value, { ...options, format: 'svg' })
  const png = await generateQrCode(value, { ...options, format: 'png' })
  const handler = createQrCodeHandler()
  const response = {}
  const routeOptions = {
    ...options,
    size: value === 'rust-café' ? '3e-8' : String(options.size),
    margin: value === 'rust-café' ? '1e-7' : String(options.margin),
    format: 'dataUrl',
  }
  await handler(
    {
      params: { value: encodeURIComponent(value) },
      query: routeOptions,
    },
    {
      setHeader(key, value) {
        if (key === 'Content-Type') response.contentType = value
      },
      setStatus(status) {
        response.status = status
      },
      sendText(body) {
        response.digest = sha(body)
      },
    },
  )
  results.push({
    value,
    errorCorrection,
    modules: sha(Buffer.from(modules)),
    svg: sha(svg),
    png: pngPixels(png),
    routeSize: routeOptions.size,
    routeMargin: routeOptions.margin,
    response,
  })
}
process.stdout.write(JSON.stringify(results))
