// The fixture is a two-second solid color encoded as H.264 baseline in MPEG-TS.
// ffmpeg -f lavfi -i color=c=teal:s=160x90:r=5:d=2 -c:v libx264 -profile:v baseline -level 3.0 -pix_fmt yuv420p -g 10 -f mpegts test/solid.mpegts
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const i18next = process.argv[5]
const detector = process.argv[6]
const deps = JSON.parse(
  readFileSync('../../../packages/app/bonds/i18n/i18next/package.json'),
).dependencies
for (const [path, name] of [
  [i18next, 'i18next'],
  [detector, 'i18next-browser-languagedetector'],
]) {
  assert.equal(JSON.parse(readFileSync(join(path, 'package.json'))).version, deps[name])
}
const dir = process.argv[2]
const hls = JSON.parse(readFileSync('../../../packages/app/bonds/video/hls/package.json'))
  .dependencies['hls.js']
assert.equal(JSON.parse(readFileSync(join(dir, 'package.json'))).version, hls)
const chartDir = process.argv[4]
assert.equal(
  JSON.parse(readFileSync(join(chartDir, 'package.json'))).version,
  JSON.parse(readFileSync('../../../packages/app/bonds/charts/chartjs/package.json')).dependencies[
    'chart.js'
  ],
)
const howlerDir = process.argv[3]
const howler = JSON.parse(readFileSync('../../../packages/app/bonds/audio/howler/package.json'))
  .dependencies.howler
assert.equal(JSON.parse(readFileSync(join(howlerDir, 'package.json'))).version, howler)
// One second of silent mono PCM at 8 kHz.
const wav = Buffer.alloc(16044)
wav.write('RIFF', 0)
wav.writeUInt32LE(wav.length - 8, 4)
wav.write('WAVEfmt ', 8)
wav.writeUInt32LE(16, 16)
wav.writeUInt16LE(1, 20)
wav.writeUInt16LE(1, 22)
wav.writeUInt32LE(8000, 24)
wav.writeUInt32LE(16000, 28)
wav.writeUInt16LE(2, 32)
wav.writeUInt16LE(16, 34)
wav.write('data', 36)
wav.writeUInt32LE(wav.length - 44, 40)
const routes = new Map([
  [
    '/i18next.js',
    ['application/javascript', readFileSync(join(i18next, 'dist/umd/i18next.min.js'))],
  ],
  [
    '/detector.js',
    [
      'application/javascript',
      readFileSync(join(detector, 'dist/umd/i18nextBrowserLanguageDetector.min.js')),
    ],
  ],
  ['/chart.js', ['application/javascript', readFileSync(join(chartDir, 'dist/chart.umd.min.js'))]],
  ['/howler.js', ['application/javascript', readFileSync(join(howlerDir, 'dist/howler.min.js'))]],
  ['/audio.wav', ['audio/wav', wav]],
  ['/hls.js', ['application/javascript', readFileSync(join(dir, 'dist/hls.min.js'))]],
  [
    '/master.m3u8',
    [
      'application/vnd.apple.mpegurl',
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=120000,RESOLUTION=160x90,CODECS="avc1.42c01e"\nindex.m3u8\n',
    ],
  ],
  [
    '/index.m3u8',
    [
      'application/vnd.apple.mpegurl',
      '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:2,\nsolid.ts\n#EXT-X-ENDLIST\n',
    ],
  ],
  ['/solid.ts', ['video/mp2t', readFileSync('test/solid.mpegts')]],
])
const server = createServer((req, res) => {
  const route = routes.get(req.url)
  if (!route) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { 'Content-Type': route[0], 'Access-Control-Allow-Origin': '*' })
  res.end(route[1])
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const origin = 'http://127.0.0.1:' + server.address().port
  const child = spawn(
    'flutter',
    [
      'test',
      '--no-pub',
      ...(process.env.MEDIA_REPORT ? ['--file-reporter=json:' + process.env.MEDIA_REPORT] : []),
      '--platform',
      'chrome',
      '--dart-define=HLS_TEST_ORIGIN=' + origin,
      'test/hls_chrome.dart',
      'test/i18next_chrome.dart',
      'test/chart_js_chrome.dart',
      'test/howler_chrome.dart',
      'test/recording_chrome.dart',
    ],
    {
      stdio: 'inherit',
      env: {
        ...process.env,
        MEDIA_TEST_CHROME: process.env.CHROME_EXECUTABLE ?? 'google-chrome',
        CHROME_EXECUTABLE: join(process.cwd(), 'test/media-chrome.sh'),
      },
    },
  )
  const [code] = await once(child, 'exit')
  process.exitCode = code ?? 1
} finally {
  server.closeAllConnections()
  server.close()
}
