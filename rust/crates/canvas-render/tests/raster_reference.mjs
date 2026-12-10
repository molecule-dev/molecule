import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

const modulePath = process.env.MOLECULE_TEST_CANVAS_RENDER_JS_MODULE
const { renderCanvasDocument } = await import(pathToFileURL(modulePath))
const { createCanvas, loadImage } = createRequire(modulePath)('@napi-rs/canvas')

const swatch = createCanvas(2, 2)
const brush = swatch.getContext('2d')
brush.fillStyle = '#f08132'
brush.fillRect(0, 0, 2, 2)
const inline = `data:image/png;base64,${swatch.toBuffer('image/png').toString('base64')}`

const cases = [
  {
    document: {
      width: 12,
      height: 10,
      background: '#234',
      layers: [
        { kind: 'rect', x: 2, y: 1, width: 3, height: 5, fill: '#81ad45' },
        {
          kind: 'group',
          x: 4,
          y: 3,
          children: [{ kind: 'rect', x: 1, y: 1, width: 2, height: 2, fill: '#c25' }],
        },
      ],
    },
    options: { format: 'png', width: 24, height: 10, dpi: 2 },
  },
  {
    document: {
      width: 9,
      height: 7,
      layers: [{ kind: 'image', x: 1, y: 1, width: 4, height: 3, data: inline }],
    },
    options: { format: 'png', width: 18, height: 14, dpi: 1 },
  },
  {
    document: {
      width: 32,
      height: 16,
      background: '#111',
      layers: [
        { kind: 'rect', x: 0, y: 0, width: 11, height: 8, radius: 3, fill: '#3a4' },
        {
          kind: 'group',
          x: 14,
          opacity: 0,
          children: [
            { kind: 'rect', x: 0, y: 0, width: 6, height: 9, fill: '#bad' },
            { kind: 'rect', x: 1, y: 2, width: 4, height: 4, fill: '#d38', opacity: 1 },
          ],
        },
      ],
    },
    options: { format: 'png', dpi: 2 },
  },
]

const results = []
for (const { document, options } of cases) {
  const rendered = await renderCanvasDocument(document, options)
  const picture = await loadImage(rendered.buffer)
  const canvas = createCanvas(picture.width, picture.height)
  const context = canvas.getContext('2d')
  context.drawImage(picture, 0, 0)
  const pixels = context.getImageData(0, 0, picture.width, picture.height).data
  results.push({
    document,
    options,
    contentType: rendered.contentType,
    extension: rendered.extension,
    width: picture.width,
    height: picture.height,
    pixels: Buffer.from(pixels).toString('base64'),
  })
}
process.stdout.write(JSON.stringify(results))
