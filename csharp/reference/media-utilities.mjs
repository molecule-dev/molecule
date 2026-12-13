import { text as readStdin } from 'node:stream/consumers'
import {
  applyEasing,
  lerp,
  lerpColor,
  valueAtTime,
  toLottie,
} from '@molecule/api-animation-renderer'
import {
  buildFfmpegArgs as buildAudioArgs,
  sanitizeAudioPath,
  assertSafeChannelId,
} from '@molecule/api-audio-render'
import { renderCanvasDocument, renderSvg, renderPdf } from '@molecule/api-canvas-render'
import {
  exportPptx,
  sanitizeFilename,
  sniffBlockedFormat,
  blockedFormatFromLabel,
  sniffImageMime,
  PPTX_CONTENT_TYPE,
} from '@molecule/api-export-pptx'
import {
  parseCssColor,
  lerpRgba,
  blendChannel,
  compositeRgba,
} from '@molecule/api-image-compositor'
import {
  buildFfmpegArgs as buildVideoArgs,
  effectToFilter,
  assertEvenDimension,
} from '@molecule/api-video-render'

const input = JSON.parse((await readStdin(process.stdin)) || '{}')

if (input.mode === 'image-compositor') {
  const colors = {
    hex3: parseCssColor('#f80'),
    hex6: parseCssColor('#112233'),
    hex8: parseCssColor('#11223380'),
    rgb: parseCssColor('rgb(10, 20, 30)'),
    rgba: parseCssColor('rgba(100, 150, 200, 0.5)'),
    transparent: parseCssColor('transparent'),
    invalid: parseCssColor('notacolor'),
  }
  const blends = {
    normal: blendChannel('normal', 100, 200),
    multiply: blendChannel('multiply', 128, 200),
    screen: blendChannel('screen', 128, 200),
    overlayDark: blendChannel('overlay', 100, 80),
    overlayLight: blendChannel('overlay', 100, 200),
  }
  const lerped = lerpRgba({ r: 0, g: 100, b: 200, a: 255 }, { r: 200, g: 0, b: 100, a: 127 }, 0.5)
  const raw = await compositeRgba(
    {
      width: 4,
      height: 2,
      background: '#ffffff',
      layers: [
        {
          kind: 'fill',
          color: '#ff0000',
          position: { x: 0, y: 0, width: 2, height: 2 },
          opacity: 0.5,
          blendMode: 'normal',
        },
        {
          kind: 'fill',
          color: '#0000ff',
          position: { x: 1, y: 0, width: 2, height: 2 },
          opacity: 1,
          blendMode: 'multiply',
        },
      ],
    },
    {
      decode: async () => {
        throw new Error('unused')
      },
      encode: async () => {
        throw new Error('unused')
      },
      resizeRaw: async () => {
        throw new Error('unused')
      },
    },
  )
  console.log(JSON.stringify({ colors, blends, lerped, pixels: Array.from(raw.data) }))
} else if (input.mode === 'canvas-render') {
  const doc = {
    width: 200,
    height: 100,
    background: '#f0f4f8',
    layers: [
      {
        kind: 'rect',
        x: 10,
        y: 20,
        width: 80,
        height: 40,
        radius: 6,
        fill: '#224466',
        stroke: '#000000',
        strokeWidth: 2,
      },
      { kind: 'ellipse', x: 100, y: 10, width: 60, height: 40, fill: '#ffaa00', opacity: 0.75 },
      { kind: 'line', x1: 0, y1: 0, x2: 200, y2: 100, stroke: '#ff0000', strokeWidth: 1.5 },
      {
        kind: 'text',
        x: 20,
        y: 80,
        text: 'Hello <World> & Co',
        fontSize: 18,
        align: 'center',
        baseline: 'middle',
        fill: '#111111',
      },
    ],
  }
  const svg = renderSvg(doc, { format: 'svg' }).toString('utf8')
  const pdf = renderPdf(doc, { format: 'pdf' })
  const res = await renderCanvasDocument(doc, { format: 'svg', width: 400, height: 200 })
  console.log(
    JSON.stringify({
      svg,
      scaledSvg: res.buffer.toString('utf8'),
      svgContentType: res.contentType,
      svgExtension: res.extension,
      pdfLatin1: pdf.toString('latin1'),
    }),
  )
} else if (input.mode === 'animation-renderer') {
  const easings = {
    linear: applyEasing(0.25, 'linear'),
    step: applyEasing(0.5, 'step'),
    easeIn: applyEasing(0.5, 'ease-in'),
    easeOut: applyEasing(0.5, 'ease-out'),
    easeInOutLow: applyEasing(0.25, 'ease-in-out'),
    easeInOutHigh: applyEasing(0.75, 'ease-in-out'),
  }
  const colorMid = lerpColor('#000000', '#ffffff', 0.5)
  const colorAlpha = lerpColor('#ff0000ff', '#0000ff00', 0.5)
  const trackVal = valueAtTime(
    [
      { time: 0, value: 0, easing: 'ease-in' },
      { time: 2, value: 100 },
    ],
    1,
  )
  const lottie = toLottie(
    {
      duration: 2,
      fps: 30,
      width: 640,
      height: 360,
      layers: [
        {
          id: 'box',
          kind: 'rect',
          shape: { width: 50, height: 50, fill: '#ff0000' },
          transform: { x: 10, y: 20, scaleX: 1, opacity: 1 },
          tracks: {
            'transform.x': [
              { time: 0, value: 10, easing: 'linear' },
              { time: 2, value: 110, easing: 'ease-out' },
            ],
            'transform.opacity': [
              { time: 0, value: 0, easing: 'ease-in' },
              { time: 1, value: 1 },
            ],
          },
        },
      ],
    },
    { fps: 30, width: 640, height: 360 },
  )
  console.log(
    JSON.stringify({
      easings,
      lerpVal: lerp(10, 30, 0.25),
      colorMid,
      colorAlpha,
      trackVal,
      lottie,
    }),
  )
} else if (input.mode === 'audio-render') {
  const cmd = buildAudioArgs(
    {
      duration: 5,
      masterVolume: 0.8,
      channels: [
        {
          id: 'vocals',
          volume: 1.2,
          pan: -0.25,
          effects: [
            { kind: 'gain', params: { gain: 1.5 } },
            { kind: 'lowpass', params: { frequency: 8000 } },
          ],
          clips: [
            { audioUrl: '/media/v1.wav', startTime: 0.5, duration: 2.5, sourceOffset: 0.25 },
            { audioUrl: '/media/v2.wav', startTime: 3, duration: 2 },
          ],
        },
        {
          id: 'muted_ch',
          muted: true,
          clips: [{ audioUrl: '/media/m.wav', startTime: 0, duration: 1 }],
        },
      ],
    },
    { format: 'mp3', sampleRate: 48000, channels: 2, bitrate: '192k' },
    '/out/mix.mp3',
  )
  const silent = buildAudioArgs(
    { duration: 3, channels: [] },
    { format: 'wav', sampleRate: 44100, channels: 1 },
    '/out/silent.wav',
  )
  let badPathErr = null
  try {
    sanitizeAudioPath('-bad.wav', 'clip')
  } catch (e) {
    badPathErr = e.message
  }
  let badIdErr = null
  try {
    assertSafeChannelId('bad;id')
  } catch (e) {
    badIdErr = e.message
  }
  console.log(JSON.stringify({ cmd, silent, badPathErr, badIdErr }))
} else if (input.mode === 'video-render') {
  const args = buildVideoArgs({
    jobId: 'j1',
    timeline: {
      duration: 10,
      resolution: { width: 1280, height: 720 },
      fps: 30,
      tracks: [
        {
          id: 'v1',
          kind: 'video',
          clips: [
            { id: 'c1', source: '/media/clip1.mp4', start: 0, duration: 5, sourceStart: 1.5 },
          ],
          effects: [
            { kind: 'fade-in', start: 0, duration: 1 },
            { kind: 'scale', start: 0, duration: 5, params: { width: 640, height: 360 } },
          ],
        },
      ],
    },
    options: {
      outputPath: '/out/video.mp4',
      format: 'mp4',
      codec: 'libx264',
      crf: 23,
    },
  })
  const crop = effectToFilter({
    kind: 'crop',
    start: 0,
    duration: 2,
    params: { width: 320, height: 240, x: 10, y: 20 },
  })
  let oddErr = null
  try {
    assertEvenDimension(101, 'width')
  } catch (e) {
    oddErr = e.message
  }
  console.log(JSON.stringify({ args: [...args], crop, oddErr }))
} else if (input.mode === 'export-pptx') {
  const result = await exportPptx(
    {
      title: 'Q4 Report: <2026>?',
      author: 'Ada',
      slides: [
        {
          layout: 'widescreen',
          elements: [{ kind: 'text', x: 1, y: 1, w: 8, h: 1, body: 'Hello Slides' }],
        },
      ],
    },
    {},
  )
  console.log(
    JSON.stringify({
      filename: result.filename,
      contentType: result.contentType,
      pptxContentType: PPTX_CONTENT_TYPE,
      zipMagic: result.buffer.subarray(0, 2).toString('ascii'),
      sanitizedBlank: sanitizeFilename('///'),
      sniffIcns: sniffBlockedFormat(Buffer.from([0x69, 0x63, 0x6e, 0x73, 0, 0, 0, 0])),
      sniffJxl: sniffBlockedFormat(Buffer.from([0xff, 0x0a, 0, 0])),
      sniffHeic: sniffBlockedFormat(
        Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]),
      ),
      sniffPngMime: sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a])),
      blockedLabel: blockedFormatFromLabel('photo.heic'),
    }),
  )
}
