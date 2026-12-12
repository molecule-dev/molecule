import { parseHtml, getLinkPreview } from '@molecule/api-link-preview'
import {
  discoverOembedUrl,
  findProvider,
  buildProviderEndpoint,
  sanitizeHtml,
  oembed,
} from '@molecule/api-oembed'
const base = 'https://example.test/one/two'
const parsed = Array.from({ length: 256 }, (_, i) => {
  const title = 'Fish &amp; Chips ' + i + ' &#x1F30D; &#233;'
  const html = [
    '<title>Document</title>',
    i % 2 ? '' : `<meta property='og:title' content="${title}">`,
    i % 3 ? '' : `<META content="${title}" name='twitter:title'>`,
    `<meta name="description" content="${title}">`,
    i % 4 ? '' : '<meta content="twitter" name="twitter:description">',
    i % 5 ? '' : '<meta content="gallery" property="og:type">',
    i % 7 ? '' : '<meta property="og:site_name" content="home">',
    `<meta property="${['og:image', 'og:image:url', 'og:image:secure_url'][i % 3]}" content="${['../test.png', '//images.test/my image', '/x?a=b&amp;c=d'][i % 3]}">`,
    i % 9 ? '' : '</head>',
    `<link href="embed?i=${i}&amp;x=2" type='application/json+oembed'>`,
  ].join('\n')
  return { html, preview: parseHtml(html, base), endpoint: discoverOembedUrl(html, base) ?? null }
})
const providers = []
for (const domain of [
  'www.youtube.com/watch?v=abc',
  'youtu.be/x',
  'youtube.com/shorts/x',
  'vimeo.com/234',
  'twitter.com/a/status/20',
  'x.com/b/status/30',
  'soundcloud.com/test',
  'open.spotify.com/track/1',
  'codepen.io/user/pen/a',
  'example.org/video/2',
]) {
  for (let i = 0; i < 16; i++) {
    const url = 'https://' + domain + '#a /' + i
    const provider = findProvider(url)
    const width = i % 2 ? 340 : undefined,
      height = i % 3 ? undefined : 130
    providers.push({
      url,
      width,
      height,
      name: provider?.name ?? null,
      endpoint: provider ? buildProviderEndpoint(provider, url, width, height) : null,
    })
  }
}
const sanitization = [
  '<script>abc</script><em>hi</em>',
  "<a href='javascript:void(0)' onclick='x'>OK</a>",
  '<iframe src="https://example.test" onload=foo></iframe>',
  '<IMG src=javascript:test onerror="x">',
  'a<script src="x"/>b',
  '',
].map((html) => ({ html, clean: sanitizeHtml(html) }))
const origin = process.argv[2]
const live = []
for (const fn of [getLinkPreview, oembed]) {
  for (const path of [
    '/page',
    '/go',
    '/none',
    '/broken',
    '/empty',
    '/invalid',
    '/type',
    '/binary',
    '/missing',
    '/cycle',
    '/noheader',
    '/big',
    '/blocked',
    'not a url',
    'file:///tmp/fixture',
    'http://localhost/',
    'https://127.0.0.1/',
    'https://[::1]/',
    'http://demo.internal/',
  ]) {
    const url = path.startsWith('/') ? origin + path : path
    const allowPrivateNetworks = path.startsWith('/') && path !== '/blocked'
    const options = {
      maxWidth: 320,
      maxHeight: 240,
      allowPrivateNetworks,
      maxBodyBytes: 512,
      maxRedirects: 2,
      fetch: globalThis.fetch,
    }
    let result
    try {
      result = await fn(url, options)
    } catch (e) {
      result = { code: e.code, message: e.message, url: e.url }
    }
    live.push({ url, allowPrivateNetworks, embed: fn === oembed, result })
  }
}
process.stdout.write(JSON.stringify({ base, parsed, providers, sanitization, live }))
