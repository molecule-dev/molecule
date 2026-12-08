import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import process from 'node:process'

import {
  CreateBucketCommand,
  DeleteBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3'
import nodemailer from 'nodemailer'

import { createProvider as chroma } from '@molecule/api-ai-vector-store-chroma'
import { createProvider as memcached } from '@molecule/api-cache-memcached'
import { createProvider as redis } from '@molecule/api-cache-redis'
import { createProvider as rabbit } from '@molecule/api-queue-rabbitmq'
import { createProvider as meilisearch } from '@molecule/api-search-meilisearch'
import { createProvider as typesense } from '@molecule/api-search-typesense'

const host = '127.0.0.1'
const name = `hono-${randomUUID()}`

/** Stores, reads, and removes one expiring record through a live cache bond. */
async function cache(provider) {
  try {
    await provider.set(name, { name }, { ttl: 60 })
    assert.deepEqual(await provider.get(name), { name })
  } finally {
    try {
      assert.equal(await provider.delete(name), true)
      assert.equal(await provider.get(name), undefined)
    } finally {
      await provider.close()
    }
  }
}

/** Exercises full-text lookup and document cleanup in a dedicated search index. */
async function search(provider) {
  await provider.createIndex(name, { fields: { title: 'string' }, primaryKey: 'id' })
  try {
    await provider.index(name, name, { title: 'verification' })
    assert.equal((await provider.getDocument(name, name)).title, 'verification')
    assert.equal((await provider.search(name, { text: 'verification' })).hits[0].id, name)
    await provider.delete(name, name)
    assert.equal(await provider.getDocument(name, name), null)
  } finally {
    await provider.deleteIndex(name)
  }
}

/** Restricts Mailpit operations to the loopback service. */
async function localFetch(port, path, init) {
  const response = await fetch(`http://${host}:${port}${path}`, {
    ...init,
    signal: AbortSignal.timeout(5_000),
  })
  assert.ok(response.ok, `Local HTTP status ${response.status}`)
  return response
}

const checks = {
  redis: () =>
    cache(
      redis({
        url: `redis://${host}:6379`,
        keyPrefix: '',
        commandTimeout: 5_000,
        maxRetriesPerRequest: 1,
      }),
    ),
  memcached: () => cache(memcached({ servers: `${host}:11211`, keyPrefix: '' })),
  async rabbitmq() {
    const provider = await rabbit({ url: `amqp://guest:guest@${host}:5672/` })
    let created = false
    try {
      const queue = await provider.createQueue(name)
      created = true
      await queue.send({ body: { name } })
      const [received] = await queue.receive({ maxMessages: 1, waitTimeSeconds: 2 })
      assert.deepEqual(received?.body, { name })
      await received.ack()
    } finally {
      try {
        if (created) await provider.deleteQueue(name)
      } finally {
        await provider.close()
      }
    }
  },
  meilisearch: () =>
    search(
      meilisearch({ host: `http://${host}:7700`, apiKey: process.env.HONO_LOCAL_MEILI_KEY ?? '' }),
    ),
  typesense: () =>
    search(
      typesense({
        nodes: [{ host, port: 8108, protocol: 'http' }],
        apiKey: process.env.HONO_LOCAL_TYPESENSE_KEY ?? '',
        numRetries: 0,
      }),
    ),
  async chroma() {
    const provider = chroma({ host, port: 8009, collectionPrefix: '', apiKey: '' })
    await provider.createCollection({ name, dimension: 3 })
    try {
      await provider.upsert({
        collection: name,
        records: [{ id: name, embedding: [1, 0, 0], content: name }],
      })
      assert.equal(
        (await provider.query({ collection: name, embedding: [1, 0, 0] }))[0].record.id,
        name,
      )
      await provider.delete({ collection: name, ids: [name] })
      assert.deepEqual(await provider.fetch({ collection: name, ids: [name] }), [])
    } finally {
      await provider.deleteCollection(name)
    }
  },
  async minio() {
    const accessKeyId = process.env.HONO_LOCAL_MINIO_USER
    const secretAccessKey = process.env.HONO_LOCAL_MINIO_PASSWORD
    assert.ok(accessKeyId && secretAccessKey)
    const client = new S3Client({
      endpoint: `http://${host}:19000`,
      region: 'us-east-1',
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    })
    const bucket = { Bucket: name }
    const object = { ...bucket, Key: name }
    try {
      await client.send(new CreateBucketCommand(bucket))
      try {
        await client.send(new PutObjectCommand({ ...object, Body: name }))
        assert.equal(
          await (await client.send(new GetObjectCommand(object))).Body.transformToString(),
          name,
        )
      } finally {
        await client.send(new DeleteObjectCommand(object))
        await client.send(new DeleteBucketCommand(bucket))
      }
    } finally {
      client.destroy()
    }
  },
  async mailpit() {
    const smtp = nodemailer.createTransport({ host, port: 1025, ignoreTLS: true })
    const address = `${name}@example.test`
    const searchPath = `/api/v1/search?query=${encodeURIComponent(`subject:${name}`)}`
    try {
      await smtp.sendMail({ from: address, to: address, subject: name, text: name })
      const result = await (await localFetch(8025, searchPath)).json()
      assert.equal(result.messages.length, 1)
      const message = result.messages[0]
      assert.equal(message.Subject, name)
      await localFetch(8025, '/api/v1/messages', {
        method: 'DELETE',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ IDs: [message.ID] }),
      })
      assert.equal((await (await localFetch(8025, searchPath)).json()).messages.length, 0)
    } finally {
      smtp.close()
    }
  },
}

const results = await Promise.all(
  Object.entries(checks).map(async ([service, verify]) => {
    try {
      await verify()
      return { service, result: 'passed' }
    } catch (error) {
      const status = error.statusCode ?? error.httpStatus ?? error.$metadata?.httpStatusCode
      return {
        service,
        result: 'failed',
        error: error.name,
        ...(Number.isInteger(status) ? { status } : {}),
      }
    }
  }),
)
const failed = results.filter(({ result }) => result === 'failed').length
const receipt = {
  revision: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  runtime: 'node',
  command: 'node scripts/test-hono-live-services.mjs',
  passed: results.length - failed,
  failed,
  results,
}
const json = JSON.stringify(receipt, null, 2) + '\n'
if (process.env.HONO_SERVICE_RECEIPT) writeFileSync(process.env.HONO_SERVICE_RECEIPT, json)
process.stdout.write(json)
process.exitCode = failed ? 1 : 0
