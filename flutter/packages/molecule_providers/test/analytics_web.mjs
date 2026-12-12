import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const dir = process.argv[2]
const report = process.argv[3]

const mixpanelVersion = JSON.parse(
  readFileSync('../../../packages/app/bonds/analytics/mixpanel/package.json'),
).dependencies['mixpanel-browser']
const posthogVersion = JSON.parse(
  readFileSync('../../../packages/app/bonds/analytics/posthog/package.json'),
).dependencies['posthog-js']

assert.equal(
  JSON.parse(readFileSync(join(dir, 'mixpanel-browser', 'package.json'))).version,
  mixpanelVersion,
)
assert.equal(
  JSON.parse(readFileSync(join(dir, 'posthog-js', 'package.json'))).version,
  posthogVersion,
)

const scripts = new Map([
  ['/mixpanel.js', readFileSync(join(dir, 'mixpanel-browser/dist/mixpanel.umd.js'))],
  ['/posthog.js', readFileSync(join(dir, 'posthog-js/dist/array.no-external.js'))],
])

const recorded = []

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': '*',
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders).end()
    return
  }
  if (scripts.has(url.pathname)) {
    res
      .writeHead(200, { ...corsHeaders, 'Content-Type': 'application/javascript' })
      .end(scripts.get(url.pathname))
    return
  }
  if (url.pathname === '/recorded') {
    res
      .writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' })
      .end(JSON.stringify(recorded))
    return
  }
  if (url.pathname === '/recorded/clear') {
    recorded.length = 0
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' }).end('{"ok":true}')
    return
  }

  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const rawBody = Buffer.concat(chunks).toString('utf8')
  recorded.push({
    method: req.method,
    pathname: url.pathname,
    search: url.search,
    body: rawBody,
  })

  if (url.pathname.startsWith('/flags') || url.pathname.startsWith('/decide')) {
    res
      .writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' })
      .end(JSON.stringify({ featureFlags: { 'beta-ui': true, 'checkout-exp': 'variant-b' } }))
    return
  }
  if (
    url.pathname.startsWith('/track') ||
    url.pathname.startsWith('/engage') ||
    url.pathname.startsWith('/groups')
  ) {
    res.writeHead(200, { ...corsHeaders, 'Content-Type': 'text/plain' }).end('1')
    return
  }
  res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' }).end('{"status":1}')
})

server.listen(0, '127.0.0.1')
await once(server, 'listening')

try {
  const args = [
    'test',
    '--no-pub',
    '--platform',
    'chrome',
    '--dart-define=ANALYTICS_ORIGIN=http://127.0.0.1:' + server.address().port,
  ]
  if (report) args.push('--file-reporter=json:' + report)
  args.push('test/mixpanel_chrome.dart', 'test/posthog_chrome.dart')
  const child = spawn('flutter', args, { stdio: 'inherit' })
  const [status] = await once(child, 'close')
  assert.equal(status, 0)
} finally {
  server.closeAllConnections()
  server.close()
}
