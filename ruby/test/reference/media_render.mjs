import { EventEmitter } from 'node:events'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import * as audioRender from '@molecule/api-audio-render'
import { setProvider as setQueueProvider } from '@molecule/api-queue'
import * as videoRender from '@molecule/api-video-render'

function capture(fn) {
  try {
    return { ok: fn() }
  } catch (e) {
    return { error: e.message, errorType: e.name }
  }
}

async function captureAsync(fn) {
  try {
    return { ok: await fn() }
  } catch (e) {
    return { error: e.message, errorType: e.name }
  }
}

function makeMockQueue(failSend = false) {
  const sent = []
  const subscribers = new Map()
  return {
    sent,
    provider: {
      queue(name) {
        return {
          name,
          async send(msg) {
            if (failSend) throw new Error('queue unavailable')
            const id = msg.id ?? `q-${sent.length + 1}`
            sent.push({ queueName: name, id, body: msg.body })
            const subs = subscribers.get(name) ?? []
            for (const fn of subs) {
              await fn({ id, body: msg.body, receiptHandle: id, async ack() {} })
            }
            return id
          },
          async receive() {
            return []
          },
          subscribe(handler) {
            const list = subscribers.get(name) ?? []
            list.push(handler)
            subscribers.set(name, list)
            return () => {}
          },
        }
      },
    },
  }
}

function makeRes() {
  return {
    status: 0,
    body: undefined,
    setStatus(s) {
      this.status = s
    },
    sendJson(b) {
      this.body = b
    },
  }
}

function normalizePath(str, media, outside, work) {
  if (typeof str !== 'string') return str
  let out = str
  if (media) out = out.split(media).join('<MEDIA>')
  if (outside) out = out.split(outside).join('<OUTSIDE>')
  if (work) out = out.split(work).join('<WORK>')
  return out
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<UUID>')
    .replace(/vrj_[0-9a-f]{16}/g, 'vrj_<HEX16>')
}

function normalizeDeep(val, media, outside, work) {
  if (val instanceof Date) return '<DATE>'
  if (typeof val === 'string') return normalizePath(val, media, outside, work)
  if (Array.isArray(val)) return val.map((x) => normalizeDeep(x, media, outside, work))
  if (val && typeof val === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(val)) {
      if (v === undefined) continue
      if (['enqueuedAt', 'startedAt', 'finishedAt'].includes(k) && typeof v === 'string') {
        out[k] = '<ISO>'
      } else {
        out[k] = normalizeDeep(v, media, outside, work)
      }
    }
    return out
  }
  return val
}

function makeAudioFakeChild() {
  const ee = new EventEmitter()
  ee.stderr = new EventEmitter()
  ee.kill = () => {
    ee.killed = true
    return true
  }
  return ee
}

function makeVideoFakeChild() {
  const stderr = new EventEmitter()
  const ee = new EventEmitter()
  let killed = false
  return {
    stderr: { on: stderr.on.bind(stderr) },
    on: ee.on.bind(ee),
    kill: () => {
      killed = true
      return true
    },
    stderrEmitter: stderr,
    emitClose: (c) => ee.emit('close', c),
    emitError: (e) => ee.emit('error', e),
    get killed() {
      return killed
    },
  }
}

async function runAudioRender() {
  const media = realpathSync(mkdtempSync(join(tmpdir(), 'ar-ref-media-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'ar-ref-out-')))
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'ar-ref-work-')))
  try {
    for (const f of ['drums.wav', 'lead-a.wav', 'lead-b.wav', 'loops/a.wav']) {
      mkdirSync(dirname(join(media, f)), { recursive: true })
      writeFileSync(join(media, f), '')
    }
    writeFileSync(join(outside, 'secret.wav'), '')
    symlinkSync(join(outside, 'secret.wav'), join(media, 'escape.wav'))
    symlinkSync(join(media, 'drums.wav'), join(media, 'alias.wav'))
    const linkRoot = join(outside, 'root-link')
    symlinkSync(media, linkRoot)

    const sanitizePaths = [
      ['/var/audio/clip.wav', 'p'],
      ['https://cdn.x/song.mp3', 'p'],
      ['/srv/a..b.wav', 'p'],
      ['', 'p'],
      [null, 'p'],
      [42, 'p'],
      ['safe\x00bad', 'p'],
      ['safe\nbad', 'ch1'],
      ['safe\x7fbad', 'p'],
      ['-evil.wav', 'p'],
      ['../../etc/passwd', 'p'],
      ['C:\\a\\..\\b.wav', 'p'],
    ].map(([v, l]) => ({
      value: v,
      label: l,
      res: capture(() => audioRender.sanitizeAudioPath(v, l)),
    }))

    const channelIds = [
      'drums',
      'ch_1-a',
      '',
      'bad space',
      'x];amovie=/etc/passwd[y',
      'a'.repeat(65),
      123,
    ].map((v) => ({ value: v, res: capture(() => audioRender.assertSafeChannelId(v)) }))

    const formats = ['wav', 'mp3', 'flac', 'ogg', 123].map((v) => ({
      value: v,
      res: capture(() => audioRender.assertAllowedAudioFormat(v)),
    }))

    const sampleSession = {
      duration: 8,
      masterVolume: 0.75,
      channels: [
        {
          id: 'drums',
          clips: [{ audioUrl: '/tmp/drums.wav', startTime: 0, duration: 8, sourceOffset: 1.5 }],
          volume: 0.9,
        },
        {
          id: 'muted_ch',
          muted: true,
          clips: [{ audioUrl: '/tmp/muted.wav', startTime: 0, duration: 4 }],
        },
        {
          id: 'empty_ch',
          clips: [],
        },
        {
          id: 'lead',
          clips: [
            { audioUrl: '/tmp/lead-a.wav', startTime: 2, duration: 4 },
            { audioUrl: '/tmp/lead-b.wav', startTime: 5.25, duration: 3 },
          ],
          pan: 0.3,
          effects: [
            { kind: 'gain', params: { gain: 1.5 } },
            { kind: 'gain', params: { value: 0.8 } },
            { kind: 'gain', params: {} },
            { kind: 'lowpass', params: { frequency: 800 } },
            { kind: 'lowpass', params: { f: 500 } },
            { kind: 'highpass' },
            { kind: 'reverb' },
            { kind: 'reverb', params: { delays: '80', decays: '0.5' } },
            { kind: 'unknown_fx', params: { x: 1 } },
          ],
        },
      ],
    }

    const ffmpegCases = [
      {
        session: {
          duration: 4,
          channels: [{ id: 'a', clips: [{ audioUrl: '/tmp/a.wav', startTime: 0, duration: 4 }] }],
        },
        options: { format: 'mp3', sampleRate: 44100, channels: 2, bitrate: '192k' },
        outputPath: '/tmp/out.mp3',
      },
      {
        session: sampleSession,
        options: { format: 'wav', sampleRate: 48000, channels: 2 },
        outputPath: '/tmp/out.wav',
      },
      {
        session: { duration: 5, channels: [], masterVolume: 1 },
        options: { format: 'flac', sampleRate: 22050, channels: 1 },
        outputPath: '/tmp/silent.flac',
      },
      {
        session: {
          duration: 1,
          channels: [
            { id: 'ch1', clips: [{ audioUrl: 'https://cdn.x/a.mp3', startTime: 0, duration: 1 }] },
          ],
        },
        options: { format: 'mp3', sampleRate: 44100, channels: 2, allowRemoteSources: true },
        outputPath: '/tmp/remote.mp3',
      },
      {
        session: {
          duration: 1,
          channels: [{ id: 'bad;id', clips: [{ audioUrl: '/a.wav', startTime: 0, duration: 1 }] }],
        },
        options: { format: 'wav', sampleRate: 44100, channels: 2 },
        outputPath: '/tmp/out.wav',
      },
      {
        session: {
          duration: 1,
          channels: [
            {
              id: 'a',
              clips: [{ audioUrl: '/a.wav', startTime: 0, duration: 1 }],
              effects: [{ kind: 'gain', params: { gain: '1;evil' } }],
            },
          ],
        },
        options: { format: 'wav', sampleRate: 44100, channels: 2 },
        outputPath: '/tmp/out.wav',
      },
    ].map((c) => ({
      ...c,
      res: capture(() => audioRender.buildFfmpegArgs(c.session, c.options, c.outputPath)),
    }))

    const mediaPathCases = [
      ['drums.wav', media],
      ['loops/a.wav', media],
      ['alias.wav', media],
      ['drums.wav', linkRoot],
      [join(linkRoot, 'loops', 'a.wav'), linkRoot],
      ['escape.wav', media],
      [join(media, 'escape.wav'), media],
      ['http://169.254.169.254/latest', media],
      ['file:///etc/passwd', media],
      ['/etc/passwd', media],
      ['loops/../../etc/passwd', media],
      [media, media],
      ['nope.wav', media],
      ['', media],
    ].map(([src, root]) => ({
      src: normalizePath(src, media, outside, work),
      root: normalizePath(root, media, outside, work),
      res: normalizeDeep(
        capture(() => audioRender.resolveMediaSource(src, root, 'audioUrl')),
        media,
        outside,
        work,
      ),
    }))

    // renderAudio + job store + cancelRender + validation
    audioRender.setAudioJobStore(undefined)
    audioRender.resetJobStore()
    const mq = makeMockQueue()
    setQueueProvider(mq.provider)
    const job1 = await audioRender.renderAudio(sampleSession, { format: 'mp3' })
    const job2 = await audioRender.renderAudio(sampleSession, {
      format: 'flac',
      outputPath: join(work, 'custom.flac'),
      queueName: 'special-q',
    })
    const cancel1 = audioRender.cancelRender(job1.id)
    const cancel1Again = audioRender.cancelRender(job1.id)
    const cancelMissing = audioRender.cancelRender('missing-id')
    const status1 = audioRender.getRenderStatus(job1.id)
    const jobIdsCount = audioRender.listJobIds().length

    const renderErrors = [
      [null, {}],
      [{ duration: 1, channels: 'nope' }, {}],
      [{ duration: -1, channels: [] }, {}],
      [{ duration: 1, channels: [{ id: '', clips: [] }] }, {}],
      [{ duration: 1, channels: [{ id: 'a', clips: 'bad' }] }, {}],
      [
        {
          duration: 1,
          channels: [{ id: 'a', clips: [{ audioUrl: '/a.wav', startTime: -1, duration: 1 }] }],
        },
        {},
      ],
      [
        {
          duration: 1,
          channels: [{ id: 'a', clips: [{ audioUrl: '/a.wav', startTime: 0, duration: -2 }] }],
        },
        {},
      ],
      [sampleSession, { format: 'aac' }],
      [sampleSession, { outputPath: '/tmp/out\n.wav' }],
    ]
    const renderErrResults = []
    for (const [s, o] of renderErrors) {
      renderErrResults.push(await captureAsync(() => audioRender.renderAudio(s, o)))
    }

    // Queue failure rollback (with remove)
    setQueueProvider(makeMockQueue(true).provider)
    audioRender.resetJobStore()
    const failQueueErr = await captureAsync(() => audioRender.renderAudio(sampleSession))
    const idsAfterRollback = audioRender.listJobIds().length

    // Worker lifecycle cases
    audioRender.setAudioJobStore(undefined)
    const wq = makeMockQueue()
    setQueueProvider(wq.provider)
    const outOk = join(work, 'ok.wav')
    const jobOk = await audioRender.renderAudio(sampleSession, { format: 'wav', outputPath: outOk })
    const payloadOk = wq.sent.at(-1).body
    const childOk = makeAudioFakeChild()
    const pOk = audioRender.processAudioRenderJob(payloadOk, {
      spawn: (_bin, args) => {
        setImmediate(() => {
          writeFileSync(args.at(-1), 'rendered-audio')
          childOk.emit('close', 0)
        })
        return childOk
      },
    })
    const workerOk = await pOk
    const workerOkContent = readFileSync(outOk, 'utf8')

    // Worker non-zero exit
    const jobFail = await audioRender.renderAudio(sampleSession, {
      format: 'wav',
      outputPath: join(work, 'fail.wav'),
    })
    const payloadFail = wq.sent.at(-1).body
    const childFail = makeAudioFakeChild()
    const workerFail = await audioRender.processAudioRenderJob(payloadFail, {
      spawn: () => {
        setImmediate(() => childFail.emit('close', 2))
        return childFail
      },
    })

    // Worker pre-flight cancel
    const jobPre = await audioRender.renderAudio(sampleSession, {
      format: 'wav',
      outputPath: join(work, 'pre.wav'),
    })
    audioRender.cancelRender(jobPre.id)
    let preSpawned = false
    const workerPre = await audioRender.processAudioRenderJob(wq.sent.at(-1).body, {
      spawn: () => {
        preSpawned = true
        return makeAudioFakeChild()
      },
    })

    // Worker mid-flight cancel preserves existing output
    const midPath = join(work, 'mid.wav')
    writeFileSync(midPath, 'keep-me')
    const jobMid = await audioRender.renderAudio(sampleSession, {
      format: 'wav',
      outputPath: midPath,
    })
    const childMid = makeAudioFakeChild()
    const workerMid = await audioRender.processAudioRenderJob(wq.sent.at(-1).body, {
      spawn: (_b, args) => {
        writeFileSync(args.at(-1), 'discard-me')
        audioRender.cancelRender(jobMid.id)
        setImmediate(() => childMid.emit('close', 0))
        return childMid
      },
    })
    const midKept = readFileSync(midPath, 'utf8')

    // Worker ENOENT sync & async + publish failure
    const jobEnoent = await audioRender.renderAudio(sampleSession, {
      format: 'wav',
      outputPath: join(work, 'enoent.wav'),
    })
    const workerEnoentSync = await audioRender.processAudioRenderJob(wq.sent.at(-1).body, {
      ffmpegPath: '/opt/ffmpeg',
      spawn: () => {
        throw Object.assign(new Error('spawn /opt/ffmpeg ENOENT'), { code: 'ENOENT' })
      },
    })
    const jobEnoent2 = await audioRender.renderAudio(sampleSession, {
      format: 'wav',
      outputPath: join(work, 'enoent2.wav'),
    })
    const childE2 = makeAudioFakeChild()
    const workerEnoentAsync = await audioRender.processAudioRenderJob(wq.sent.at(-1).body, {
      ffmpegPath: 'ffmpeg',
      spawn: () => {
        setImmediate(() =>
          childE2.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' })),
        )
        return childE2
      },
    })
    const jobNoStage = await audioRender.renderAudio(sampleSession, {
      format: 'wav',
      outputPath: join(work, 'nostage.wav'),
    })
    const childNS = makeAudioFakeChild()
    const workerPublishFail = await audioRender.processAudioRenderJob(wq.sent.at(-1).body, {
      spawn: () => {
        setImmediate(() => childNS.emit('close', 0))
        return childNS
      },
    })

    // startAudioRenderWorker subscription + onJobComplete
    const subEvents = []
    const subOut = join(work, 'sub.wav')
    const stopSub = audioRender.startAudioRenderWorker({
      queueName: 'sub-q',
      spawn: (_b, args) => {
        const ch = makeAudioFakeChild()
        setImmediate(() => {
          writeFileSync(args.at(-1), 'sub-rendered')
          ch.emit('close', 0)
        })
        return ch
      },
      onJobComplete: (res) => subEvents.push(res),
    })
    await audioRender.renderAudio(sampleSession, {
      format: 'wav',
      outputPath: subOut,
      queueName: 'sub-q',
    })
    stopSub()
    const subContent = readFileSync(subOut, 'utf8')

    // resolveFfmpegPath & describeSpawnFailure
    const origEnv = process.env.FFMPEG_PATH
    delete process.env.FFMPEG_PATH
    const pathDefault = audioRender.resolveFfmpegPath()
    process.env.FFMPEG_PATH = '/env/ffmpeg'
    const pathEnv = audioRender.resolveFfmpegPath()
    const pathExplicit = audioRender.resolveFfmpegPath('/explicit/ffmpeg')
    if (origEnv === undefined) delete process.env.FFMPEG_PATH
    else process.env.FFMPEG_PATH = origEnv
    const descEnoent = audioRender.describeSpawnFailure(
      Object.assign(new Error('spawn'), { code: 'ENOENT' }),
      '/opt/ffmpeg',
    )
    const descOther = audioRender.describeSpawnFailure(new Error('permission denied'), 'ffmpeg')

    // Routes
    audioRender.setAudioJobStore(undefined)
    const rq = makeMockQueue()
    setQueueProvider(rq.provider)
    const routeCtorErrors = [
      capture(() => audioRender.createAudioRenderRoutes({ outputDir: '/srv/renders' })),
      capture(() => audioRender.createAudioRenderRoutes({ mediaRoot: media })),
    ]
    const routes = audioRender.createAudioRenderRoutes({
      mediaRoot: media,
      outputDir: '/srv/renders',
    })
    const routeResults = []
    const validSession = {
      duration: 4,
      channels: [{ id: 'a', clips: [{ audioUrl: 'loops/a.wav', startTime: 0, duration: 4 }] }],
    }
    const postCases = [
      { body: null },
      { body: { session: 'bad' } },
      { body: { session: { duration: 1, channels: 'bad' } } },
      { body: { session: validSession, options: 'bad' } },
      { body: { session: validSession, options: { format: 'hls' } } },
      { body: { session: validSession, options: { sampleRate: 'fast' } } },
      {
        body: {
          session: {
            duration: 4,
            channels: [{ id: 'a', volume: 'loud', clips: validSession.channels[0].clips }],
          },
        },
      },
      {
        body: {
          session: {
            duration: 1,
            channels: [{ id: 'a', clips: [{ audioUrl: 'escape.wav', startTime: 0, duration: 1 }] }],
          },
        },
      },
      {
        body: {
          session: validSession,
          options: {
            format: 'flac',
            outputPath: '../../evil.html',
            queueName: 'other',
            allowRemoteSources: true,
          },
        },
      },
    ]
    let createdId = null
    for (const req of postCases) {
      const res = makeRes()
      await routes.enqueue(req, res)
      if (res.status === 202) createdId = res.body.id
      routeResults.push({ status: res.status, body: res.body })
    }
    const statusMissing = makeRes()
    await routes.status({ params: {} }, statusMissing)
    const statusUnknown = makeRes()
    await routes.status({ params: { id: 'nope' } }, statusUnknown)
    const statusFound = makeRes()
    await routes.status({ params: { id: createdId } }, statusFound)
    const cancelMissingRes = makeRes()
    await routes.cancel({ params: {} }, cancelMissingRes)
    const cancelUnknownRes = makeRes()
    await routes.cancel({ params: { id: 'nope' } }, cancelUnknownRes)
    const cancelOkRes = makeRes()
    await routes.cancel({ params: { id: createdId } }, cancelOkRes)
    const cancelConflictRes = makeRes()
    await routes.cancel({ params: { id: createdId } }, cancelConflictRes)

    const validatorRoutes = audioRender.createAudioRenderRoutes({
      mediaRoot: media,
      outputDir: '/srv/renders',
      validate: () => {
        throw new Error('forbidden session')
      },
    })
    const validateRes = makeRes()
    await validatorRoutes.enqueue({ body: { session: validSession } }, validateRes)

    return normalizeDeep(
      {
        sanitizePaths,
        channelIds,
        formats,
        ffmpegCases,
        mediaPathCases,
        render: {
          job1Status: job1.status,
          job1Format: job1.format,
          job1Queue: job1.queueName,
          job1Options: job1.options,
          job2Output: job2.outputPath,
          job2Queue: job2.queueName,
          cancel1,
          cancel1Again,
          cancelMissing,
          status1Status: status1?.status,
          jobIdsCount,
          renderErrResults,
          failQueueErr,
          idsAfterRollback,
        },
        worker: {
          workerOk,
          workerOkContent,
          workerFail,
          workerPre,
          preSpawned,
          workerMid,
          midKept,
          workerEnoentSync,
          workerEnoentAsync,
          workerPublishFail,
          subEvents,
          subContent,
          pathDefault,
          pathEnv,
          pathExplicit,
          descEnoent,
          descOther,
        },
        routes: {
          routeCtorErrors,
          postResults: routeResults,
          statusMissing: { status: statusMissing.status, body: statusMissing.body },
          statusUnknown: { status: statusUnknown.status, body: statusUnknown.body },
          statusFound: { status: statusFound.status, body: statusFound.body },
          cancelMissing: { status: cancelMissingRes.status, body: cancelMissingRes.body },
          cancelUnknown: { status: cancelUnknownRes.status, body: cancelUnknownRes.body },
          cancelOk: { status: cancelOkRes.status, body: cancelOkRes.body },
          cancelConflict: { status: cancelConflictRes.status, body: cancelConflictRes.body },
          validateRes: { status: validateRes.status, body: validateRes.body },
        },
      },
      media,
      outside,
      work,
    )
  } finally {
    rmSync(media, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
}

async function runVideoRender() {
  const media = realpathSync(mkdtempSync(join(tmpdir(), 'vr-ref-media-')))
  const outside = realpathSync(mkdtempSync(join(tmpdir(), 'vr-ref-out-')))
  const work = realpathSync(mkdtempSync(join(tmpdir(), 'vr-ref-work-')))
  try {
    for (const f of ['x.mp4', 'clips/a.mp4']) {
      mkdirSync(dirname(join(media, f)), { recursive: true })
      writeFileSync(join(media, f), '')
    }
    writeFileSync(join(outside, 'secret.mp4'), '')
    symlinkSync(join(outside, 'secret.mp4'), join(media, 'escape.mp4'))
    symlinkSync(join(media, 'x.mp4'), join(media, 'alias.mp4'))
    const linkRoot = join(outside, 'root-link')
    symlinkSync(media, linkRoot)

    const safePaths = [
      '/uploads/clip.mp4',
      's3://bucket/key.mov',
      '/srv/a..b.mp4',
      '../../app/index.html',
      '-rf',
      '/tmp/a;rm -rf /',
      '/tmp/a b.mp4',
      '',
      '/' + 'a'.repeat(2048),
      123,
    ].map((v) => ({
      value: typeof v === 'string' && v.length > 40 ? '<LONG>' : v,
      res: capture(() => videoRender.assertSafePath(v, 'x')),
    }))

    const dims = [1920, 1921, 1920.5, 0, -2, 8194].map((v) => ({
      value: v,
      res: capture(() => videoRender.assertEvenDimension(v, 'dim')),
    }))

    const effects = [
      { id: 'a', kind: 'fade-in', start: 0, duration: 1 },
      { id: 'a', kind: 'fade-out', start: 4, duration: 1.5 },
      { id: 'a', kind: 'crossfade', start: 2, duration: 0.5 },
      {
        id: 'a',
        kind: 'crop',
        start: 0,
        duration: 1,
        params: { x: 10, y: 20, width: 1280, height: 720 },
      },
      { id: 'a', kind: 'crop', start: 0, duration: 1, params: { width: 640, height: 480 } },
      { id: 'a', kind: 'scale', start: 0, duration: 1, params: { width: 640, height: 480 } },
      { id: 'a', kind: 'volume', start: 0, duration: 1, params: { level: 0.5 } },
      { id: 'a', kind: 'evil-filter', start: 0, duration: 1 },
      { id: 'a', kind: 'volume', start: 0, duration: 1, params: { level: 9 } },
      { id: 'a', kind: 'crop', start: 0, duration: 1, params: { width: 1281, height: 720 } },
    ].map((e) => ({ effect: e, res: capture(() => videoRender.effectToFilter(e)) }))

    const baseTimeline = {
      duration: 10,
      resolution: { width: 1920, height: 1080 },
      fps: 30,
      tracks: [
        {
          id: 'v0',
          kind: 'video',
          clips: [
            { id: 'c0', source: '/uploads/intro.mp4', start: 0, duration: 5 },
            { id: 'c1', source: '/uploads/main.mp4', start: 5, duration: 5, sourceStart: 2 },
          ],
          effects: [{ id: 'fx0', kind: 'fade-in', start: 0, duration: 1 }],
        },
      ],
    }

    const argvCases = [
      {
        jobId: 'vrj_1',
        timeline: baseTimeline,
        options: { outputPath: '/tmp/out.mp4', format: 'mp4', codec: 'libx264' },
      },
      {
        jobId: 'vrj_2',
        timeline: {
          ...baseTimeline,
          tracks: [{ id: 'v0', kind: 'video', clips: baseTimeline.tracks[0].clips }],
        },
        options: {
          outputPath: '/tmp/out.webm',
          format: 'webm',
          codec: 'libvpx-vp9',
          crf: 18,
          fps: 60,
          resolution: { width: 1280, height: 720 },
          allowRemoteSources: true,
        },
      },
      {
        jobId: 'vrj_3',
        timeline: baseTimeline,
        options: { outputPath: '/tmp/out.mp4', format: 'mp4', codec: 'libx264', crf: 99 },
      },
      {
        jobId: 'vrj_4',
        timeline: baseTimeline,
        options: { outputPath: '/tmp/out.mp4', format: 'hls', codec: 'libx264' },
      },
      {
        jobId: 'vrj_5',
        timeline: baseTimeline,
        options: { outputPath: '/tmp/out.mp4', format: 'mp4', codec: 'copy' },
      },
      {
        jobId: 'vrj_6',
        timeline: { ...baseTimeline, fps: 300 },
        options: { outputPath: '/tmp/out.mp4', format: 'mp4', codec: 'libx264' },
      },
    ].map((msg) => ({ msg, res: capture(() => [...videoRender.buildFfmpegArgs(msg)]) }))

    const progressCases = [
      'frame=  60 fps= 30 time=00:00:02.00 bitrate=...',
      'time=00:00:01.00\ntime=00:00:02.50',
      'time=01:30:15.00',
      'no time here',
    ].map((chunk) => ({ chunk, sec: videoRender.parseFfmpegProgressSeconds(chunk) ?? null }))

    const origEnv = process.env.FFMPEG_PATH
    videoRender.setFfmpegBinaryPath(undefined)
    delete process.env.FFMPEG_PATH
    const binDefault = videoRender.getFfmpegBinaryPath()
    process.env.FFMPEG_PATH = '/env/bin/ffmpeg'
    const binEnv = videoRender.getFfmpegBinaryPath()
    videoRender.setFfmpegBinaryPath('/explicit/ffmpeg')
    const binExplicit = videoRender.getFfmpegBinaryPath()
    videoRender.setFfmpegBinaryPath(undefined)
    if (origEnv === undefined) delete process.env.FFMPEG_PATH
    else process.env.FFMPEG_PATH = origEnv
    const spawnErrEnoent = videoRender.toActionableSpawnError(
      Object.assign(new Error('spawn'), { code: 'ENOENT' }),
      '/bin/ffmpeg',
    ).message
    const spawnErrOther = videoRender.toActionableSpawnError(new Error('perm'), 'ffmpeg').message

    // renderVideo + status + cancel + duplicate
    videoRender.setJobStore(undefined)
    const mq = makeMockQueue()
    setQueueProvider(mq.provider)
    const j1 = await videoRender.renderVideo(baseTimeline, { outputPath: '/tmp/out.mp4' })
    const j2 = await videoRender.renderVideo(baseTimeline, {
      outputPath: '/tmp/out.webm',
      format: 'webm',
      jobId: 'vrj_explicit',
      queueName: 'custom-vq',
    })
    const dupErr = await captureAsync(() =>
      videoRender.renderVideo(baseTimeline, { outputPath: '/tmp/out.mp4', jobId: 'vrj_explicit' }),
    )
    const s1 = await videoRender.getRenderStatus(j1.jobId)
    const sUnknown = await videoRender.getRenderStatus('vrj_unknown')
    const sEmpty = await captureAsync(() => videoRender.getRenderStatus(''))
    const c1 = await videoRender.cancelRender(j1.jobId)
    const c1Again = await videoRender.cancelRender(j1.jobId)
    const cUnknown = await videoRender.cancelRender('vrj_unknown')

    // Worker lifecycle
    const store = videoRender.createMemoryJobStore()
    const out1 = join(work, 'v1.mp4')
    const wMsg = {
      jobId: 'vrj_w1',
      timeline: {
        duration: 4,
        resolution: { width: 1280, height: 720 },
        fps: 30,
        tracks: [
          {
            id: 'v0',
            kind: 'video',
            clips: [{ id: 'c0', source: '/uploads/x.mp4', start: 0, duration: 4 }],
          },
        ],
      },
      options: { outputPath: out1, format: 'mp4', codec: 'libx264' },
    }
    let capturedArgv = null
    const child1 = makeVideoFakeChild()
    const p1 = videoRender.processRenderJob(wMsg, {
      jobStore: store,
      ffmpegRunner: (argv) => {
        capturedArgv = [...argv]
        writeFileSync(argv.at(-1), 'vid-data')
        return child1
      },
    })
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    child1.stderrEmitter.emit('data', 'frame=60 time=00:00:02.00')
    await new Promise((r) => setImmediate(r))
    const midSnap = await store.get('vrj_w1')
    child1.emitClose(0)
    const wOk = await p1
    const out1Content = readFileSync(out1, 'utf8')

    // Non-zero exit
    const store2 = videoRender.createMemoryJobStore()
    const child2 = makeVideoFakeChild()
    const p2 = videoRender.processRenderJob(wMsg, { jobStore: store2, ffmpegRunner: () => child2 })
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    child2.emitClose(1)
    const wFail = await p2

    // Spawn error
    const store3 = videoRender.createMemoryJobStore()
    const child3 = makeVideoFakeChild()
    const p3 = videoRender.processRenderJob(wMsg, { jobStore: store3, ffmpegRunner: () => child3 })
    await new Promise((r) => setImmediate(r))
    await new Promise((r) => setImmediate(r))
    child3.emitError(new Error('ENOENT: missing'))
    const wSpawnErr = await p3

    // Pre-cancelled
    const store4 = videoRender.createMemoryJobStore()
    await store4.set('vrj_w1', { status: 'cancelled' })
    let preRan = false
    const wPre = await videoRender.processRenderJob(wMsg, {
      jobStore: store4,
      ffmpegRunner: () => {
        preRan = true
        return makeVideoFakeChild()
      },
    })

    // Bad argv fails fast
    const store5 = videoRender.createMemoryJobStore()
    const wBad = await videoRender.processRenderJob(
      { ...wMsg, options: { ...wMsg.options, outputPath: '/tmp/$(evil)' } },
      { jobStore: store5, ffmpegRunner: () => makeVideoFakeChild() },
    )

    // Handlers
    videoRender.setJobStore(undefined)
    const hq = makeMockQueue()
    setQueueProvider(hq.provider)
    const handlerCtorErrors = [
      capture(() => videoRender.createEnqueueRenderHandler({ outputDir: '/srv/renders' })),
      capture(() => videoRender.createEnqueueRenderHandler({ mediaRoot: media })),
    ]
    const enqueue = videoRender.createEnqueueRenderHandler({
      mediaRoot: media,
      outputDir: '/srv/renders',
    })
    const getStatus = videoRender.createGetRenderStatusHandler()
    const cancel = videoRender.createCancelRenderHandler()
    const handlerTimeline = {
      duration: 4,
      resolution: { width: 1280, height: 720 },
      fps: 30,
      tracks: [
        {
          id: 'v0',
          kind: 'video',
          clips: [{ id: 'c0', source: 'clips/a.mp4', start: 0, duration: 4 }],
        },
      ],
    }
    const postCases = [
      { body: null },
      { body: { options: {} } },
      { body: { timeline: handlerTimeline, options: 'bad' } },
      { body: { timeline: handlerTimeline, options: { format: 'hls' } } },
      { body: { timeline: handlerTimeline, options: { codec: 'evil' } } },
      {
        body: {
          timeline: {
            ...handlerTimeline,
            tracks: [
              {
                id: 'v0',
                kind: 'video',
                clips: [{ id: 'c0', source: 'escape.mp4', start: 0, duration: 4 }],
              },
            ],
          },
        },
      },
      {
        body: {
          video: handlerTimeline,
          options: {
            format: 'webm',
            outputPath: '../../evil.html',
            jobId: 'vrj_bad',
            queueName: 'bad',
            allowRemoteSources: true,
          },
        },
      },
    ]
    const hPosts = []
    let hJobId = null
    for (const req of postCases) {
      const res = makeRes()
      await enqueue(req, res)
      if (res.status === 202) hJobId = res.body.jobId
      hPosts.push({ status: res.status, body: res.body })
    }
    const hSent = hq.sent.at(-1)
    const hStatusMissing = makeRes()
    await getStatus({ params: {} }, hStatusMissing)
    const hStatusUnknown = makeRes()
    await getStatus({ params: { id: 'vrj_nope' } }, hStatusUnknown)
    const hStatusFound = makeRes()
    await getStatus({ params: { id: hJobId } }, hStatusFound)
    const hCancelMissing = makeRes()
    await cancel({ params: {} }, hCancelMissing)
    const hCancelUnknown = makeRes()
    await cancel({ params: { id: 'vrj_nope' } }, hCancelUnknown)
    const hCancelOk = makeRes()
    await cancel({ params: { id: hJobId } }, hCancelOk)

    return normalizeDeep(
      {
        safePaths,
        dims,
        effects,
        argvCases,
        progressCases,
        ffmpegConfig: { binDefault, binEnv, binExplicit, spawnErrEnoent, spawnErrOther },
        render: {
          j1,
          j2,
          sent1Codec: mq.sent[0].body.options.codec,
          sent2Codec: mq.sent[1].body.options.codec,
          dupErr,
          s1,
          sUnknown,
          sEmpty,
          c1,
          c1Again,
          cUnknown,
        },
        worker: {
          capturedArgv,
          midProgress: midSnap?.progress,
          wOk,
          out1Content,
          wFail,
          wSpawnErr,
          wPre,
          preRan,
          wBad,
        },
        handlers: {
          handlerCtorErrors,
          hPosts,
          hSentQueue: hSent?.queueName,
          hSentOutput: hSent?.body?.options?.outputPath,
          hSentSource: hSent?.body?.timeline?.tracks?.[0]?.clips?.[0]?.source,
          hSentAllowRemote: hSent?.body?.options?.allowRemoteSources ?? null,
          hStatusMissing: { status: hStatusMissing.status, body: hStatusMissing.body },
          hStatusUnknown: { status: hStatusUnknown.status, body: hStatusUnknown.body },
          hStatusFound: { status: hStatusFound.status, body: hStatusFound.body },
          hCancelMissing: { status: hCancelMissing.status, body: hCancelMissing.body },
          hCancelUnknown: { status: hCancelUnknown.status, body: hCancelUnknown.body },
          hCancelOk: { status: hCancelOk.status, body: hCancelOk.body },
        },
      },
      media,
      outside,
      work,
    )
  } finally {
    rmSync(media, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  }
}

const audio = await runAudioRender()
const video = await runVideoRender()
console.log(JSON.stringify({ audio, video }))
