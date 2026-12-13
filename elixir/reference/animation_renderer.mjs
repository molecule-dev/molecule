import {
  applyEasing,
  lerp,
  lerpColor,
  valueAtTime,
  snapshotAtTime,
  toLottie,
  createAnimationRenderer,
  configureAnimationRenderer,
  createAnimationRenderHandler,
  createAnimationStatusHandler,
  createAnimationCancelHandler,
} from '@molecule/api-animation-renderer'

const doc = {
  width: 640,
  height: 360,
  duration: 2,
  fps: 10,
  background: '#112233',
  layers: [
    {
      id: 'bg',
      kind: 'rect',
      shape: { x: 0, y: 0, width: 640, height: 360, fill: '#000000' },
      transform: { x: 10, y: 20, scaleX: 1, opacity: 0.5 },
      tracks: {
        'transform.x': [
          { time: 0, value: 0, easing: 'ease-in' },
          { time: 2, value: 100 },
        ],
        'transform.opacity': [
          { time: 0, value: 0, easing: 'ease-out' },
          { time: 1, value: 1, easing: 'step' },
          { time: 2, value: 0.5 },
        ],
        fill: [
          { time: 0, value: '#000000' },
          { time: 2, value: '#ffffff' },
        ],
      },
    },
    {
      id: 'grp',
      kind: 'group',
      shape: {},
      children: [
        {
          id: 'dot',
          kind: 'ellipse',
          shape: { cx: 50, cy: 50, rx: 10, ry: 10 },
          tracks: { 'transform.rotation': [{ time: 0, value: 45 }] },
        },
      ],
    },
  ],
}

const snapshots = [0, 0.5, 1, 1.5, 2].map((t) => ({ t, snap: snapshotAtTime(doc, t) }))
const lottie = toLottie(doc, { fps: 10, width: 640, height: 360 })

const renderer = createAnimationRenderer()
const job = renderer.renderAnimation(doc, { format: 'lottie', jobId: 'job-1' })
const lottieResult = await job.done
const statusAfter = renderer.getRenderStatus('job-1')

configureAnimationRenderer()
const submit = createAnimationRenderHandler()
const status = createAnimationStatusHandler()
const cancel = createAnimationCancelHandler()

const callH = async (fn, req) => {
  const out = { status: null, headers: {}, json: null, buffer: null }
  await fn(req, {
    setHeader: (k, v) => {
      out.headers[k] = v
    },
    setStatus: (s) => {
      out.status = s
    },
    sendBuffer: (b) => {
      out.buffer = b.toString('utf8')
    },
    sendJson: (j) => {
      out.json = j
    },
  })
  return out
}

const badBodies = [
  null,
  {},
  { doc: { width: 10, height: 10, duration: 1 } },
  { doc: { width: 'x', height: 10, duration: 1, layers: [] } },
  { doc: { width: 10, height: 10, duration: 0, layers: [] } },
  { doc: { width: 10, height: 10, duration: 1, layers: [] }, options: { format: 'avi' } },
  { doc: { width: 10, height: 10, duration: 1, layers: [{ id: 'a', kind: 'bogus', shape: {} }] } },
]
const validations = []
for (const body of badBodies) validations.push(await callH(submit, { body }))

console.log(
  JSON.stringify({
    snapshots,
    lottie,
    lottieJson: lottieResult.buffer.toString('utf8'),
    statusAfter,
    validations,
    missingStatus: await callH(status, { params: { id: 'nope' } }),
    missingCancel: await callH(cancel, { params: { id: 'nope' } }),
  }),
)
