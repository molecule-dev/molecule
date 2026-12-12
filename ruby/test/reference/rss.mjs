import { mock } from 'node:test'
import * as p from '@molecule/api-feed-rss'
mock.timers.enable({ apis: ['Date'], now: 1700000000000 })
const title = 'Music 🎶 & <news> "live"'
const link = 'https://example.org/a?x=3&y=4'
const description = "one ]]> two ]]> three\n'quoted'\u0001"
const updatedAt = '2026-03-08T02:03:04.873-07:00'
const authors = [
  { name: title, email: 'test@example.org', url: link, avatarUrl: link },
  { email: 'test@example.org' },
]
const categories = ['culture & art', 'music']
const enclosures = [
  { url: link, length: 3456.7, type: 'audio/mp3', durationSeconds: 300, title },
  { url: 'file' },
]
const itunes = {
  author: title,
  durationSeconds: 3601.5,
  summary: description,
  explicit: false,
  episode: 0,
  season: 3,
  imageUrl: link,
  type: 'serial',
  owner: authors[0],
  categories,
}
const item = {
  title,
  id: link,
  link,
  summary: description,
  content: description,
  updatedAt,
  publishedAt: updatedAt,
  authors,
  categories,
  enclosures,
  itunes,
}
const base = { title, link, description, updatedAt, items: [] }
const full = {
  ...base,
  authors,
  language: 'de',
  copyright: '©',
  imageUrl: link,
  feedUrl: link,
  itunes,
  categories,
  items: [
    item,
    { ...item, contentIsHtml: false, id: 'not-url', authors: [{ name: title }] },
    { title: '', id: '1', publishedAt: 'bad', summary: '' },
  ],
}
const rows = []
for (const data of [
  base,
  full,
  { ...base, items: [item], link: 'javascript:skip' },
  { ...base, items: [{ ...item, authors: [{}] }] },
  null,
  {},
  { title },
  { title, link, items: [] },
  { ...base, items: null },
  ...[null, {}, { id: '123' }].map((i) => ({ ...base, items: [i] })),
]) {
  for (const [format, fn] of Object.entries({
    'rss-2.0': p.serializeRss2,
    'atom-1.0': p.serializeAtom1,
    'json-feed': p.serializeJsonFeed,
  })) {
    for (const options of [{}, { pretty: false }, { pretty: true, xmlDeclaration: 'custom' }]) {
      let result
      try {
        result = fn(data, options)
      } catch (e) {
        result = [e.format, e.message]
      }
      rows.push({ data, format, options, result })
    }
  }
}
const traces = []
for (const cacheTtlMs of [0, 60500, -1]) {
  let loads = 0,
    errors = 0
  const handler = p.createFeedHandler({
    cacheTtlMs,
    extensions: { xml: 'rss-2.0' },
    loadFeed: () => {
      loads++
      return full
    },
    onError: () => errors++,
  })
  const results = []
  for (const extension of ['RSS', 'xml', 'atom', 'json', 'bogus']) {
    const res = await handler({ extension })
    results.push(res, await handler({ extension, ifNoneMatch: res.headers.ETag }))
  }
  const broken = p.createFeedHandler({ loadFeed: () => null, onError: () => errors++ })
  results.push(await broken({ extension: 'rss' }))
  traces.push({ cacheTtlMs, results, errors, loads })
}
const utils = []
for (const [method, values] of Object.entries({
  toHhMmSs: [-1, 0, 1.5, 60, 3599, 3600, 600000],
  toIso: [updatedAt, 'not a date'],
  toRfc822: [updatedAt, 'not a date'],
  escapeXml: [title, null, description],
  wrapCdata: [title, null, description],
  escapeUrl: [
    'tel:123',
    'data:text',
    ' mailto:user@example.org ',
    'FTP://example.com',
    '/file?x=1&b=2',
  ],
})) {
  for (const value of values) utils.push([method, value, p[method](value)])
}
console.log(JSON.stringify({ full, rows, traces, utils }))
