import { text as readStdin } from 'node:stream/consumers'
import {
  getLinkPreview,
  isPrivateHost,
  isPrivateIPv4,
  isPrivateIPv6,
  LinkPreviewError,
  parseHtml,
  resolveUrl,
} from '@molecule/api-link-preview'
const input = JSON.parse(await readStdin(process.stdin))

const parsed = parseHtml(input.html, input.finalUrl)
const fallback = parseHtml(input.fallbackHtml, input.finalUrl)

const ssrf = {
  localhost: isPrivateHost('localhost'),
  subLocalhost: isPrivateHost('app.localhost'),
  meta: isPrivateIPv4('169.254.169.254'),
  pub: isPrivateIPv4('93.184.216.34'),
  v6Mapped: isPrivateIPv6('::ffff:a9fe:a9fe'),
  v6Loop: isPrivateIPv6('::1'),
  v6Pub: isPrivateIPv6('2606:2800:220:1:248:1893:25c8:1946'),
}

let privateErr = null
try {
  await getLinkPreview('http://127.0.0.1/secret')
} catch (err) {
  if (err instanceof LinkPreviewError) privateErr = { code: err.code, message: err.message }
}

let protoErr = null
try {
  await getLinkPreview('ftp://example.com/file')
} catch (err) {
  if (err instanceof LinkPreviewError) protoErr = { code: err.code, message: err.message }
}

const fetched = await getLinkPreview(input.localUrl, { allowPrivateNetworks: true })

process.stdout.write(
  JSON.stringify({
    parsed,
    fallback,
    resolvedRel: resolveUrl('/img/card.png', input.finalUrl),
    ssrf,
    privateErr,
    protoErr,
    fetched,
  }),
)
