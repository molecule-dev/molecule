import { text as readStdin } from 'node:stream/consumers'
import { createHash } from 'node:crypto'
import http from 'node:http'
import { unbond } from '@molecule/api-bond'
import { setPool } from '@molecule/api-database'
import { createPool as createSqlitePool } from '@molecule/api-database-sqlite'
import { createProvider as createElasticsearch } from '@molecule/api-search-elasticsearch'
import { createProvider as createPostgresSearch } from '@molecule/api-search-postgres'
import { createProvider as createSqliteSearch } from '@molecule/api-search-sqlite'
import { createProvider as createSqs } from '@molecule/api-queue-sqs'

const kind = process.argv[2] ?? (await readStdin(process.stdin)).trim()

async function startServer(handler) {
  const server = http.createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString('utf8')
    try {
      await handler(req, res, body)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(
        JSON.stringify({
          error: { type: 'internal_error', reason: String(error?.message ?? error) },
        }),
      )
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      }),
  }
}

if (kind === 'elasticsearch') {
  const requests = []
  const indices = new Map()
  let forceUnauthorized = false

  const stub = await startServer((req, res, body) => {
    const sendEs = (status, data) => {
      res.writeHead(status, {
        'content-type': 'application/json',
        'x-elastic-product': 'Elasticsearch',
      })
      res.end(JSON.stringify(data))
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    requests.push({
      method: req.method,
      path: url.pathname,
      query: url.search,
      auth: req.headers.authorization ?? null,
      contentType: req.headers['content-type'] ?? null,
    })

    if (forceUnauthorized) {
      sendEs(401, { error: { type: 'security_exception', reason: 'missing auth' } })
      return
    }

    const parts = url.pathname.split('/').filter(Boolean)

    if (req.method === 'POST' && url.pathname === '/_bulk') {
      const lines = body.split('\n').filter((l) => l.trim().length > 0)
      const items = []
      for (let i = 0; i < lines.length; i += 2) {
        const meta = JSON.parse(lines[i])
        const doc = JSON.parse(lines[i + 1])
        const { _index, _id } = meta.index
        if (_id === 'bad') {
          items.push({
            index: {
              _index,
              _id,
              status: 400,
              error: { type: 'mapper_parsing_exception', reason: 'bad' },
            },
          })
        } else {
          if (!indices.has(_index)) indices.set(_index, { mappings: null, docs: new Map() })
          indices.get(_index).docs.set(_id, doc)
          items.push({ index: { _index, _id, status: 201 } })
        }
      }
      sendEs(200, { took: 1, errors: items.some((x) => x.index.error), items })
      return
    }

    if (parts.length === 1 && req.method === 'PUT') {
      const index = parts[0]
      if (indices.has(index)) {
        sendEs(400, {
          error: { type: 'resource_already_exists_exception', reason: 'already exists' },
        })
        return
      }
      const parsed = body ? JSON.parse(body) : {}
      indices.set(index, { mappings: parsed.mappings ?? null, docs: new Map() })
      sendEs(200, { acknowledged: true, index })
      return
    }

    if (parts.length === 1 && req.method === 'DELETE') {
      indices.delete(parts[0])
      sendEs(200, { acknowledged: true })
      return
    }

    if (parts.length === 3 && parts[1] === '_doc') {
      const [index, , id] = parts
      if (!indices.has(index)) indices.set(index, { mappings: null, docs: new Map() })
      const store = indices.get(index).docs
      if (req.method === 'PUT') {
        store.set(id, JSON.parse(body))
        sendEs(201, { _index: index, _id: id, result: 'created' })
        return
      }
      if (req.method === 'GET') {
        if (!store.has(id)) {
          sendEs(404, { _index: index, _id: id, found: false })
          return
        }
        sendEs(200, { _index: index, _id: id, found: true, _source: store.get(id) })
        return
      }
      if (req.method === 'DELETE') {
        store.delete(id)
        sendEs(200, { _index: index, _id: id, result: 'deleted' })
        return
      }
    }

    if (parts.length === 2 && parts[1] === '_search' && req.method === 'POST') {
      const index = parts[0]
      const payload = JSON.parse(body || '{}')
      const store = indices.get(index)?.docs ?? new Map()
      const entries = [...store.entries()]
      let filtered = entries

      if (payload.query?.bool?.must?.[0]?.multi_match) {
        const q = String(payload.query.bool.must[0].multi_match.query ?? '').toLowerCase()
        filtered = filtered.filter(([, doc]) => JSON.stringify(doc).toLowerCase().includes(q))
      } else if (payload.query?.multi_match) {
        const q = String(payload.query.multi_match.query ?? '').toLowerCase()
        filtered = filtered.filter(([, doc]) => JSON.stringify(doc).toLowerCase().includes(q))
      }

      for (const f of payload.query?.bool?.filter ?? []) {
        const [field, spec] = Object.entries(f.term)[0]
        filtered = filtered.filter(([, doc]) => doc[field] === spec.value)
      }

      if (Array.isArray(payload.sort) && payload.sort.length > 0) {
        const [field, spec] = Object.entries(payload.sort[0])[0]
        const dir = spec.order === 'desc' ? -1 : 1
        filtered.sort(([, a], [, b]) =>
          a[field] < b[field] ? -dir : a[field] > b[field] ? dir : 0,
        )
      }

      const from = payload.from ?? 0
      const size = payload.size ?? 10
      const sliced = filtered.slice(from, from + size)
      const hits = sliced.map(([id, doc]) => ({
        _id: id,
        _score: 1.5,
        _source: doc,
        ...(payload.highlight ? { highlight: { title: [`<em>${doc.title}</em>`] } } : {}),
      }))

      const aggregations = {}
      if (payload.aggs) {
        for (const [facetName, cfg] of Object.entries(payload.aggs)) {
          const counts = new Map()
          for (const [, doc] of filtered) {
            const v = doc[cfg.terms.field]
            if (v !== undefined && v !== null)
              counts.set(String(v), (counts.get(String(v)) ?? 0) + 1)
          }
          aggregations[facetName] = {
            buckets: [...counts.entries()]
              .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
              .map(([key, doc_count]) => ({ key, doc_count })),
          }
        }
      }

      sendEs(200, {
        took: 2,
        hits: { total: { value: filtered.length, relation: 'eq' }, hits },
        ...(Object.keys(aggregations).length ? { aggregations } : {}),
      })
      return
    }

    sendEs(404, { error: { type: 'not_found', reason: 'unknown path' } })
  })

  try {
    const provider = createElasticsearch({
      node: stub.url,
      apiKey: 'secret-key',
      indexPrefix: 'app',
      maxRetries: 0,
    })

    let mismatchError = ''
    try {
      await provider.createIndex('bad', {
        fields: { title: 'text' },
        filterableFields: ['title'],
      })
    } catch (e) {
      mismatchError = e.message
    }

    await provider.createIndex('items', {
      fields: { title: 'text', category: 'keyword', price: 'number', active: 'boolean' },
      filterableFields: ['category'],
    })
    await provider.createIndex('items', {
      fields: { title: 'text', category: 'keyword', price: 'number', active: 'boolean' },
      filterableFields: ['category'],
    })

    const mappings = indices.get('app-items')?.mappings
    await provider.index('items', '1', {
      title: 'Alpha Widget',
      category: 'tools',
      price: 10,
      active: true,
    })
    const bulkEmpty = await provider.bulkIndex('items', [])
    const bulkResult = await provider.bulkIndex('items', [
      { id: '2', document: { title: 'Beta Widget', category: 'tools', price: 25, active: true } },
      { id: '3', document: { title: 'Gamma Gadget', category: 'tech', price: 5, active: false } },
      { id: 'bad', document: { title: 'Broken' } },
    ])

    const browse = await provider.search('items', {
      text: '   ',
      sort: [{ field: 'price', direction: 'asc' }],
      facets: ['category'],
      page: 1,
      perPage: 10,
    })
    const filtered = await provider.search('items', {
      text: 'widget',
      filters: { category: 'tools' },
      highlight: true,
      page: 1,
      perPage: 10,
    })
    let invalidPageErr = ''
    try {
      await provider.search('items', { text: 'a', page: 0 })
    } catch (e) {
      invalidPageErr = e.message
    }

    const suggestPrefix = await provider.suggest('items', 'widget', { limit: 5 })
    const suggestFuzzy = await provider.suggest('items', 'gadget', {
      fuzzy: true,
      fields: ['title'],
      limit: 2,
    })
    const doc1 = await provider.getDocument('items', '1')
    const docMissing = await provider.getDocument('items', 'missing')
    await provider.delete('items', '1')
    const docAfterDelete = await provider.getDocument('items', '1')

    forceUnauthorized = true
    let authError = ''
    try {
      await provider.getDocument('items', '2')
    } catch (e) {
      authError = e.message
    }
    forceUnauthorized = false

    await provider.deleteIndex('items')
    const indexExistsAfterDelete = indices.has('app-items')

    console.log(
      JSON.stringify({
        mismatchError,
        mappings,
        bulkEmpty,
        bulkResult,
        browse: {
          ids: browse.hits.map((h) => h.id),
          total: browse.total,
          page: browse.page,
          perPage: browse.perPage,
          facets: browse.facets,
        },
        filtered: {
          ids: filtered.hits.map((h) => h.id),
          total: filtered.total,
          highlights: filtered.hits.map((h) => h.highlights),
        },
        invalidPageErr,
        suggestPrefix,
        suggestFuzzy,
        doc1,
        docMissing,
        docAfterDelete,
        authError,
        indexExistsAfterDelete,
      }),
    )
  } finally {
    await stub.close()
  }
} else if (kind === 'postgres') {
  const calls = []
  let failBatchInsert = false
  let failDocId = null
  const docs = new Map()
  const meta = new Map()

  const fakePool = {
    async query(text, values = []) {
      calls.push({ text: text.trim().replace(/\s+/g, ' '), values })
      if (text.includes('pg_advisory_xact_lock')) return { rows: [], rowCount: 0 }
      if (
        text.includes('CREATE TABLE') ||
        text.includes('ALTER TABLE') ||
        text.includes('CREATE INDEX')
      ) {
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO "search_schema_meta"')) {
        meta.set(values[0], values[1])
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('SELECT fields FROM "search_schema_meta"')) {
        const f = meta.get(values[0])
        return { rows: f ? [{ fields: f }] : [], rowCount: f ? 1 : 0 }
      }
      if (text.includes('SELECT to_regclass')) {
        return { rows: [{ present: meta.size > 0 }], rowCount: 1 }
      }
      if (text.includes('DELETE FROM "search_schema_meta"')) {
        meta.delete(values[0])
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('DROP TABLE IF EXISTS')) {
        docs.clear()
        return { rows: [], rowCount: 0 }
      }
      if (text.includes('INSERT INTO "search_items"')) {
        if (values.length > 4 && failBatchInsert) {
          throw new Error('batch constraint error')
        }
        if (values.length === 4 && failDocId && values[0] === failDocId) {
          throw new Error(`bad doc ${values[0]}`)
        }
        for (let i = 0; i < values.length; i += 4) {
          docs.set(values[i], { doc: JSON.parse(values[i + 1]), content: values[i + 3] })
        }
        return { rows: [], rowCount: values.length / 4 }
      }
      if (text.includes('DELETE FROM "search_items"')) {
        docs.delete(values[0])
        return { rows: [], rowCount: 1 }
      }
      if (text.includes('SELECT document FROM "search_items"')) {
        const entry = docs.get(values[0])
        return {
          rows: entry ? [{ document: JSON.stringify(entry.doc) }] : [],
          rowCount: entry ? 1 : 0,
        }
      }
      if (text.includes('SELECT COUNT(*) AS total')) {
        return { rows: [{ total: String(docs.size) }], rowCount: 1 }
      }
      if (text.includes('GROUP BY 1')) {
        const field = values[values.length - 1]
        const counts = new Map()
        for (const { doc } of docs.values()) {
          if (doc[field] != null)
            counts.set(String(doc[field]), (counts.get(String(doc[field])) ?? 0) + 1)
        }
        const rows = [...counts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([value, count]) => ({ value, count: String(count) }))
        return { rows, rowCount: rows.length }
      }
      if (text.includes('SELECT id, document')) {
        const isHeadline = text.includes('ts_headline')
        let marker = ''
        if (isHeadline) {
          const opts = String(
            values.find((v) => typeof v === 'string' && v.startsWith('StartSel=')) ?? '',
          )
          marker = opts.slice('StartSel='.length, opts.indexOf('['))
        }
        const rows = [...docs.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([id, { doc, content }]) => ({
            id,
            document: JSON.stringify(doc),
            score: 0.75,
            ...(isHeadline ? { headline: `<tag> & ${marker}[${content}${marker}]` } : {}),
          }))
        return { rows, rowCount: rows.length }
      }
      return { rows: [], rowCount: 0 }
    },
    async connect() {
      return { query: (t, v) => fakePool.query(t, v), release() {} }
    },
    async transaction() {
      return {
        query: (t, v) => fakePool.query(t, v),
        async commit() {},
        async rollback() {},
      }
    },
    async end() {},
  }

  setPool(fakePool)
  try {
    const provider = createPostgresSearch({
      searchConfig: 'english',
      tablePrefix: 'search_',
      useGinIndex: true,
    })
    await provider.createIndex('items', {
      fields: { title: 'text', price: 'number', category: 'keyword' },
    })
    await provider.index('items', '1', {
      id: '1',
      title: 'Alpha <Widget>',
      tags: ['red', 'fast'],
      category: 'tools',
      price: 10,
    })

    failBatchInsert = true
    failDocId = 'bad'
    const bulkResult = await provider.bulkIndex('items', [
      { id: '2', document: { id: '2', title: 'Beta Tool', category: 'tools', price: 5 } },
      { id: 'bad', document: { id: 'bad', title: 'Bad' } },
    ])
    failBatchInsert = false
    failDocId = null

    const searchRes = await provider.search('items', {
      text: "alpha's (widget)!",
      filters: { category: 'tools' },
      sort: [{ field: 'price', direction: 'asc' }],
      highlight: true,
      facets: ['category'],
      page: 1,
      perPage: 10,
    })
    const browseRes = await provider.search('items', { text: '  ', page: 1, perPage: 10 })
    const suggestEmpty = await provider.suggest('items', '   ')
    const suggestRes = await provider.suggest('items', 'alpha', { limit: 5 })
    const doc1 = await provider.getDocument('items', '1')
    await provider.delete('items', '1')
    const doc1After = await provider.getDocument('items', '1')
    await provider.deleteIndex('items')

    const tsQueryParam = calls.find((c) => c.text.includes('to_tsquery'))?.values?.[1] ?? null
    const sortHasNumericCast = calls.some((c) => c.text.includes('::double precision ASC'))
    const browseHasOneEqOne = calls.some((c) => c.text.includes('WHERE 1 = 1'))

    console.log(
      JSON.stringify({
        bulkResult,
        tsQueryParam,
        sortHasNumericCast,
        browseHasOneEqOne,
        searchHits: searchRes.hits,
        searchFacets: searchRes.facets,
        browseTotal: browseRes.total,
        suggestEmpty,
        suggestRes,
        doc1,
        doc1After,
        metaSizeAfterDelete: meta.size,
      }),
    )
  } finally {
    unbond('database')
  }
} else if (kind === 'sqlite') {
  const pool = createSqlitePool({ path: ':memory:' })
  setPool(pool)
  try {
    const provider = createSqliteSearch()
    await provider.createIndex('Catalog-V1', {
      fields: { title: 'text', secret: 'text', category: 'keyword', price: 'number' },
      searchableFields: ['title', 'tags'],
    })
    await provider.index('Catalog-V1', '1', {
      id: '1',
      title: 'Alpha <Widget>',
      secret: 'hiddenword',
      tags: ['blue', 'durable'],
      category: 'tools',
      price: 10,
    })
    const bulkResult = await provider.bulkIndex('Catalog-V1', [
      { id: '2', document: { id: '2', title: 'Beta Widget', category: 'tools', price: 25 } },
      { id: '3', document: { id: '3', title: 'Gamma Gadget', category: 'tech', price: 5 } },
    ])

    const searchHit = await provider.search('Catalog-V1', {
      text: 'widget',
      highlight: true,
      facets: ['category'],
      sort: [{ field: 'price', direction: 'asc' }],
    })
    const secretMiss = await provider.search('Catalog-V1', { text: 'hiddenword' })
    const numericFilter = await provider.search('Catalog-V1', {
      text: '',
      filters: { price: 25.0 },
    })
    const browseAll = await provider.search('Catalog-V1', {
      text: '  ',
      sort: [{ field: 'price', direction: 'desc' }],
    })
    const suggestDefault = await provider.suggest('Catalog-V1', 'wid', { limit: 5 })
    const suggestFields = await provider.suggest('Catalog-V1', 'wid', {
      fields: ['category', 'title'],
      limit: 5,
    })
    const suggestEmpty = await provider.suggest('Catalog-V1', '   ')
    const doc1 = await provider.getDocument('Catalog-V1', '1')
    await provider.bulkDelete('Catalog-V1', ['1', '3'])
    const afterBulkDelete = await provider.search('Catalog-V1', { text: '' })
    await provider.deleteIndex('Catalog-V1')

    console.log(
      JSON.stringify({
        bulkResult,
        searchHit: {
          ids: searchHit.hits.map((h) => h.id),
          highlights: searchHit.hits.map((h) => h.highlights),
          total: searchHit.total,
          facets: searchHit.facets,
        },
        secretMissTotal: secretMiss.total,
        numericFilterIds: numericFilter.hits.map((h) => h.id),
        browseAllIds: browseAll.hits.map((h) => h.id),
        suggestDefaultTexts: suggestDefault.map((s) => s.text),
        suggestFieldsTexts: suggestFields.map((s) => s.text),
        suggestEmpty,
        doc1,
        afterBulkDeleteIds: afterBulkDelete.hits.map((h) => h.id),
      }),
    )
  } finally {
    await pool.end()
    unbond('database')
  }
} else if (kind === 'sqs') {
  const queues = new Map()
  let msgSeq = 0
  let receiptSeq = 0
  const calls = []

  const stub = await startServer((req, res, body) => {
    const target = String(req.headers['x-amz-target'] ?? '')
    const action = target.split('.').pop()
    const payload = body ? JSON.parse(body) : {}
    calls.push({ action, payload })

    const sendJson = (status, data) => {
      res.writeHead(status, { 'content-type': 'application/x-amz-json-1.0' })
      res.end(JSON.stringify(data))
    }

    if (action === 'CreateQueue') {
      const name = payload.QueueName
      const url = `${stub.url}/000000000000/${name}`
      if (!queues.has(url)) {
        queues.set(url, {
          name,
          url,
          arn: `arn:aws:sqs:us-east-1:000000000000:${name}`,
          attributes: payload.Attributes ?? {},
          messages: [],
        })
      }
      sendJson(200, { QueueUrl: url })
      return
    }
    if (action === 'GetQueueUrl') {
      const found = [...queues.values()].find((q) => q.name === payload.QueueName)
      if (!found) {
        sendJson(400, {
          __type: 'com.amazonaws.sqs#QueueDoesNotExist',
          message: 'Queue does not exist',
        })
        return
      }
      sendJson(200, { QueueUrl: found.url })
      return
    }
    if (action === 'ListQueues') {
      sendJson(200, { QueueUrls: [...queues.values()].map((q) => q.url) })
      return
    }
    if (action === 'GetQueueAttributes') {
      const q = queues.get(payload.QueueUrl)
      sendJson(200, {
        Attributes: {
          QueueArn: q.arn,
          ApproximateNumberOfMessages: String(q.messages.filter((m) => !m.inFlight).length),
          ...q.attributes,
        },
      })
      return
    }
    if (action === 'SendMessage') {
      const q = queues.get(payload.QueueUrl)
      const id = `msg-${++msgSeq}`
      q.messages.push({
        id,
        body: payload.MessageBody,
        attrs: payload.MessageAttributes ?? {},
        receiveCount: 0,
        sentTimestamp: '1700000000000',
        inFlight: false,
        receipt: null,
      })
      sendJson(200, {
        MessageId: id,
        MD5OfMessageBody: createHash('md5')
          .update(payload.MessageBody ?? '', 'utf8')
          .digest('hex'),
      })
      return
    }
    if (action === 'SendMessageBatch') {
      const q = queues.get(payload.QueueUrl)
      const Successful = []
      for (const entry of payload.Entries ?? []) {
        const id = `msg-${++msgSeq}`
        q.messages.push({
          id,
          body: entry.MessageBody,
          attrs: entry.MessageAttributes ?? {},
          receiveCount: 0,
          sentTimestamp: '1700000000000',
          inFlight: false,
          receipt: null,
        })
        Successful.push({
          Id: entry.Id,
          MessageId: id,
          MD5OfMessageBody: createHash('md5')
            .update(entry.MessageBody ?? '', 'utf8')
            .digest('hex'),
        })
      }
      sendJson(200, { Successful, Failed: [] })
      return
    }
    if (action === 'ReceiveMessage') {
      const q = queues.get(payload.QueueUrl)
      const max = payload.MaxNumberOfMessages ?? 1
      const available = q.messages.filter((m) => !m.inFlight).slice(0, max)
      const Messages = available.map((m) => {
        m.inFlight = true
        m.receiveCount += 1
        m.receipt = `rcpt-${++receiptSeq}`
        return {
          MessageId: m.id,
          Body: m.body,
          MD5OfBody: createHash('md5')
            .update(m.body ?? '', 'utf8')
            .digest('hex'),
          ReceiptHandle: m.receipt,
          MessageAttributes: Object.keys(m.attrs).length ? m.attrs : undefined,
          Attributes: {
            ApproximateReceiveCount: String(m.receiveCount),
            SentTimestamp: m.sentTimestamp,
          },
        }
      })
      sendJson(200, { Messages })
      return
    }
    if (action === 'DeleteMessage') {
      const q = queues.get(payload.QueueUrl)
      q.messages = q.messages.filter((m) => m.receipt !== payload.ReceiptHandle)
      sendJson(200, {})
      return
    }
    if (action === 'ChangeMessageVisibility') {
      const q = queues.get(payload.QueueUrl)
      const m = q.messages.find((item) => item.receipt === payload.ReceiptHandle)
      if (m && payload.VisibilityTimeout === 0) m.inFlight = false
      sendJson(200, {})
      return
    }
    if (action === 'PurgeQueue') {
      const q = queues.get(payload.QueueUrl)
      q.messages = []
      sendJson(200, {})
      return
    }
    if (action === 'DeleteQueue') {
      queues.delete(payload.QueueUrl)
      sendJson(200, {})
      return
    }
    sendJson(400, { __type: 'UnknownAction', message: `Unsupported ${action}` })
  })

  try {
    const provider = createSqs({
      region: 'us-east-1',
      endpoint: stub.url,
      accessKeyId: 'test',
      secretAccessKey: 'test',
      autoCreateQueues: true,
    })

    await provider.createQueue('dlq')
    const main = await provider.createQueue('jobs', {
      visibilityTimeout: 45.9,
      messageRetentionSeconds: 3600,
      maxMessageSize: 65536,
      deadLetterQueue: { name: 'dlq', maxReceiveCount: 4 },
    })
    const fifo = await provider.createQueue('ordered', { fifo: true })

    const autoQueue = provider.queue('lazy-auto')
    const autoMsgId = await autoQueue.send({ body: { auto: true } })
    const listed = (await provider.listQueues()).sort()

    await main.send({
      id: 'custom-1',
      body: { task: 'email', count: 2 },
      attributes: { priority: 5, env: 'prod' },
      delaySeconds: 3,
    })
    await fifo.send({ id: 'fifo-1', body: { step: 1 }, groupId: 'g1' })

    const batchIds = await main.sendBatch(
      Array.from({ length: 12 }, (_, i) => ({ body: { seq: i } })),
    )
    const sizeBeforeReceive = await main.size()
    const zeroReceive = await main.receive({ maxMessages: 0 })
    const firstBatch = await main.receive({ maxMessages: 2 })
    await firstBatch[0].ack()
    await firstBatch[0].ack()
    await firstBatch[1].nack()

    const afterNack = await main.receive({ maxMessages: 1 })
    const redeliveredCount = afterNack[0].receiveCount
    await afterNack[0].ack()

    await main.purge()
    const sizeAfterPurge = await main.size()
    await provider.deleteQueue('lazy-auto')
    const listedAfterDelete = (await provider.listQueues()).sort()
    await provider.close()

    const sendCalls = calls.filter((c) => c.action === 'SendMessage')
    const batchCalls = calls.filter((c) => c.action === 'SendMessageBatch')
    const deleteCalls = calls.filter((c) => c.action === 'DeleteMessage')
    const createMainAttrs = calls.find(
      (c) => c.action === 'CreateQueue' && c.payload.QueueName === 'jobs',
    )?.payload.Attributes

    console.log(
      JSON.stringify({
        listed,
        listedAfterDelete,
        autoMsgIdPresent: Boolean(autoMsgId),
        createMainAttrs,
        standardDedupOmitted: sendCalls[1].payload.MessageDeduplicationId === undefined,
        fifoDedupDefaulted: sendCalls[2].payload.MessageDeduplicationId === 'fifo-1',
        batchChunkSizes: batchCalls.map((c) => c.payload.Entries.length),
        batchIdsCount: batchIds.length,
        sizeBeforeReceive,
        zeroReceiveCount: zeroReceive.length,
        firstBody: firstBatch[0].body,
        firstAttrs: firstBatch[0].attributes,
        firstSentTimestamp: firstBatch[0].sentTimestamp?.toISOString(),
        deleteCallCountForDoubleAck: deleteCalls.length,
        redeliveredCount,
        sizeAfterPurge,
      }),
    )
  } finally {
    await stub.close()
  }
} else {
  throw new Error(`Unknown kind: ${kind}`)
}
