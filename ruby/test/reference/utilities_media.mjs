import { execFile } from 'node:child_process'
import { createSign, generateKeyPairSync } from 'node:crypto'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  PKPASS_CONTENT_TYPE,
  buildZipBuffer,
  crc32,
  createApplePass,
  createApplePassHandler,
  createGoogleWalletJwt,
  createGoogleWalletPassHandler,
  sha1Hex,
} from '@molecule/api-wallet-pass'
import {
  PPTX_CONTENT_TYPE,
  assertSafeImageFormat,
  blockedFormatFromLabel,
  createPptxExportHandler,
  exportPptx,
  sanitizeFilename,
  sniffBlockedFormat,
  sniffImageMime,
} from '@molecule/api-export-pptx'
import {
  DEFAULT_SKIP_DIRS,
  RECONSTRUCTION_MISMATCH_KINDS,
  UNREADABLE_REASONS,
  bundleRepo,
  checkpointRepo,
  discoverRepos,
  headOnRemote,
  restoreRepo,
  verifyBundle,
  verifyBundleRestorable,
  verifyWorkspaceReconstruction,
} from '@molecule/api-git-workspace'
import {
  RenderQueue,
  applyEasing,
  cancelRender,
  configureAnimationRenderer,
  createAnimationCancelHandler,
  createAnimationRenderHandler,
  createAnimationRenderer,
  createAnimationStatusHandler,
  getRenderStatus,
  lerp,
  lerpColor,
  makeStandardRunner,
  renderAnimation,
  snapshotAtTime,
  toLottie,
  valueAtTime,
} from '@molecule/api-animation-renderer'

const execFileAsync = promisify(execFile)

// --- 1. wallet-pass ---
function derLen(n) {
  if (n < 128) return Buffer.from([n])
  const bytes = []
  let v = n
  while (v > 0) {
    bytes.unshift(v & 0xff)
    v >>= 8
  }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
const derTag = (tag, body) => Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
const derSeq = (...parts) => derTag(0x30, Buffer.concat(parts))
const derSet = (...parts) => derTag(0x31, Buffer.concat(parts))
const derInt = (buf) => derTag(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf)
const derBitStr = (buf) => derTag(0x03, Buffer.concat([Buffer.from([0]), buf]))
const derUtc = (s) => derTag(0x17, Buffer.from(s, 'ascii'))
const oidSha256Rsa = Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])
const oidCn = Buffer.from([0x06, 0x03, 0x55, 0x04, 0x03])
const derNull = Buffer.from([0x05, 0x00])

function makeTestCert(commonName) {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'der' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  const algId = derSeq(oidSha256Rsa, derNull)
  const name = derSeq(derSet(derSeq(oidCn, derTag(0x0c, Buffer.from(commonName, 'utf8')))))
  const validity = derSeq(derUtc('250101000000Z'), derUtc('350101000000Z'))
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(Buffer.from([0x01])),
    algId,
    name,
    validity,
    name,
    publicKey,
  )
  const sig = createSign('SHA256').update(tbs).sign(privateKey)
  const der = derSeq(tbs, algId, derBitStr(sig))
  const b64 = der
    .toString('base64')
    .match(/.{1,64}/g)
    .join('\n')
  return {
    certPem: `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`,
    keyPem: privateKey,
  }
}

const signer = makeTestCert('Test Pass Signer')
const wwdr = makeTestCert('Test WWDR')
const gKey = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

const zipSample = buildZipBuffer([
  { name: 'hello.txt', data: Buffer.from('hello world', 'utf8') },
  { name: 'café.txt', data: Buffer.from('coffee', 'utf8') },
])
const passData = {
  formatVersion: 1,
  passTypeIdentifier: 'pass.com.example.event',
  teamIdentifier: 'ABCDE12345',
  serialNumber: 'ticket-101',
  organizationName: 'Example Events',
  description: 'Concert Ticket',
  eventTicket: { primaryFields: [{ key: 'ev', label: 'EVENT', value: 'Live Night' }] },
}
const appleCerts = {
  signerCertPem: signer.certPem,
  signerKeyPem: signer.keyPem,
  wwdrCertPem: wwdr.certPem,
}
const iconBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const pkpass = await createApplePass(passData, appleCerts, { 'icon.png': iconBytes })

async function captureErr(fn) {
  try {
    await fn()
    return null
  } catch (e) {
    return e.message
  }
}

const gClass = { id: '3388.class-1' }
const gObj = { id: '3388.obj-1', classId: '3388.class-1', state: 'ACTIVE' }
const gSa = { clientEmail: 'issuer@example.iam.gserviceaccount.com', privateKey: gKey.privateKey }
function decodeJwt(tok) {
  const [h, p] = tok.split('.')
  return {
    header: JSON.parse(Buffer.from(h, 'base64url').toString('utf8')),
    payload: JSON.parse(Buffer.from(p, 'base64url').toString('utf8')),
  }
}
const jwtEvent = decodeJwt(createGoogleWalletJwt(gClass, gObj, gSa))
const jwtCoupon = decodeJwt(
  createGoogleWalletJwt(gClass, gObj, gSa, ['https://app.example.com'], 'coupon'),
)
const jwtLoyalty = decodeJwt(createGoogleWalletJwt(gClass, gObj, gSa, undefined, 'loyalty'))

async function runWalletHandler(handler, passId) {
  const out = { status: null, headers: {}, body: null, redirect: null }
  await handler(
    { params: { passId } },
    {
      setHeader(n, v) {
        out.headers[n] = v
      },
      setStatus(s) {
        out.status = s
      },
      sendBuffer(b) {
        out.body = { byteLength: b.byteLength, pkMagic: b.subarray(0, 4).toString('hex') }
      },
      sendJson(j) {
        out.body = j
      },
      redirect(u) {
        out.redirect = u
      },
    },
  )
  return out
}

const appleHandler = createApplePassHandler({
  resolve: async (id) =>
    id === 'ok'
      ? { passData, certificates: appleCerts, assets: { 'icon.png': iconBytes } }
      : undefined,
})
const googleHandler = createGoogleWalletPassHandler({
  resolve: async (id) =>
    id === 'ok'
      ? { passClass: gClass, passObject: gObj, serviceAccount: gSa, passType: 'generic' }
      : undefined,
})

const walletPass = {
  contentType: PKPASS_CONTENT_TYPE,
  certs: {
    signerCertPem: signer.certPem,
    signerKeyPem: signer.keyPem,
    wwdrCertPem: wwdr.certPem,
    googlePrivPem: gKey.privateKey,
    googlePubPem: gKey.publicKey,
  },
  zipHex: zipSample.toString('hex'),
  crc: crc32(Buffer.from('hello world', 'utf8')),
  sha1: sha1Hex(Buffer.from('hello world', 'utf8')),
  pkpassMagic: pkpass.subarray(0, 4).toString('hex'),
  jwtHeaders: { event: jwtEvent.header, coupon: jwtCoupon.header, loyalty: jwtLoyalty.header },
  jwtPayloads: {
    event: { ...jwtEvent.payload, iat: 0 },
    coupon: { ...jwtCoupon.payload, iat: 0 },
    loyalty: { ...jwtLoyalty.payload, iat: 0 },
  },
  errors: {
    badAsset: await captureErr(() =>
      createApplePass(passData, appleCerts, { '../evil.png': iconBytes }),
    ),
    reservedAsset: await captureErr(() =>
      createApplePass(passData, appleCerts, { 'manifest.json': iconBytes }),
    ),
    badSignerCert: await captureErr(() =>
      createApplePass(passData, { ...appleCerts, signerCertPem: 'bad' }),
    ),
    badWwdrCert: await captureErr(() =>
      createApplePass(passData, { ...appleCerts, wwdrCertPem: 'bad' }),
    ),
    badKey: await captureErr(() =>
      createApplePass(passData, { ...appleCerts, signerKeyPem: 'bad' }),
    ),
    badGoogleKey: await captureErr(() =>
      createGoogleWalletJwt(gClass, gObj, { ...gSa, privateKey: 'bad' }),
    ),
  },
  handlers: {
    appleMissing: await runWalletHandler(appleHandler, ''),
    appleNotFound: await runWalletHandler(appleHandler, 'missing'),
    appleOk: await runWalletHandler(appleHandler, 'ok'),
    googleMissing: await runWalletHandler(googleHandler, ''),
    googleNotFound: await runWalletHandler(googleHandler, 'missing'),
    googleOkRedirectPrefix: (await runWalletHandler(googleHandler, 'ok')).redirect?.startsWith(
      'https://pay.google.com/gp/v/save/',
    ),
  },
}

// --- 2. export-pptx ---
const png1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)
const icnsBuf = Buffer.from([0x69, 0x63, 0x6e, 0x73, 0, 0, 0, 8])
const jxlNaked = Buffer.from([0xff, 0x0a, 0, 0])
const jxlIso = Buffer.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x6a, 0x78, 0x6c, 0x20])
const heifIso = Buffer.from([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63])
const jpegBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16])
const gifBuf = Buffer.from('GIF89a\x01\x00', 'binary')
const webpBuf = Buffer.from('RIFF\x00\x00\x00\x00WEBP', 'binary')
const bmpBuf = Buffer.from('BM\x00\x00', 'binary')
const svgBuf = Buffer.from('  <svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8')

const sampleDeck = {
  title: 'Q1: Update / Draft',
  author: 'Molecule Team',
  subject: 'Quarterly',
  company: 'Molecule Dev, Inc.',
  slides: [
    {
      layout: 'widescreen',
      background: '#ffffff',
      notes: 'Speaker notes here',
      elements: [
        {
          kind: 'text',
          x: 0.5,
          y: 0.5,
          w: 8,
          h: 1,
          body: 'Hello\nWorld',
          fontSize: 24,
          bold: true,
          color: '#112233',
          align: 'center',
          valign: 'middle',
        },
        {
          kind: 'shape',
          shape: 'roundedRect',
          x: 0.5,
          y: 2,
          w: 3,
          h: 1,
          fill: '#3b82f6',
          line: '#111111',
          lineWidth: 2,
          rectRadius: 0.2,
        },
        {
          kind: 'image',
          x: 4,
          y: 2,
          w: 1,
          h: 1,
          data: `data:image/png;base64,${png1x1.toString('base64')}`,
          altText: 'pixel',
        },
        {
          kind: 'chart',
          chart: 'bar',
          x: 6,
          y: 2,
          w: 4,
          h: 3,
          title: 'Sales',
          series: [
            {
              name: '2026',
              data: [
                { label: 'Q1', value: 10 },
                { label: 'Q2', value: 25 },
              ],
            },
          ],
        },
      ],
    },
  ],
}
const pptxRes = await exportPptx(sampleDeck)

async function runPptxHandler(handler, body) {
  const out = { status: null, headers: {}, body: null }
  await handler(
    { body },
    {
      setHeader(n, v) {
        out.headers[n] = v
      },
      setStatus(s) {
        out.status = s
      },
      sendBuffer(b) {
        out.body = {
          isZip: b.subarray(0, 4).toString('hex') === '504b0304',
          byteLength: b.byteLength,
        }
      },
      sendJson(j) {
        out.body = j
      },
    },
  )
  return out
}

const pptxHandler = createPptxExportHandler()
const exportPptxRef = {
  contentType: PPTX_CONTENT_TYPE,
  sanitizedNames: ['Q1: Update / Draft', '   ', 'report.PPTX', 'a<b>c"d'].map(sanitizeFilename),
  sniffBlocked: [icnsBuf, jxlNaked, jxlIso, heifIso, png1x1].map(sniffBlockedFormat),
  blockedLabel: ['photo.heic', 'image/jxl', 'icon.icns', 'image/png', undefined].map(
    blockedFormatFromLabel,
  ),
  sniffMime: [png1x1, jpegBuf, gifBuf, webpBuf, bmpBuf, svgBuf, Buffer.from('plain')].map(
    (b) => sniffImageMime(b) ?? null,
  ),
  assertErr: await captureErr(() =>
    assertSafeImageFormat({ bytes: heifIso, mimeType: 'image/png' }),
  ),
  exportMeta: {
    filename: pptxRes.filename,
    contentType: pptxRes.contentType,
    isZip: pptxRes.buffer.subarray(0, 4).toString('hex') === '504b0304',
  },
  errors: {
    badSlides: await captureErr(() => exportPptx({ slides: 'no' })),
    noSrc: await captureErr(() =>
      exportPptx({ slides: [{ elements: [{ kind: 'image', x: 0, y: 0, w: 1, h: 1 }] }] }),
    ),
    srcWithoutResolver: await captureErr(() =>
      exportPptx({
        slides: [{ elements: [{ kind: 'image', x: 0, y: 0, w: 1, h: 1, src: '/etc/passwd' }] }],
      }),
    ),
  },
  handlers: {
    badBody: await runPptxHandler(pptxHandler, null),
    missingSlides: await runPptxHandler(pptxHandler, {}),
    srcBlocked: await runPptxHandler(pptxHandler, {
      slides: [{ elements: [{ kind: 'image', x: 0, y: 0, w: 1, h: 1, src: 'a.png' }] }],
    }),
    ok: await runPptxHandler(pptxHandler, { deck: sampleDeck, options: { filename: 'custom' } }),
  },
}

// --- 3. git-workspace ---
const gitExec = async (args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync('git', [...args], {
      cwd: options?.cwd,
      maxBuffer: 10 * 1024 * 1024,
    })
    return { stdout, stderr, exitCode: 0 }
  } catch (err) {
    return {
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? err.message,
      exitCode: typeof err.code === 'number' ? err.code : 1,
    }
  }
}

const gwBase = await mkdtemp(join(tmpdir(), 'gw-ref-'))
let gitWorkspaceRef
try {
  const ws = join(gwBase, 'ws')
  const extRemote = join(gwBase, 'ext-origin.git')
  const bundleDir = join(gwBase, 'bundles')
  const scratchDir = join(gwBase, 'scratch')
  const verifyDir = join(gwBase, 'verify-bare')
  const restorableDir = join(gwBase, 'restorable')
  await mkdir(ws, { recursive: true })
  await mkdir(bundleDir, { recursive: true })
  await mkdir(scratchDir, { recursive: true })
  await gitExec(['init', '--bare', extRemote])

  // Root repo
  await gitExec(['init', '-b', 'main', ws])
  await gitExec(['config', 'user.name', 'Test'], { cwd: ws })
  await gitExec(['config', 'user.email', 'test@example.com'], { cwd: ws })
  await writeFile(join(ws, '.gitignore'), 'child/\nmirror.git/\n')
  await writeFile(join(ws, 'README.md'), 'root\n')
  await gitExec(['add', '-A'], { cwd: ws })
  await gitExec(['commit', '-m', 'init'], { cwd: ws })
  await gitExec(['remote', 'add', 'origin', extRemote], { cwd: ws })
  await gitExec(['push', 'origin', 'main'], { cwd: ws })

  // Nested gitignored child repo + in-workspace bare mirror
  const mirror = join(ws, 'mirror.git')
  await gitExec(['init', '--bare', '-b', 'main', mirror])
  const child = join(ws, 'child')
  await mkdir(child, { recursive: true })
  await gitExec(['init', '-b', 'dev', child])
  await gitExec(['config', 'user.name', 'Test'], { cwd: child })
  await gitExec(['config', 'user.email', 'test@example.com'], { cwd: child })
  await writeFile(join(child, 'a.txt'), 'v1\n')
  await gitExec(['add', '-A'], { cwd: child })
  await gitExec(['commit', '-m', 'c1'], { cwd: child })
  await gitExec(['remote', 'add', 'origin', mirror], { cwd: child })
  await gitExec(['push', 'origin', 'dev'], { cwd: child })
  await writeFile(join(child, 'dirty.txt'), 'uncommitted\n')

  const discovered = await discoverRepos(gitExec, ws)
  const cleanCp = await checkpointRepo(gitExec, ws, 'should be null')
  const dirtyCp = await checkpointRepo(gitExec, child, 'checkpoint child')
  const bareCpErr = await captureErr(() => checkpointRepo(gitExec, mirror, 'nope'))

  const rootBundle = join(bundleDir, 'root.bundle')
  const childBundle = join(bundleDir, 'child.bundle')
  const mirrorBundle = join(bundleDir, 'mirror.bundle')
  await bundleRepo(gitExec, ws, rootBundle)
  await bundleRepo(gitExec, child, childBundle)
  await bundleRepo(gitExec, mirror, mirrorBundle)

  const headerOk = await verifyBundle(gitExec, rootBundle, verifyDir)
  const restorableOk = await verifyBundleRestorable(gitExec, childBundle, restorableDir)

  const extHeadTrue = await headOnRemote(gitExec, ws, 'origin', { workspaceRoot: ws })
  const inWsMirrorFalse = await headOnRemote(gitExec, child, 'origin', { workspaceRoot: ws })

  const reportOk = await verifyWorkspaceReconstruction(
    gitExec,
    ws,
    [
      { repoPath: '.', bundlePath: rootBundle },
      { repoPath: 'child', bundlePath: childBundle },
      { repoPath: 'mirror.git', bundlePath: mirrorBundle },
    ],
    scratchDir,
  )

  const scratch2 = join(gwBase, 'scratch2')
  await mkdir(scratch2, { recursive: true })
  const reportMissing = await verifyWorkspaceReconstruction(
    gitExec,
    ws,
    [{ repoPath: '.', bundlePath: rootBundle }],
    scratch2,
  )

  const restoredChild = join(gwBase, 'restored-child')
  await restoreRepo(gitExec, childBundle, restoredChild, { headBranch: 'dev' })

  gitWorkspaceRef = {
    constants: { DEFAULT_SKIP_DIRS, UNREADABLE_REASONS, RECONSTRUCTION_MISMATCH_KINDS },
    discoveredSummary: {
      repos: discovered.repos.map((r) => ({
        path: r.path,
        branch: r.branch,
        bare: r.bare,
        dirty: r.dirty,
        headOnRemoteTrackingRef: r.headOnRemoteTrackingRef,
      })),
      unreadableCount: discovered.unreadable.length,
    },
    cleanCp,
    dirtyCpIsSha: typeof dirtyCp === 'string' && dirtyCp.length === 40,
    bareCpErrIncludesBare: bareCpErr?.includes('BARE repository') ?? false,
    headerOk,
    restorableOk,
    extHeadTrue,
    inWsMirrorFalse,
    reportOk: {
      ok: reportOk.ok,
      mismatchCount: reportOk.mismatches.length,
      checkedRepos: reportOk.checkedRepos,
    },
    reportMissing: {
      ok: reportMissing.ok,
      kinds: reportMissing.mismatches.map((m) => [m.path, m.kind]),
    },
  }
} finally {
  await rm(gwBase, { recursive: true, force: true })
}

// --- 4. animation-renderer ---
const animDoc = {
  width: 640,
  height: 360,
  fps: 30,
  duration: 2,
  background: '#111111',
  layers: [
    {
      id: 'box',
      kind: 'rect',
      shape: { x: 0, y: 0, width: 100, height: 50, fill: '#ff0000' },
      transform: { x: 10, y: 20, opacity: 1 },
      tracks: {
        'transform.x': [
          { time: 0, value: 0, easing: 'ease-in' },
          { time: 1, value: 100, easing: 'linear' },
        ],
        'transform.opacity': [
          { time: 0, value: 0, easing: 'ease-out' },
          { time: 2, value: 1 },
        ],
        fill: [
          { time: 0, value: '#ff0000' },
          { time: 1, value: '#0000ff' },
        ],
      },
    },
    {
      id: 'grp',
      kind: 'group',
      shape: {},
      children: [{ id: 'dot', kind: 'ellipse', shape: { cx: 5, cy: 5, r: 4 } }],
    },
  ],
}

const renderer = createAnimationRenderer({
  canvas: { renderFrame: async () => ({ buffer: Buffer.from('PNG') }) },
  ffmpeg: {
    encodeMp4: async (frames) => Buffer.concat(frames),
    encodeGif: async (frames) => Buffer.concat(frames),
  },
})
const lottieJob = renderer.renderAnimation(animDoc, { format: 'lottie', jobId: 'job-lottie' })
const lottieRes = await lottieJob.done
const mp4Job = renderer.renderAnimation(
  { ...animDoc, duration: 0.2, fps: 10 },
  { format: 'mp4', jobId: 'job-mp4' },
)
const mp4Res = await mp4Job.done

configureAnimationRenderer()
const submitH = createAnimationRenderHandler()
const statusH = createAnimationStatusHandler()
const cancelH = createAnimationCancelHandler()
async function runAnimHandler(h, req) {
  const out = { status: null, headers: {}, body: null }
  await h(req, {
    setHeader(n, v) {
      out.headers[n] = v
    },
    setStatus(s) {
      out.status = s
    },
    sendBuffer(b) {
      out.body = { byteLength: b.byteLength }
    },
    sendJson(j) {
      out.body = j
    },
  })
  return out
}
const hSub = await runAnimHandler(submitH, {
  body: { doc: animDoc, options: { format: 'lottie', jobId: 'http-1' } },
})
await new Promise((r) => setTimeout(r, 20))
const hStat = await runAnimHandler(statusH, { params: { id: 'http-1' } })
const hDl = await runAnimHandler(statusH, { params: { id: 'http-1' }, query: { download: '1' } })
const hCancelDone = await runAnimHandler(cancelH, { params: { id: 'http-1' } })
const hBad = await runAnimHandler(submitH, {
  body: { doc: { width: 10, height: 10, duration: -1, layers: [] } },
})

const animationRendererRef = {
  easings: ['linear', 'step', 'ease-in', 'ease-out', 'ease-in-out'].map((e) =>
    [0, 0.25, 0.5, 0.75, 1].map((u) => applyEasing(u, e)),
  ),
  lerpVal: lerp(10, 30, 0.25),
  lerpColors: [
    lerpColor('#f00', '#00f', 0.5),
    lerpColor('#ff000000', '#00ff00ff', 0.5),
    lerpColor('red', 'blue', 0.25),
  ],
  snapshotHalf: snapshotAtTime(animDoc, 0.5),
  lottie: toLottie(animDoc, { fps: 30, width: 640, height: 360 }),
  lottieResultMeta: {
    contentType: lottieRes.contentType,
    extension: lottieRes.extension,
    frameCount: lottieRes.frameCount,
  },
  mp4ResultMeta: {
    contentType: mp4Res.contentType,
    extension: mp4Res.extension,
    frameCount: mp4Res.frameCount,
    bytes: mp4Res.buffer.toString('utf8'),
  },
  handlers: { hSub, hStat, hDl, hCancelDone, hBad },
  statusMissing: getRenderStatus('nope') ?? null,
  cancelMissing: cancelRender('nope'),
  queueBadConcErr: await captureErr(
    () =>
      new RenderQueue({ concurrency: 0, runner: makeStandardRunner({ toLottie, snapshotAtTime }) }),
  ),
  directValueAt: valueAtTime(
    [
      { time: 0, value: 0 },
      { time: 2, value: 10 },
    ],
    1,
  ),
  singletonJobStatus: (await renderAnimation(animDoc, { jobId: 'sing-1' }).done).frameCount,
}

console.log(
  JSON.stringify({
    walletPass,
    exportPptx: exportPptxRef,
    gitWorkspace: gitWorkspaceRef,
    animationRenderer: animationRendererRef,
  }),
)
