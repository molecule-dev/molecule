import * as config from '@molecule/api-config'
import { createProvider as env } from '@molecule/api-config-env'
import * as sitemap from '@molecule/api-sitemap'
import { createProvider as xml } from '@molecule/api-sitemap-xml'
const values = {
  a: '0x10',
  b: 'yes',
  c: 'TRUE',
  d: '  ',
  e: '-1.25e2',
  f: '{"x":[1,2]}',
  g: 'null',
  h: '',
  i: 'bad',
  j: '0',
  k: '0o17',
  l: '0b110',
}
const schema = [
  { key: 'missing', required: true },
  { key: 'i', type: 'number', pattern: '^[0-9]+$', enum: ['0', '1'] },
  { key: 'b', type: 'boolean' },
  { key: 'c', type: 'boolean' },
  { key: 'd', type: 'json' },
  { key: 'a', type: 'number', max: 10 },
  { key: 'e', type: 'number', min: 0 },
]
const missing = (fn) => {
  try {
    fn()
  } catch (e) {
    return e.message
  }
  throw new Error('expected exception')
}
const checks = [config.hasProvider(), missing(() => config.getProvider())]
config.setProvider({})
checks.push(missing(() => config.validate([])))
const provider = env({ ...values })
config.setProvider(provider)
checks.push(
  config.hasProvider(),
  config.getProvider() === provider,
  config.getRequired('b'),
  missing(() => config.getRequired('missing')),
)
for (const key of [...Object.keys(values), 'missing']) {
  checks.push([
    config.has(key),
    config.get(key, 3),
    config.getString(key, 'fallback'),
    config.getNumber(key, 11),
    config.getBoolean(key, true),
    config.getJson(key, 'bad-json'),
  ])
}
checks.push(config.validate([]), config.validate(schema))
provider.set('flag', false)
provider.set('array', [1, 2, null])
checks.push(provider.getAll())
const loc = 'https://example.org/a?x=1&b=2'
const title = 'A & B "<test>" ' + String.fromCharCode(39)
const updated = '2024-06-07T04:05:06.000Z'
const url = {
  loc,
  priority: 0,
  lastmod: updated,
  changefreq: 'daily',
  alternates: [{ hreflang: 'es', href: loc }],
  images: [{ loc, title, caption: title }],
}
const common = { title, link: loc, categories: ['topic', title] }
const author = { name: 'Al', email: 'a@example.org', uri: loc }
const feed = {
  title,
  description: title,
  link: loc,
  items: [
    { ...common, description: title, pubDate: updated, author: 'Al' },
    { title, link: loc, description: '' },
  ],
  language: 'en',
}
const atom = {
  title,
  link: loc,
  id: loc,
  updated,
  author,
  subtitle: 'Hi',
  entries: [{ ...common, updated, summary: title, content: '<p>Text</p>', author }],
}
const maps = [sitemap.hasProvider(), missing(() => sitemap.getProvider())]
for (const pretty of [false, true]) {
  const p = xml({ pretty, xslUrl: loc })
  sitemap.setProvider(p)
  sitemap.addUrl(url)
  sitemap.addUrl({ loc })
  maps.push(
    sitemap.hasProvider(),
    sitemap.getProvider() === p,
    await sitemap.generate(),
    await sitemap.generate(),
    await sitemap.generateIndex([loc, loc]),
    await sitemap.rss(feed),
    await sitemap.atom(atom),
  )
}
process.stdout.write(JSON.stringify({ values, schema, checks, loc, url, feed, atom, maps }))
