/**
 * Genuine offline multi-actor SaaS tenant composition integration test.
 *
 * Wires real Molecule packages together with zero external network calls:
 * - `@molecule/api-database` + `@molecule/api-database-sqlite` (in-memory SQLite)
 * - `@molecule/api-resource-workspace` (verified membership, invite, removal)
 * - `@molecule/api-billing-routes` (workspace-scoped `resolveStatus` + membership gate)
 * - `@molecule/api-payments-capture` (`autoCompleteCheckout: false`: pending, declined,
 *   tampered signature, signed upgrade, duplicate idempotency, out-of-order stale webhook)
 * - `@molecule/api-uploads` + `@molecule/api-middleware-body-parser-express` (bounded
 *   memory uploads, MIME/size/content validation, tenant ownership, `sendUpload`)
 * - `@molecule/api-queue` + `@molecule/api-queue-memory` (persistent job status, retry,
 *   idempotent output)
 * - `@molecule/api-realtime-sse` (membership-aware join guard, tenant-only broadcast,
 *   immediate stream + reconnect revocation on member removal)
 *
 * @module
 */

import { readFileSync } from 'node:fs'
import http, { type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'

import express, { type Express, type Request, type Response } from 'express'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { unbond } from '@molecule/api-bond'
import {
  create as dbCreate,
  type DatabasePool,
  findById,
  findMany,
  findOne,
  setPool,
  setStore,
  updateMany,
} from '@molecule/api-database'
import { createPool, createStore, translateDdlToSqlite } from '@molecule/api-database-sqlite'
import { setUploadParserFactory } from '@molecule/api-middleware-body-parser'
import { uploadParserFactory } from '@molecule/api-middleware-body-parser-express'
import {
  createPaymentsCaptureProvider,
  PaymentsCaptureLedger,
  type PaymentsCaptureProvider,
} from '@molecule/api-payments-capture'
import { queue, type QueueProvider, setProvider as setQueueProvider } from '@molecule/api-queue'
import { createProvider as createMemoryQueueProvider } from '@molecule/api-queue-memory'
import {
  createProvider as createSseProvider,
  type SseRealtimeProvider,
} from '@molecule/api-realtime-sse'
import {
  acceptInvite,
  createWorkspace,
  getMembership,
  inviteMember,
  removeMember,
} from '@molecule/api-resource-workspace'
import { getUploads, receiveUploads, sendUpload } from '@molecule/api-uploads'

import { createBillingRoutes, defineTiers } from '../index.js'

const HERE = dirname(fileURLToPath(import.meta.url))
const WORKSPACES_SQL = readFileSync(
  join(
    HERE,
    '..',
    '..',
    '..',
    '..',
    'resources',
    'workspace',
    'src',
    '__setup__',
    'workspaces.sql',
  ),
  'utf8',
)

const SAAS_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS "users" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "email" TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS "workspace_subscriptions" (
  "workspaceId" TEXT PRIMARY KEY NOT NULL,
  "planKey" TEXT NOT NULL DEFAULT 'free',
  "subscriptionId" TEXT,
  "status" TEXT NOT NULL DEFAULT 'free',
  "lastEventCreated" INTEGER NOT NULL DEFAULT 0,
  "updatedAt" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "webhook_events" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "eventType" TEXT NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "created" INTEGER NOT NULL,
  "processedAt" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "workspace_uploads" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "uploadedBy" TEXT NOT NULL,
  "filename" TEXT NOT NULL,
  "mimetype" TEXT NOT NULL,
  "size" INTEGER NOT NULL,
  "content" TEXT NOT NULL,
  "createdAt" TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS "export_jobs" (
  "id" TEXT PRIMARY KEY NOT NULL,
  "workspaceId" TEXT NOT NULL,
  "requestedBy" TEXT NOT NULL,
  "idempotencyKey" TEXT NOT NULL,
  "status" TEXT NOT NULL,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "artifactContent" TEXT,
  "updatedAt" TEXT NOT NULL,
  UNIQUE("workspaceId", "idempotencyKey")
);
`

interface WorkspaceSubscriptionRow {
  workspaceId: string
  planKey: string
  subscriptionId: string | null
  status: string
  lastEventCreated: number
  updatedAt: string
}

interface WorkspaceUploadRow {
  id: string
  workspaceId: string
  uploadedBy: string
  filename: string
  mimetype: string
  size: number
  content: string
  createdAt: string
}

interface ExportJobRow {
  id: string
  workspaceId: string
  requestedBy: string
  idempotencyKey: string
  status: string
  attempts: number
  artifactContent: string | null
  updatedAt: string
}

interface HttpCallResult<T = unknown> {
  status: number
  headers: http.IncomingHttpHeaders
  rawBody: string
  body: T
}

interface ParsedSseEvent {
  event: string
  data: unknown
}

interface SseClientHandle {
  events: ParsedSseEvent[]
  closed: boolean
  waitForEvent: (
    predicate: (evt: ParsedSseEvent) => boolean,
    timeoutMs?: number,
  ) => Promise<ParsedSseEvent>
  waitForClose: (timeoutMs?: number) => Promise<void>
  close: () => void
}

async function applySqlStatements(pool: DatabasePool, sqlText: string): Promise<void> {
  const translated = translateDdlToSqlite(sqlText)
  const statements = translated
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
  for (const stmt of statements) {
    await pool.query(stmt)
  }
}

async function httpRequest<T = unknown>(
  port: number,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  options: {
    headers?: Record<string, string>
    rawBody?: string | Buffer
    json?: unknown
  } = {},
): Promise<HttpCallResult<T>> {
  const payload =
    options.rawBody !== undefined
      ? options.rawBody
      : options.json !== undefined
        ? JSON.stringify(options.json)
        : undefined
  const headers: Record<string, string> = { ...(options.headers ?? {}) }
  if (payload !== undefined) {
    if (!headers['content-type']) headers['content-type'] = 'application/json'
    headers['content-length'] = Buffer.byteLength(payload).toString()
  }

  return await new Promise<HttpCallResult<T>>((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => chunks.push(chunk))
      res.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        let body: unknown = rawBody
        if (rawBody && String(res.headers['content-type'] ?? '').includes('application/json')) {
          body = JSON.parse(rawBody)
        }
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          rawBody,
          body: body as T,
        })
      })
    })
    req.on('error', reject)
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

function buildMultipartUpload(
  field: string,
  filename: string,
  contentType: string,
  content: Buffer | string,
): { contentTypeHeader: string; body: Buffer } {
  const boundary = '----MoleculeSaasTestBoundary987654'
  const headerPart = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${field}"; filename="${filename}"\r\n` +
      `Content-Type: ${contentType}\r\n\r\n`,
    'utf8',
  )
  const payload = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
  const footerPart = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  return {
    contentTypeHeader: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat([headerPart, payload, footerPart]),
  }
}

function openSseClient(port: number, path: string): SseClientHandle {
  const events: ParsedSseEvent[] = []
  const eventWaiters: Array<() => void> = []
  const closeWaiters: Array<() => void> = []
  let closed = false
  let buffer = ''
  let activeRes: IncomingMessage | undefined

  const notifyEvents = (): void => {
    for (const fn of eventWaiters.splice(0)) fn()
  }
  const markClosed = (): void => {
    if (closed) return
    closed = true
    for (const fn of closeWaiters.splice(0)) fn()
  }

  const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
    activeRes = res
    res.setEncoding('utf8')
    res.on('data', (chunk: string) => {
      buffer += chunk
      let boundaryIdx = buffer.indexOf('\n\n')
      while (boundaryIdx !== -1) {
        const frame = buffer.slice(0, boundaryIdx)
        buffer = buffer.slice(boundaryIdx + 2)
        boundaryIdx = buffer.indexOf('\n\n')

        let eventName = 'message'
        let dataLine = ''
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) eventName = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLine += line.slice(5).trim()
        }
        if (dataLine) {
          let parsed: unknown = dataLine
          try {
            parsed = JSON.parse(dataLine)
          } catch (_error) {
            // Leave raw data when non-JSON
          }
          events.push({ event: eventName, data: parsed })
          notifyEvents()
        }
      }
    })
    res.on('end', markClosed)
    res.on('close', markClosed)
  })
  req.on('error', markClosed)

  const waitForEvent = (
    predicate: (evt: ParsedSseEvent) => boolean,
    timeoutMs = 3_000,
  ): Promise<ParsedSseEvent> => {
    const existing = events.find(predicate)
    if (existing) return Promise.resolve(existing)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(
          new Error(
            `Timed out waiting for SSE event; received: ${JSON.stringify(events.map((e) => e.event))}`,
          ),
        )
      }, timeoutMs)
      const check = (): void => {
        const match = events.find(predicate)
        if (match) {
          clearTimeout(timer)
          resolve(match)
        } else {
          eventWaiters.push(check)
        }
      }
      eventWaiters.push(check)
    })
  }

  const waitForClose = (timeoutMs = 3_000): Promise<void> => {
    if (closed) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('Timed out waiting for SSE close')),
        timeoutMs,
      )
      closeWaiters.push(() => {
        clearTimeout(timer)
        resolve()
      })
    })
  }

  return {
    events,
    get closed() {
      return closed
    },
    waitForEvent,
    waitForClose,
    close: () => {
      req.destroy()
      activeRes?.destroy()
      markClosed()
    },
  }
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((r) => setTimeout(r, 15))
  }
  throw new Error('Timed out waiting for condition')
}

describe('offline multi-actor SaaS tenant composition', () => {
  let pool: DatabasePool
  let queueProvider: QueueProvider
  let sseProvider: SseRealtimeProvider
  let payments: PaymentsCaptureProvider
  let server: http.Server
  let port: number
  let unsubscribeWorker: (() => void) | undefined
  const openSseClients: SseClientHandle[] = []

  const tiers = defineTiers([
    {
      id: 'free',
      name: 'Free',
      features: ['Basic uploads'],
      priceMonthly: 0,
      limits: { exports: false },
    },
    {
      id: 'pro_monthly',
      name: 'Pro Monthly',
      features: ['Background exports', 'Live notifications'],
      priceMonthly: 2900,
      stripePriceId: 'price_pro_monthly',
      limits: { exports: true },
    },
  ])

  const priceToPlanKey: Record<string, string> = {
    price_pro_monthly: 'pro_monthly',
  }

  beforeEach(async () => {
    pool = createPool({ path: ':memory:' })
    setPool(pool)
    setStore(createStore(pool))
    await applySqlStatements(pool, WORKSPACES_SQL)
    await applySqlStatements(pool, SAAS_TABLES_SQL)

    setUploadParserFactory(uploadParserFactory)

    queueProvider = createMemoryQueueProvider({
      handlerFailureRedeliveryDelaySeconds: 0.02,
      redeliveryDelaySeconds: 0,
      maxReceiveCount: 3,
    })
    setQueueProvider(queueProvider)

    payments = createPaymentsCaptureProvider({
      autoCompleteCheckout: false,
      ledger: new PaymentsCaptureLedger(),
      catalog: {
        price_pro_monthly: {
          productId: 'prod_pro',
          unitAmount: 2900,
          currency: 'usd',
          interval: 'month',
        },
      },
    })

    const app: Express = express()

    // Capture raw body for HMAC webhook verification before express.json parses JSON routes
    app.post(
      '/api/webhooks/payments',
      express.raw({ type: 'application/json' }),
      async (req: Request, res: Response) => {
        const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : ''
        const verified = await payments.handleWebhookEvent!({
          rawBody,
          headers: req.headers,
        })
        if (!verified) {
          res.status(400).json({ error: 'Invalid webhook signature' })
          return
        }

        const parsed = JSON.parse(rawBody) as {
          id?: string
          type?: string
          created?: number
          data?: { object?: { id?: string; metadata?: { userId?: string } } }
        }
        const eventId = parsed.id ?? ''
        const created = typeof parsed.created === 'number' ? parsed.created : 0
        const workspaceId = parsed.data?.object?.metadata?.userId
        if (!eventId || !workspaceId) {
          res.status(400).json({ error: 'Missing event metadata' })
          return
        }

        // Durable idempotency check by webhook event ID
        const alreadyProcessed = await findById('webhook_events', eventId)
        if (alreadyProcessed) {
          res.status(200).json({ received: true, duplicate: true })
          return
        }

        const existingSub = await findOne<WorkspaceSubscriptionRow>('workspace_subscriptions', [
          { field: 'workspaceId', operator: '=', value: workspaceId },
        ])

        // Reject out-of-order stale events so an older failure/cancel never regresses a newer renewal
        if (existingSub && created < existingSub.lastEventCreated) {
          await dbCreate('webhook_events', {
            id: eventId,
            eventType: verified.type,
            workspaceId,
            created,
            processedAt: new Date().toISOString(),
          })
          res.status(200).json({ received: true, ignored: 'stale' })
          return
        }

        const now = new Date().toISOString()
        const isActive = Boolean(verified.subscription?.isActive)
        const mappedPlan =
          isActive && verified.subscription?.priceId
            ? (priceToPlanKey[verified.subscription.priceId] ?? 'free')
            : 'free'
        const status = verified.subscription?.status ?? 'free'

        if (existingSub) {
          await updateMany(
            'workspace_subscriptions',
            [{ field: 'workspaceId', operator: '=', value: workspaceId }],
            {
              planKey: mappedPlan,
              subscriptionId: parsed.data?.object?.id ?? existingSub.subscriptionId,
              status,
              lastEventCreated: created,
              updatedAt: now,
            },
          )
        } else {
          await dbCreate('workspace_subscriptions', {
            workspaceId,
            planKey: mappedPlan,
            subscriptionId: parsed.data?.object?.id ?? null,
            status,
            lastEventCreated: created,
            updatedAt: now,
          })
        }

        await dbCreate('webhook_events', {
          id: eventId,
          eventType: verified.type,
          workspaceId,
          created,
          processedAt: now,
        })

        res.status(200).json({ received: true, workspaceId, planKey: mappedPlan })
      },
    )

    app.use(express.json())

    // Simulated session authentication from x-user-id header
    app.use((req, res, next) => {
      const actor = req.header('x-user-id')
      if (actor) {
        ;(res.locals as { session?: { userId: string } }).session = { userId: actor }
      }
      next()
    })

    // Verified workspace membership middleware for all tenant-scoped routes
    const requireWorkspaceMember = async (
      req: Request,
      res: Response,
      next: express.NextFunction,
    ): Promise<void> => {
      const userId = (res.locals as { session?: { userId?: string } }).session?.userId
      if (!userId) {
        res.status(401).json({ error: 'Authentication required' })
        return
      }
      const workspaceId = String(req.params.workspaceId ?? '')
      const membership = await getMembership(workspaceId, userId)
      if (!membership) {
        res.status(403).json({ error: 'Not a member of this workspace' })
        return
      }
      ;(res.locals as { workspaceId?: string; workspaceRole?: string }).workspaceId = workspaceId
      ;(res.locals as { workspaceId?: string; workspaceRole?: string }).workspaceRole =
        membership.role
      next()
    }

    // Tenant-scoped billing routes
    app.use(
      '/api/workspaces/:workspaceId/billing',
      requireWorkspaceMember,
      createBillingRoutes({
        tiers,
        provider: payments,
        // Scope checkout subject to the verified workspace rather than the individual user
        resolveUserId: (_req, res) =>
          (res as { locals?: { workspaceId?: string } }).locals?.workspaceId ?? null,
        resolveStatus: async (workspaceId) => {
          const row = await findOne<WorkspaceSubscriptionRow>('workspace_subscriptions', [
            { field: 'workspaceId', operator: '=', value: workspaceId },
          ])
          const planKey = row?.planKey ?? 'free'
          const tier = tiers.getTierById(planKey) ?? tiers.getPricingTiers()[0]
          return {
            planKey: tier.id,
            category: tier.id === 'free' ? 'free' : 'pro',
            name: tier.name,
            limits: tier.limits ?? {},
            isFree: tier.id === 'free',
          }
        },
      }),
    )

    // Tenant-scoped bounded upload with MIME + content validation
    app.post(
      '/api/workspaces/:workspaceId/uploads',
      requireWorkspaceMember,
      receiveUploads({
        field: 'file',
        storage: 'memory',
        maxFileBytes: 2048,
        types: ['text/plain', 'application/json'],
      }),
      async (req: Request, res: Response) => {
        const workspaceId = String(req.params.workspaceId)
        const userId = (res.locals as { session?: { userId: string } }).session!.userId
        const [uploaded] = getUploads(req, 'file')
        if (!uploaded?.buffer) {
          res.status(400).json({ error: 'File required' })
          return
        }
        const text = uploaded.buffer.toString('utf8')
        // Content-level check: reject disguised active markup inside text/plain
        if (/<\s*(?:script|html|svg)\b/i.test(text)) {
          res.status(400).json({ error: 'Disallowed active content inside upload' })
          return
        }
        const created = await dbCreate<WorkspaceUploadRow>('workspace_uploads', {
          workspaceId,
          uploadedBy: userId,
          filename: uploaded.filename || 'upload.txt',
          mimetype: uploaded.mimetype,
          size: uploaded.size,
          content: text,
          createdAt: new Date().toISOString(),
        })
        res.status(201).json({
          id: created.data!.id,
          workspaceId,
          filename: created.data!.filename,
          size: created.data!.size,
        })
      },
    )

    // Tenant-scoped safe download via sendUpload
    app.get(
      '/api/workspaces/:workspaceId/uploads/:fileId',
      requireWorkspaceMember,
      async (req: Request, res: Response) => {
        const workspaceId = String(req.params.workspaceId)
        const row = await findOne<WorkspaceUploadRow>('workspace_uploads', [
          { field: 'id', operator: '=', value: String(req.params.fileId) },
          { field: 'workspaceId', operator: '=', value: workspaceId },
        ])
        if (!row) {
          res.status(404).json({ error: 'File not found' })
          return
        }
        await sendUpload(res, Readable.from(Buffer.from(row.content, 'utf8')), {
          filename: row.filename,
          size: Buffer.byteLength(row.content, 'utf8'),
        })
      },
    )

    // Tenant-scoped paid background export endpoint (idempotent by idempotencyKey)
    app.post(
      '/api/workspaces/:workspaceId/exports',
      requireWorkspaceMember,
      async (req: Request, res: Response) => {
        const workspaceId = String(req.params.workspaceId)
        const userId = (res.locals as { session?: { userId: string } }).session!.userId
        const sub = await findOne<WorkspaceSubscriptionRow>('workspace_subscriptions', [
          { field: 'workspaceId', operator: '=', value: workspaceId },
        ])
        if (sub?.planKey !== 'pro_monthly') {
          res.status(403).json({ error: 'Pro plan required for background exports' })
          return
        }

        const idempotencyKey = String(
          (req.body as { idempotencyKey?: unknown })?.idempotencyKey ?? '',
        )
        if (!idempotencyKey) {
          res.status(400).json({ error: 'idempotencyKey is required' })
          return
        }

        const existing = await findOne<ExportJobRow>('export_jobs', [
          { field: 'workspaceId', operator: '=', value: workspaceId },
          { field: 'idempotencyKey', operator: '=', value: idempotencyKey },
        ])
        if (existing) {
          res.status(200).json({ job: existing, deduplicated: true })
          return
        }

        const created = await dbCreate<ExportJobRow>('export_jobs', {
          workspaceId,
          requestedBy: userId,
          idempotencyKey,
          status: 'queued',
          attempts: 0,
          artifactContent: null,
          updatedAt: new Date().toISOString(),
        })
        const job = created.data!
        await queue('workspace-exports').send({
          body: { jobId: job.id, workspaceId },
        })
        res.status(202).json({ job, deduplicated: false })
      },
    )

    app.get(
      '/api/workspaces/:workspaceId/exports/:jobId',
      requireWorkspaceMember,
      async (req: Request, res: Response) => {
        const row = await findOne<ExportJobRow>('export_jobs', [
          { field: 'id', operator: '=', value: String(req.params.jobId) },
          { field: 'workspaceId', operator: '=', value: String(req.params.workspaceId) },
        ])
        if (!row) {
          res.status(404).json({ error: 'Export job not found' })
          return
        }
        res.json({ job: row })
      },
    )

    // Remove member route that also immediately revokes active SSE streams
    app.delete(
      '/api/workspaces/:workspaceId/members/:targetUserId',
      requireWorkspaceMember,
      async (req: Request, res: Response) => {
        const workspaceId = String(req.params.workspaceId)
        const targetUserId = String(req.params.targetUserId)
        const callerRole = (res.locals as { workspaceRole?: 'owner' | 'admin' | 'member' })
          .workspaceRole!
        if (callerRole !== 'owner' && callerRole !== 'admin') {
          res.status(403).json({ error: 'Admin or owner role required' })
          return
        }
        await removeMember(workspaceId, targetUserId, callerRole)
        await sseProvider.disconnectUser?.(targetUserId, 'workspace membership revoked')
        res.status(200).json({ removed: true })
      },
    )

    server = http.createServer(app)
    sseProvider = createSseProvider({
      path: '/api/realtime',
      keepAliveInterval: 60_000,
      deferAttach: true,
    })

    // Membership-aware SSE join guard checking live SQLite membership
    sseProvider.onJoinRequest?.(async ({ clientId, room, auth }) => {
      const userId = typeof auth.token === 'string' ? auth.token : ''
      const match = /^workspace:(.+)$/.exec(room)
      if (!userId || !match) return false
      const membership = await getMembership(match[1], userId)
      if (!membership) return false
      sseProvider.associateUser?.(clientId, userId)
      return true
    })

    sseProvider.attachHttpServer?.(server)

    // Background export worker with transient first-attempt retry + persistent SQLite state + SSE fan-out
    const failedOnce = new Set<string>()
    unsubscribeWorker = queue('workspace-exports').subscribe<{
      jobId: string
      workspaceId: string
    }>(async (message) => {
      const { jobId, workspaceId } = message.body
      const row = await findById<ExportJobRow>('export_jobs', jobId)
      if (!row || row.status === 'completed') {
        await message.ack()
        return
      }

      const nextAttempts = row.attempts + 1
      if (!failedOnce.has(jobId)) {
        failedOnce.add(jobId)
        await updateMany('export_jobs', [{ field: 'id', operator: '=', value: jobId }], {
          status: 'retrying',
          attempts: nextAttempts,
          updatedAt: new Date().toISOString(),
        })
        throw new Error('Simulated transient export failure')
      }

      const uploads = await findMany<WorkspaceUploadRow>('workspace_uploads', {
        where: [{ field: 'workspaceId', operator: '=', value: workspaceId }],
        orderBy: [{ field: 'createdAt', direction: 'asc' }],
      })
      const artifactContent = JSON.stringify({
        workspaceId,
        files: uploads.map((u) => ({ id: u.id, filename: u.filename, content: u.content })),
      })
      await updateMany('export_jobs', [{ field: 'id', operator: '=', value: jobId }], {
        status: 'completed',
        attempts: nextAttempts,
        artifactContent,
        updatedAt: new Date().toISOString(),
      })
      await message.ack()

      // Broadcast completion to verified members in workspace room (empty room is a safe no-op)
      try {
        await sseProvider.broadcast(
          `workspace:${workspaceId}`,
          'export:completed',
          { jobId, workspaceId, fileCount: uploads.length },
          { id: `export-${jobId}` },
        )
      } catch (_emptyRoomError) {
        // No active subscriber in this workspace room
      }
    })

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port
        resolve()
      })
    })
  })

  afterEach(async () => {
    for (const client of openSseClients.splice(0)) {
      client.close()
    }
    unsubscribeWorker?.()
    unsubscribeWorker = undefined
    await sseProvider.close()
    await queueProvider.close?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    unbond('queue')
    unbond('datastore')
    unbond('database')
    await pool.end()
  })

  it('enforces end-to-end tenant isolation across billing webhooks, uploads, retries, SSE, and member revocation', async () => {
    // 1. Seed 3 actors and create Workspace A (owner-a) + Workspace B (owner-b)
    await dbCreate('users', { id: 'owner-a', email: 'owner-a@acme.test' })
    await dbCreate('users', { id: 'member-a', email: 'member-a@acme.test' })
    await dbCreate('users', { id: 'owner-b', email: 'owner-b@beta.test' })

    const wsA = await createWorkspace('owner-a', { name: 'Acme Workspace' })
    const wsB = await createWorkspace('owner-b', { name: 'Beta Workspace' })

    // 2. Pending checkout (autoCompleteCheckout: false) does NOT grant Pro before webhook
    const checkout1 = await httpRequest<{ checkoutUrl: string }>(
      port,
      'POST',
      `/api/workspaces/${wsA.id}/billing/checkout`,
      { headers: { 'x-user-id': 'owner-a' }, json: { priceId: 'price_pro_monthly' } },
    )
    expect(checkout1.status).toBe(200)
    const sessionId1 = new URL(checkout1.body.checkoutUrl).searchParams.get('sessionId')!
    expect(sessionId1).toMatch(/^cs_capture_/)
    expect(await payments.verifySubscription!(sessionId1)).toBeNull()

    const statusPending = await httpRequest<{ planKey: string; isFree: boolean }>(
      port,
      'GET',
      `/api/workspaces/${wsA.id}/billing/status`,
      { headers: { 'x-user-id': 'owner-a' } },
    )
    expect(statusPending.status).toBe(200)
    expect(statusPending.body).toMatchObject({ planKey: 'free', isFree: true })

    // 3. Declined checkout leaves Workspace A on free tier
    payments.completeCheckout(sessionId1, { outcome: 'declined' })
    expect(await payments.verifySubscription!(sessionId1)).toBeNull()
    const statusAfterDecline = await httpRequest<{ planKey: string; isFree: boolean }>(
      port,
      'GET',
      `/api/workspaces/${wsA.id}/billing/status`,
      { headers: { 'x-user-id': 'owner-a' } },
    )
    expect(statusAfterDecline.body).toMatchObject({ planKey: 'free', isFree: true })

    // 4. Start second checkout, complete as paid, reject tampered webhook, then accept signed webhook
    const checkout2 = await httpRequest<{ checkoutUrl: string }>(
      port,
      'POST',
      `/api/workspaces/${wsA.id}/billing/checkout`,
      { headers: { 'x-user-id': 'owner-a' }, json: { priceId: 'price_pro_monthly' } },
    )
    expect(checkout2.status).toBe(200)
    const sessionId2 = new URL(checkout2.body.checkoutUrl).searchParams.get('sessionId')!
    const completedSession = payments.completeCheckout(sessionId2, { outcome: 'paid' })
    const subscriptionId = completedSession.subscriptionId!
    expect(await payments.verifySubscription!(sessionId2)).not.toBeNull()

    const baseTime = Date.now()
    const createdWebhook = payments.buildWebhookRequest({
      type: 'customer.subscription.created',
      subscriptionId,
      signedAt: baseTime,
    })

    // Tampered signature must be rejected (400) and leave plan free
    const tampered = await httpRequest(port, 'POST', '/api/webhooks/payments', {
      headers: {
        'content-type': 'application/json',
        'stripe-signature':
          't=1700000000,v1=0000000000000000000000000000000000000000000000000000000000000000',
      },
      rawBody: createdWebhook.rawBody,
    })
    expect(tampered.status).toBe(400)
    expect(
      (
        await httpRequest<{ planKey: string }>(
          port,
          'GET',
          `/api/workspaces/${wsA.id}/billing/status`,
          {
            headers: { 'x-user-id': 'owner-a' },
          },
        )
      ).body.planKey,
    ).toBe('free')

    // Valid signed webhook upgrades Workspace A ONLY
    const acceptedWebhook = await httpRequest<{ received: boolean; planKey: string }>(
      port,
      'POST',
      '/api/webhooks/payments',
      { headers: createdWebhook.headers, rawBody: createdWebhook.rawBody },
    )
    expect(acceptedWebhook.status).toBe(200)
    expect(acceptedWebhook.body).toMatchObject({ received: true, planKey: 'pro_monthly' })

    // Duplicate delivery of the exact same webhook event is idempotent
    const duplicateWebhook = await httpRequest<{ received: boolean; duplicate?: boolean }>(
      port,
      'POST',
      '/api/webhooks/payments',
      { headers: createdWebhook.headers, rawBody: createdWebhook.rawBody },
    )
    expect(duplicateWebhook.status).toBe(200)
    expect(duplicateWebhook.body).toMatchObject({ received: true, duplicate: true })

    // Renew at a newer timestamp, then deliver an out-of-order older deleted event
    payments.renewSubscription(subscriptionId)
    const newerRenewalWebhook = payments.buildWebhookRequest({
      type: 'customer.subscription.updated',
      subscriptionId,
      signedAt: baseTime + 5_000,
    })
    const renewalRes = await httpRequest<{ planKey: string }>(
      port,
      'POST',
      '/api/webhooks/payments',
      { headers: newerRenewalWebhook.headers, rawBody: newerRenewalWebhook.rawBody },
    )
    expect(renewalRes.status).toBe(200)
    expect(renewalRes.body.planKey).toBe('pro_monthly')

    const staleDeletedWebhook = payments.buildWebhookRequest({
      type: 'customer.subscription.deleted',
      subscriptionId,
      signedAt: baseTime - 5_000,
    })
    const staleRes = await httpRequest<{ received: boolean; ignored?: string }>(
      port,
      'POST',
      '/api/webhooks/payments',
      { headers: staleDeletedWebhook.headers, rawBody: staleDeletedWebhook.rawBody },
    )
    expect(staleRes.status).toBe(200)
    expect(staleRes.body).toMatchObject({ received: true, ignored: 'stale' })

    // Workspace A is Pro; Workspace B retains free entitlement
    const wsAStatus = await httpRequest<{ planKey: string; isFree: boolean }>(
      port,
      'GET',
      `/api/workspaces/${wsA.id}/billing/status`,
      { headers: { 'x-user-id': 'owner-a' } },
    )
    const wsBStatus = await httpRequest<{ planKey: string; isFree: boolean }>(
      port,
      'GET',
      `/api/workspaces/${wsB.id}/billing/status`,
      { headers: { 'x-user-id': 'owner-b' } },
    )
    expect(wsAStatus.body).toMatchObject({ planKey: 'pro_monthly', isFree: false })
    expect(wsBStatus.body).toMatchObject({ planKey: 'free', isFree: true })

    // Workspace B (still free) cannot trigger paid background export
    const wsBExport = await httpRequest(port, 'POST', `/api/workspaces/${wsB.id}/exports`, {
      headers: { 'x-user-id': 'owner-b' },
      json: { idempotencyKey: 'ws-b-attempt' },
    })
    expect(wsBExport.status).toBe(403)

    // 5. Invite member-a to Workspace A and verify access before/after acceptance
    const beforeJoin = await httpRequest(port, 'GET', `/api/workspaces/${wsA.id}/billing/status`, {
      headers: { 'x-user-id': 'member-a' },
    })
    expect(beforeJoin.status).toBe(403)

    const invite = await inviteMember(wsA.id, 'member-a@acme.test', 'owner', 'member')
    await acceptInvite(invite.token, 'member-a')

    const memberAStatus = await httpRequest<{ planKey: string }>(
      port,
      'GET',
      `/api/workspaces/${wsA.id}/billing/status`,
      { headers: { 'x-user-id': 'member-a' } },
    )
    expect(memberAStatus.status).toBe(200)
    expect(memberAStatus.body.planKey).toBe('pro_monthly')

    // 6. Bounded upload validation (415 blocked MIME, 413 oversized, 400 disguised HTML, 201 valid)
    const htmlUpload = buildMultipartUpload('file', 'bad.html', 'text/html', '<h1>xss</h1>')
    const htmlRes = await httpRequest(port, 'POST', `/api/workspaces/${wsA.id}/uploads`, {
      headers: { 'x-user-id': 'owner-a', 'content-type': htmlUpload.contentTypeHeader },
      rawBody: htmlUpload.body,
    })
    expect(htmlRes.status).toBe(415)

    const bigUpload = buildMultipartUpload('file', 'big.txt', 'text/plain', 'x'.repeat(3000))
    const bigRes = await httpRequest(port, 'POST', `/api/workspaces/${wsA.id}/uploads`, {
      headers: { 'x-user-id': 'owner-a', 'content-type': bigUpload.contentTypeHeader },
      rawBody: bigUpload.body,
    })
    expect(bigRes.status).toBe(413)

    const disguisedUpload = buildMultipartUpload(
      'file',
      'notes.txt',
      'text/plain',
      '<script>alert(1)</script>',
    )
    const disguisedRes = await httpRequest(port, 'POST', `/api/workspaces/${wsA.id}/uploads`, {
      headers: { 'x-user-id': 'owner-a', 'content-type': disguisedUpload.contentTypeHeader },
      rawBody: disguisedUpload.body,
    })
    expect(disguisedRes.status).toBe(400)

    const validUpload = buildMultipartUpload(
      'file',
      'q1-report.txt',
      'text/plain',
      'Acme Q1 revenue summary',
    )
    const uploadRes = await httpRequest<{ id: string }>(
      port,
      'POST',
      `/api/workspaces/${wsA.id}/uploads`,
      {
        headers: { 'x-user-id': 'owner-a', 'content-type': validUpload.contentTypeHeader },
        rawBody: validUpload.body,
      },
    )
    expect(uploadRes.status).toBe(201)
    const fileId = uploadRes.body.id

    // Invited member downloads Workspace A upload safely via sendUpload
    const memberDownload = await httpRequest<string>(
      port,
      'GET',
      `/api/workspaces/${wsA.id}/uploads/${fileId}`,
      { headers: { 'x-user-id': 'member-a' } },
    )
    expect(memberDownload.status).toBe(200)
    expect(memberDownload.rawBody).toBe('Acme Q1 revenue summary')
    expect(memberDownload.headers['x-content-type-options']).toBe('nosniff')
    expect(String(memberDownload.headers['content-disposition'])).toContain('attachment')

    // Workspace B owner cannot read Workspace A upload directly (403) or via cross-tenant IDOR (404)
    expect(
      (
        await httpRequest(port, 'GET', `/api/workspaces/${wsA.id}/uploads/${fileId}`, {
          headers: { 'x-user-id': 'owner-b' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await httpRequest(port, 'GET', `/api/workspaces/${wsB.id}/uploads/${fileId}`, {
          headers: { 'x-user-id': 'owner-b' },
        })
      ).status,
    ).toBe(404)

    // 7. Membership-aware SSE streams: owner-a & member-a join wsA, owner-b denied wsA & joins wsB
    const ownerASse = openSseClient(port, `/api/realtime?room=workspace:${wsA.id}&token=owner-a`)
    const memberASse = openSseClient(port, `/api/realtime?room=workspace:${wsA.id}&token=member-a`)
    const ownerBUnauthorizedSse = openSseClient(
      port,
      `/api/realtime?room=workspace:${wsA.id}&token=owner-b`,
    )
    const ownerBSse = openSseClient(port, `/api/realtime?room=workspace:${wsB.id}&token=owner-b`)
    openSseClients.push(ownerASse, memberASse, ownerBUnauthorizedSse, ownerBSse)

    await ownerASse.waitForEvent((e) => e.event === 'molecule:joined')
    await memberASse.waitForEvent((e) => e.event === 'molecule:joined')
    await ownerBUnauthorizedSse.waitForEvent((e) => e.event === 'molecule:join-denied')
    await ownerBSse.waitForEvent((e) => e.event === 'molecule:joined')

    // 8. Background export with retry + persistent status + idempotency + tenant-only SSE notification
    const exportStart = await httpRequest<{ job: ExportJobRow; deduplicated: boolean }>(
      port,
      'POST',
      `/api/workspaces/${wsA.id}/exports`,
      { headers: { 'x-user-id': 'member-a' }, json: { idempotencyKey: 'export-q1' } },
    )
    expect(exportStart.status).toBe(202)
    expect(exportStart.body.deduplicated).toBe(false)
    const jobId = exportStart.body.job.id

    // Both Workspace A members receive SSE completion after automatic retry succeeds
    const [ownerNotice, memberNotice] = await Promise.all([
      ownerASse.waitForEvent((e) => e.event === 'export:completed'),
      memberASse.waitForEvent((e) => e.event === 'export:completed'),
    ])
    expect(ownerNotice.data).toMatchObject({ jobId, workspaceId: wsA.id, fileCount: 1 })
    expect(memberNotice.data).toMatchObject({ jobId, workspaceId: wsA.id, fileCount: 1 })

    // Workspace B received ZERO export events from Workspace A
    expect(ownerBSse.events.filter((e) => e.event === 'export:completed')).toHaveLength(0)

    // Persistent job status shows retry (attempts === 2) and valid artifact
    const jobStatus = await httpRequest<{ job: ExportJobRow }>(
      port,
      'GET',
      `/api/workspaces/${wsA.id}/exports/${jobId}`,
      { headers: { 'x-user-id': 'member-a' } },
    )
    expect(jobStatus.status).toBe(200)
    expect(jobStatus.body.job.status).toBe('completed')
    expect(jobStatus.body.job.attempts).toBe(2)
    expect(jobStatus.body.job.artifactContent).toContain('Acme Q1 revenue summary')

    // Re-submitting same idempotencyKey returns existing completed job without duplicating work
    const duplicateExport = await httpRequest<{ job: ExportJobRow; deduplicated: boolean }>(
      port,
      'POST',
      `/api/workspaces/${wsA.id}/exports`,
      { headers: { 'x-user-id': 'owner-a' }, json: { idempotencyKey: 'export-q1' } },
    )
    expect(duplicateExport.status).toBe(200)
    expect(duplicateExport.body.deduplicated).toBe(true)
    expect(duplicateExport.body.job.id).toBe(jobId)
    expect(duplicateExport.body.job.attempts).toBe(2)

    // 9. Remove member-a -> immediate HTTP 403 + immediate SSE disconnect + reconnect denied
    const deleteMemberRes = await httpRequest<{ removed: boolean }>(
      port,
      'DELETE',
      `/api/workspaces/${wsA.id}/members/member-a`,
      { headers: { 'x-user-id': 'owner-a' } },
    )
    expect(deleteMemberRes.status).toBe(200)
    expect(deleteMemberRes.body.removed).toBe(true)

    // Removed member's active SSE stream is closed immediately
    await memberASse.waitForClose()
    expect(memberASse.closed).toBe(true)

    // Removed member immediately gets 403 on Workspace A billing, uploads, and exports
    expect(
      (
        await httpRequest(port, 'GET', `/api/workspaces/${wsA.id}/billing/status`, {
          headers: { 'x-user-id': 'member-a' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await httpRequest(port, 'GET', `/api/workspaces/${wsA.id}/uploads/${fileId}`, {
          headers: { 'x-user-id': 'member-a' },
        })
      ).status,
    ).toBe(403)
    expect(
      (
        await httpRequest(port, 'GET', `/api/workspaces/${wsA.id}/exports/${jobId}`, {
          headers: { 'x-user-id': 'member-a' },
        })
      ).status,
    ).toBe(403)

    // Removed member attempting to reconnect to Workspace A's SSE room is denied
    const reconnectSse = openSseClient(
      port,
      `/api/realtime?room=workspace:${wsA.id}&token=member-a`,
    )
    openSseClients.push(reconnectSse)
    await reconnectSse.waitForEvent((e) => e.event === 'molecule:join-denied')

    // Subsequent Workspace A export notifies ONLY remaining member (owner-a), never removed member-a
    const export2 = await httpRequest<{ job: ExportJobRow }>(
      port,
      'POST',
      `/api/workspaces/${wsA.id}/exports`,
      { headers: { 'x-user-id': 'owner-a' }, json: { idempotencyKey: 'export-q2' } },
    )
    expect(export2.status).toBe(202)
    const job2Id = export2.body.job.id

    await ownerASse.waitForEvent(
      (e) =>
        e.event === 'export:completed' &&
        (e.data as { jobId?: string } | undefined)?.jobId === job2Id,
    )
    await waitForCondition(async () => {
      const row = await findById<ExportJobRow>('export_jobs', job2Id)
      return row?.status === 'completed'
    })

    // Confirm removed member received neither live nor post-reconnect notifications for job 2
    expect(
      memberASse.events.filter(
        (e) =>
          e.event === 'export:completed' &&
          (e.data as { jobId?: string } | undefined)?.jobId === job2Id,
      ),
    ).toHaveLength(0)
    expect(reconnectSse.events.filter((e) => e.event === 'export:completed')).toHaveLength(0)
    expect(ownerBSse.events.filter((e) => e.event === 'export:completed')).toHaveLength(0)
  })
})
