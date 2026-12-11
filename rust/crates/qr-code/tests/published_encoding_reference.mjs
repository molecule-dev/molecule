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
const configured = createQrCodeHandler({
  defaultFormat: 'svg',
  defaultSize: 75,
  maxSize: 96,
  async validate(value) {
    if (!value.startsWith('rust-allowed/')) throw new Error('rust-validator-rejection')
  },
})
const routeFixtures = [
  ['rust-allowed%2Fprofile', {}],
  ['rust-allowed%2Fprofile', { format: 'png', size: '83', fgColor: '\ufeff468', bgColor: 'fed' }],
  ['rust-allowed%2Fprofile', { format: 'svg', fgColor: ' rgba(0,0,0,0.75) ' }],
  ['rust-denied', { format: 'unknown' }],
  ['rust-allowed%2Fprofile', { format: 'unknown' }],
  ['rust-allowed%2Fprofile', { size: '97' }],
  ['rust-allowed%2Fprofile', { size: '0' }],
  ['rust-allowed%2Fprofile', { margin: '-1' }],
  ['rust-allowed%2Fprofile', { errorCorrection: 'R' }],
  [undefined, undefined],
]
const routes = []
for (const [value, query] of routeFixtures) {
  const response = {}
  let contentLength
  await configured(
    { params: { value }, query },
    {
      setHeader(key, value) {
        if (key === 'Content-Type') response.contentType = value
        if (key === 'Content-Length') contentLength = Number(value)
      },
      setStatus(status) {
        response.status = status
      },
      sendBuffer(body) {
        if (contentLength !== body.length) throw new Error('Incorrect PNG length')
        response.png = pngPixels(body)
      },
      sendText(body) {
        response.digest = sha(body)
      },
      sendJson(body) {
        response.contentType = 'application/json; charset=utf-8'
        response.json = body
      },
    },
  )
  routes.push(response)
}
process.stdout.write(JSON.stringify({ entries: results, routes }))
