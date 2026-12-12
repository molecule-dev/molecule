import { createHmac } from 'node:crypto'
import type http from 'node:http'

import { Controller, Get, Inject, InternalServerErrorException } from '@nestjs/common'
import type express from 'express'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { bond, unbond } from '@molecule/api-bond'
import { setProvider as setErrorTracker } from '@molecule/api-error-tracking'
import {
  setBodyParser,
  setJsonParserFactory,
  setUploadParserFactory,
  type StoredUpload,
  type UploadStorage,
} from '@molecule/api-middleware-body-parser'
import {
  jsonParserFactory,
  provider as bodyParser,
  uploadParserFactory,
} from '@molecule/api-middleware-body-parser-nestjs'
import { setCookieParser, setCookieParserFactory } from '@molecule/api-middleware-cookie-parser'
import { cookieParserFactory } from '@molecule/api-middleware-cookie-parser-nestjs'
import { setCors, setCorsFactory } from '@molecule/api-middleware-cors'
import { corsFactory } from '@molecule/api-middleware-cors-nestjs'
import {
  getProvider as getLifecycleProvider,
  registerReadinessCheck,
  registerShutdownHook,
  resetRegistrationsForTests,
} from '@molecule/api-process-lifecycle'
import { setProvider as setRealtimeProvider } from '@molecule/api-realtime'

import {
  classifyTaggedError,
  createResourceRouter,
  createServer,
  MOLECULE_BOND_REGISTRY,
  MOLECULE_LIFECYCLE_PROVIDER,
  MoleculeBondService,
  moleculeBondToken,
  registerServerCreatedHook,
} from '../index.js'

const COOKIE_SECRET = '0123456789abcdef0123456789abcdef'

function wireNestMiddleware(): void {
  setBodyParser(bodyParser)
  setJsonParserFactory(jsonParserFactory)
  setUploadParserFactory(uploadParserFactory)
  setCookieParser(cookieParserFactory(COOKIE_SECRET))
  setCookieParserFactory(cookieParserFactory)
  setCors(
    corsFactory({
      origin: ['https://app.example.test'],
      credentials: true,
      exposedHeaders: 'authorization, set-authorization',
    }),
  )
  setCorsFactory(corsFactory)
}

class NativeNestController {
  constructor(
    private readonly bonds: MoleculeBondService,
    private readonly greeting: { label: string },
  ) {}

  hello(): { di: string; bonded: boolean } {
    return {
      di: this.greeting.label,
      bonded: this.bonds.isBonded('greeting'),
    }
  }

  controllerBoom(): never {
    throw new InternalServerErrorException('Database credentials leaked in Nest controller')
  }
}

Controller('nest-native')(NativeNestController)
Inject(MoleculeBondService)(NativeNestController, undefined, 0)
Inject(moleculeBondToken('greeting'))(NativeNestController, undefined, 1)
Get('hello')(
  NativeNestController.prototype,
  'hello',
  Object.getOwnPropertyDescriptor(NativeNestController.prototype, 'hello')!,
)
Get('boom')(
  NativeNestController.prototype,
  'controllerBoom',
  Object.getOwnPropertyDescriptor(NativeNestController.prototype, 'controllerBoom')!,
)

afterEach(() => {
  resetRegistrationsForTests()
  unbond('greeting')
})

describe('@molecule/api-server-default-nestjs', () => {
  it('serves NestJS DI MoleculeModule, health/readiness probes, security headers, CORS, signed cookies, JSON/form/raw/multipart bodies, streaming, and sanitized errors', async () => {
    const captured: unknown[] = []
    setErrorTracker({
      init: () => {},
      captureException: (error) => {
        captured.push(error)
        return 'evt-1'
      },
      captureMessage: () => 'msg-1',
      setUser: () => {},
      setContext: () => {},
      setTag: () => {},
      setTags: () => {},
      setExtra: () => {},
      addBreadcrumb: () => {},
      withScope: (fn) =>
        fn({
          setTag: () => {},
          setExtra: () => {},
          setContext: () => {},
          setUser: () => {},
          setLevel: () => {},
          addBreadcrumb: () => {},
        }),
      startSpan: () => ({ end: () => {}, setAttribute: () => {}, setStatus: () => {} }),
      flush: async () => true,
      close: async () => true,
    })

    let attachedServer: http.Server | null = null
    let realtimeAttachedServer: http.Server | null = null
    registerServerCreatedHook((server) => {
      attachedServer = server as http.Server
    })
    setRealtimeProvider({
      createRoom: async () => ({ id: 'r1', name: 'room', clients: [] }),
      joinRoom: async () => {},
      leaveRoom: async () => {},
      broadcast: async () => {},
      sendTo: async () => {},
      onMessage: () => {},
      onConnection: () => {},
      onDisconnection: () => {},
      getRoom: async () => null,
      getRooms: async () => [],
      close: async () => {},
      attachHttpServer: (server: http.Server) => {
        realtimeAttachedServer = server
      },
    } as Parameters<typeof setRealtimeProvider>[0])

    const uploadedFiles = new Map<string, string>()
    const uploadStorage: UploadStorage<StoredUpload> = {
      upload: (_field, stream) => {
        const id = `u-${uploadedFiles.size + 1}`
        const chunks: Buffer[] = []
        const uploadPromise = new Promise<void>((resolve, reject) => {
          stream.on('data', (chunk: Buffer) => chunks.push(chunk))
          stream.on('end', () => {
            uploadedFiles.set(id, Buffer.concat(chunks).toString('utf8'))
            resolve()
          })
          stream.on('error', reject)
        })
        return { id, uploadPromise }
      },
      abortUpload: () => {},
      deleteFile: async (id) => {
        uploadedFiles.delete(id)
      },
    }

    const app = await createServer({
      production: true,
      bonds: ['greeting'],
      controllers: [NativeNestController],
      setup: () => {
        wireNestMiddleware()
        bond('greeting', { label: 'hello-from-molecule-di' })
      },
      beforeBodyParser: async (nestApp) => {
        const expressInstance = nestApp.getHttpAdapter().getInstance() as express.Express
        expressInstance.post('/webhooks/raw', async (req, res) => {
          const chunks: Buffer[] = []
          for await (const chunk of req) {
            chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
          }
          res.json({ raw: Buffer.concat(chunks).toString('utf8') })
        })
      },
      mount(router) {
        const sub = createResourceRouter()
        sub.get('/:id', (req, res) => {
          res.json({ id: req.params.id, tag: req.query.tag })
        })
        router.route('/items', sub)

        router.post('/echo', (req, res) => {
          res.status(201).json({ body: req.body, rawBody: req.rawBody ?? null })
        })
        router.post(
          '/upload',
          uploadParserFactory({ field: 'doc', storage: () => uploadStorage }),
          (req, res) => {
            res.status(201).json({ fields: req.body, files: Array.from(uploadedFiles.entries()) })
          },
        )
        router.get('/signed-cookie', (_req, res) => {
          res.cookie('nestjs-proof', 'molecule', {
            signed: true,
            httpOnly: true,
            sameSite: 'lax',
          })
          res.status(204).end()
        })
        router.get('/read-signed-cookie', (req, res) => {
          res.json(req.signedCookies)
        })
        router.get('/stream', (_req, res) => {
          res.setHeader('content-type', 'text/event-stream')
          res.write('data: first\n\n')
          res.write('data: second\n\n')
          res.end()
        })
        router.get('/unauthorized', (_req, _res, next) => next('Unauthorized.'))
        router.get('/tagged-503', (_req, _res, next) => {
          const err = Object.assign(new Error('Stripe key missing'), {
            statusCode: 503,
            errorKey: 'config.notConfigured',
          })
          next(err)
        })
        router.get('/boom', (_req, res, next) => {
          res.setHeader('authorization', 'Bearer leak-me-not')
          res.cookie('session', 'leak-me-not', { httpOnly: true })
          next(new Error('Sensitive DB query failed'))
        })
      },
    })

    try {
      // NestJS DI container exposes MoleculeBondService, bond registry, lifecycle provider, and bond tokens
      const bondService = app.get(MoleculeBondService)
      expect(bondService.isBonded('greeting')).toBe(true)
      expect(app.get(MOLECULE_BOND_REGISTRY)).toBe(bondService.registry)
      expect(app.get(moleculeBondToken('greeting'))).toEqual({ label: 'hello-from-molecule-di' })
      const lifecycleFromDi = app.get(MOLECULE_LIFECYCLE_PROVIDER)
      expect(lifecycleFromDi).toBe(getLifecycleProvider())

      // Before listen: lifecycle reports starting (not ready yet)
      expect((await lifecycleFromDi.isReady()).ready).toBe(false)

      await app.listen(0, '127.0.0.1')
      const httpServer = app.getHttpServer() as http.Server
      const addressInfo = httpServer.address()
      const port = typeof addressInfo === 'object' && addressInfo ? addressInfo.port : 0
      const address = `http://127.0.0.1:${port}`

      expect(attachedServer).toBe(httpServer)
      expect(realtimeAttachedServer).toBe(httpServer)
      expect(httpServer.keepAliveTimeout).toBe(65_000)
      expect(httpServer.headersTimeout).toBe(66_000)

      // Native NestJS controller wired with MoleculeModule DI
      const nativeRes = await fetch(`${address}/nest-native/hello`)
      expect(nativeRes.status).toBe(200)
      expect(await nativeRes.json()).toEqual({ di: 'hello-from-molecule-di', bonded: true })
      expect(nativeRes.headers.get('x-frame-options')).toBe('DENY')

      // Live + Ready after listen
      const health = await fetch(`${address}/health`)
      expect(health.status).toBe(200)
      expect((await health.json()).status).toBe('ok')
      expect(health.headers.get('x-frame-options')).toBe('DENY')
      expect(health.headers.get('x-content-type-options')).toBe('nosniff')
      expect(health.headers.get('strict-transport-security')).toContain('max-age=31536000')

      const live = await fetch(`${address}/health/live`)
      expect(live.status).toBe(200)
      expect(live.headers.get('cache-control')).toBe('no-store')
      expect((await live.json()).status).toBe('live')

      const ready = await fetch(`${address}/health/ready`)
      expect(ready.status).toBe(200)
      expect((await ready.json()).status).toBe('ready')

      // CORS preflight + denial
      const preflight = await fetch(`${address}/api/echo`, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://app.example.test',
          'access-control-request-method': 'POST',
          'access-control-request-headers': 'authorization,content-type',
        },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get('access-control-allow-origin')).toBe('https://app.example.test')
      expect(preflight.headers.get('access-control-allow-credentials')).toBe('true')

      const denied = await fetch(`${address}/api/echo`, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://untrusted.example.test',
          'access-control-request-method': 'POST',
        },
      })
      expect(denied.headers.get('access-control-allow-origin')).toBeNull()

      // Sub-router + repeated query params
      const itemRes = await fetch(`${address}/api/items/abc?tag=one&tag=two`)
      expect(itemRes.status).toBe(200)
      expect(await itemRes.json()).toEqual({ id: 'abc', tag: ['one', 'two'] })

      // JSON + rawBody
      const jsonRes = await fetch(`${address}/api/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"hello":"nestjs"}',
      })
      expect(jsonRes.status).toBe(201)
      expect(await jsonRes.json()).toEqual({
        body: { hello: 'nestjs' },
        rawBody: '{"hello":"nestjs"}',
      })

      // Malformed JSON -> 400 tagged error
      const badJsonRes = await fetch(`${address}/api/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"broken":',
      })
      expect(badJsonRes.status).toBe(400)
      expect((await badJsonRes.json()).errorKey).toBe('middleware.error.badRequest')

      // URL-encoded body
      const formRes = await fetch(`${address}/api/echo`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: 'name=Ada&active=true',
      })
      expect(formRes.status).toBe(201)
      expect((await formRes.json()).body).toEqual({ name: 'Ada', active: true })

      // Raw webhook via beforeBodyParser
      const rawRes = await fetch(`${address}/webhooks/raw`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{"raw":"preserved"}',
      })
      expect(rawRes.status).toBe(200)
      expect(await rawRes.json()).toEqual({ raw: '{"raw":"preserved"}' })

      // Multipart upload
      const form = new FormData()
      form.append('note', 'nestjs-upload')
      form.append('doc', new Blob(['hello-multipart'], { type: 'text/plain' }), 'hello.txt')
      const uploadRes = await fetch(`${address}/api/upload`, { method: 'POST', body: form })
      expect(uploadRes.status).toBe(201)
      expect(await uploadRes.json()).toEqual({
        fields: { note: 'nestjs-upload' },
        files: [['u-1', 'hello-multipart']],
      })

      // Express-compatible signed cookies
      const signed = await fetch(`${address}/api/signed-cookie`)
      expect(signed.status).toBe(204)
      const cookiePair = signed.headers.getSetCookie()[0].split(';')[0]
      const mac = createHmac('sha256', COOKIE_SECRET)
        .update('molecule')
        .digest('base64')
        .slice(0, -1)
      expect(cookiePair).toBe(`nestjs-proof=${encodeURIComponent(`s:molecule.${mac}`)}`)

      const readCookie = await fetch(`${address}/api/read-signed-cookie`, {
        headers: { cookie: cookiePair },
      })
      expect(await readCookie.json()).toEqual({ 'nestjs-proof': 'molecule' })

      const badCookie = await fetch(`${address}/api/read-signed-cookie`, {
        headers: { cookie: `${cookiePair}z` },
      })
      expect(await badCookie.json()).toEqual({ 'nestjs-proof': false })

      // Streaming response
      const streamRes = await fetch(`${address}/api/stream`)
      expect(streamRes.status).toBe(200)
      expect(streamRes.headers.get('content-type')).toContain('text/event-stream')
      expect(await streamRes.text()).toBe('data: first\n\ndata: second\n\n')

      // Error handling & sanitization (Molecule routes + NestJS controller ExceptionFilter)
      const unauth = await fetch(`${address}/api/unauthorized`)
      expect(unauth.status).toBe(401)
      expect(await unauth.text()).toBe('Unauthorized.')

      const tagged = await fetch(`${address}/api/tagged-503`)
      expect(tagged.status).toBe(503)
      expect(await tagged.json()).toEqual({
        error: 'Stripe key missing',
        errorKey: 'config.notConfigured',
      })
      expect(captured).toHaveLength(0)

      const boom = await fetch(`${address}/api/boom`)
      expect(boom.status).toBe(500)
      expect(await boom.text()).toBe('{"error":"Internal Server Error"}')
      expect(boom.headers.get('authorization')).toBeNull()
      expect(boom.headers.getSetCookie()).toEqual([])
      expect(captured).toHaveLength(1)

      const nativeBoom = await fetch(`${address}/nest-native/boom`)
      expect(nativeBoom.status).toBe(500)
      expect(await nativeBoom.text()).toBe('{"error":"Internal Server Error"}')
      expect(captured).toHaveLength(2)

      // 404 keeps security headers and never exposes internal paths
      const missing = await fetch(`${address}/does-not-exist`)
      expect(missing.status).toBe(404)
      expect(missing.headers.get('x-frame-options')).toBe('DENY')

      // Readiness check failure + draining transitions
      const removeCheck = registerReadinessCheck({ name: 'db', check: () => false })
      const failedReady = await fetch(`${address}/health/ready`)
      expect(failedReady.status).toBe(503)
      removeCheck()

      const shutdownOrder: string[] = []
      registerShutdownHook({
        name: 'second',
        order: 20,
        run: () => {
          shutdownOrder.push('second')
        },
      })
      registerShutdownHook({
        name: 'first',
        order: 10,
        run: () => {
          shutdownOrder.push('first')
        },
      })

      getLifecycleProvider().startDraining('SIGTERM')
      const drainingReady = await fetch(`${address}/health/ready`)
      expect(drainingReady.status).toBe(503)
      expect((await drainingReady.json()).status).toBe('draining')
      const drainingLive = await fetch(`${address}/health/live`)
      expect(drainingLive.status).toBe(200)

      const shutdownReport = await getLifecycleProvider().runShutdownHooks('SIGTERM')
      expect(shutdownReport.state).toBe('stopped')
      expect(shutdownOrder).toEqual(['first', 'second'])
    } finally {
      await app.close()
    }
  })

  it('classifies tagged errors strictly and ignores arbitrary library statusCode errors', () => {
    expect(
      classifyTaggedError({ statusCode: 404, errorKey: 'user.notFound', message: 'Missing' }),
    ).toEqual({
      statusCode: 404,
      errorKey: 'user.notFound',
      message: 'Missing',
    })
    expect(
      classifyTaggedError({ statusCode: 500, message: 'AWS error without errorKey' }),
    ).toBeNull()
    expect(classifyTaggedError({ type: 'entity.too.large' })?.statusCode).toBe(413)
    expect(classifyTaggedError(new Error('plain'))).toBeNull()
  })

  it('fails fast if NestJS middleware bonds are not wired', async () => {
    unbond('middleware:body-parser')
    const exitSpy = vi.fn()
    await expect(
      createServer({
        lifecycle: { disabled: true, exit: exitSpy },
        mount: () => {},
      }),
    ).rejects.toThrow(
      'Wire the NestJS body parser, cookie parser, and CORS bonds before creating the server.',
    )
  })
})
