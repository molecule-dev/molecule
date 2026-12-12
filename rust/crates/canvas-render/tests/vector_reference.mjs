import { pathToFileURL } from 'node:url'

const modulePath = process.env.MOLECULE_TEST_CANVAS_RENDER_JS_MODULE
const { createCanvasRenderHandler, renderCanvasDocument } = await import(pathToFileURL(modulePath))

const scenes = [
  {
    document: {
      width: 185.03125,
      height: 150,
      background: '#Ab3',
      layers: [
        { kind: 'rect', x: 2.25, y: 8, width: 52, height: 18, radius: 3, stroke: '#345' },
        { kind: 'ellipse', x: 10, y: 22, width: 16, height: 24, fill: '#987', opacity: 0.5 },
        {
          kind: 'line',
          x1: 0,
          y1: 0,
          x2: 18,
          y2: 16,
          fill: 'ignored',
          stroke: 'black',
          strokeWidth: 2,
        },
        { kind: 'path', d: 'M0,0 L5,6 Q10,0 20,15 Z', x: 9, scaleX: 0.95, fill: '#0af' },
        {
          kind: 'text',
          x: 2,
          y: 3,
          text: 'rust-東京 🦀 <alpha> & "beta"',
          fontFamily: 'Name "A" & B',
          fontWeight: 650,
          fontSize: 22,
          italic: true,
          align: 'right',
          baseline: 'bottom',
          stroke: '#abc',
          rotation: -10,
        },
        {
          kind: 'group',
          x: 8,
          rotation: 32,
          scaleY: 0.75,
          opacity: 0.8,
          children: [
            {
              kind: 'image',
              x: 2,
              y: 0,
              width: 6,
              height: 7,
              src: 'https://example.test/rust-asset?a=1&b=2',
            },
            { kind: 'image', x: 0, y: 2, width: 8, height: 9, data: 'image/png;base64,AAEC' },
            {
              kind: 'image',
              x: 0,
              y: 0,
              width: 7,
              height: 8,
              buffer: [255, 216, 34],
              mimeType: 'image/jpeg',
            },
          ],
        },
      ],
    },
    options: { width: 240.125, height: 162.76543, dpi: 2 },
  },
  {
    document: { width: 48, height: 32, background: 'rgba(30,50,120,0.4)', layers: [] },
    options: {},
  },
  {
    document: { width: 48, height: 32, layers: [{ kind: 'text', x: 0, y: 0, text: 'rust-plain' }] },
    options: {},
  },
]

function normalize(layer) {
  if (layer.kind === 'group') return { ...layer, children: layer.children.map(normalize) }
  if (layer.kind === 'image' && Array.isArray(layer.buffer))
    return { ...layer, buffer: Buffer.from(layer.buffer) }
  return layer
}

const results = []
for (const { document, options } of scenes) {
  const normalized = { ...document, layers: document.layers.map(normalize) }
  for (const format of ['svg', 'pdf']) {
    const rendered = await renderCanvasDocument(normalized, { ...options, format })
    results.push({
      document,
      options: { ...options, format },
      buffer: rendered.buffer.toString('base64'),
      contentType: rendered.contentType,
      extension: rendered.extension,
    })
  }
}
const handle = createCanvasRenderHandler({
  filename: 'rust-canvas',
  validate(document) {
    if (document.width === 41) throw new Error('rust fixture rejected canvas width')
  },
})
const doc = { width: 48, height: 32, layers: [] }
const bodies = [
  null,
  { doc: [] },
  { doc: { width: 48, height: 32 }, options: { format: 'svg' } },
  { doc: { ...doc, width: '48' }, options: { format: 'svg' } },
  { doc, options: { format: 'jpeg' } },
  { doc: { ...doc, background: null }, options: { format: 'svg' } },
  {
    doc: {
      ...doc,
      layers: [
        { kind: 'group', children: [{ kind: 'text', x: 0, y: 0, text: 'rust', italic: null }] },
      ],
    },
    options: { format: 'svg' },
  },
  {
    doc: { ...doc, layers: [{ kind: 'image', x: 0, y: 0, width: 5, height: 5, buffer: [255] }] },
    options: { format: 'svg' },
  },
  { doc, options: { format: 'pdf', width: null } },
  { doc: { ...doc, width: 41 }, options: { format: 'svg' } },
  { doc: null, document: doc, options: { format: 'svg', width: 120 } },
  { doc, options: { format: 'pdf', height: 100 } },
]
const http = []
for (const body of bodies) {
  const headers = {}
  const response = {}
  await handle(
    { body },
    {
      setHeader(key, value) {
        headers[key.toLowerCase()] = value
      },
      setStatus(status) {
        response.status = status
      },
      sendBuffer(buffer) {
        response.buffer = buffer.toString('base64')
      },
      sendJson(json) {
        response.json = json
      },
    },
  )
  http.push({ body, headers, ...response })
}
process.stdout.write(JSON.stringify({ vectors: results, http }))
