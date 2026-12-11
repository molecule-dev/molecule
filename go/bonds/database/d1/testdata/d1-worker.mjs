import { createRequire } from 'node:module'

const { Miniflare } = createRequire(import.meta.url)('miniflare')

const worker = new Miniflare({
  host: '127.0.0.1',
  port: 0,
  compatibilityDate: '2026-07-30',
  d1Databases: { DB: 'go-d1-runtime-fixture' },
  modules: true,
  script: `
    export default {
      async fetch(request, { DB }) {
        const path = new URL(request.url).pathname
        if (request.method !== 'POST' || !['query', 'batch'].includes(path.split('/').at(-1))) {
          return new Response(null, { status: 404 })
        }
        try {
          const requestBody = await request.json()
          const prepare = ({ sql, params }) => DB.prepare(sql).bind(...params)
          if (path.endsWith('/batch')) {
            const result = await DB.batch(requestBody.map(prepare))
            return Response.json({ success: true, result })
          }
          const result = await prepare(requestBody).all()
          return Response.json({ success: true, result: [result] })
        } catch {
          return Response.json({ success: false }, { status: 400 })
        }
      },
    }
  `,
})

try {
  const url = await worker.ready
  process.stdout.write(`${JSON.stringify(url.origin)}\n`)
  process.stdin.resume()
  await new Promise((resolve) => process.stdin.once('end', resolve))
} finally {
  await worker.dispose()
}
