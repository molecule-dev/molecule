import * as feed from '@molecule/api-feed-rss'
const title = 'Music & "books" <authors> \'🌏\''
const link = 'https://example.test/?a=1&b=2'
const description = 'One ]]> two ]]> <br>'
const basic = { title, link, description, updatedAt: '2024-06-03T03:04:05.321-04:00', items: [] }
const authors = [
  { name: title, url: link, email: 'news@example.test', avatarUrl: link },
  { email: 'guest@example.test' },
]
const categories = ['A', 'B & C']
const itunes = {
  author: title,
  summary: description,
  explicit: false,
  imageUrl: link,
  owner: authors[0],
  categories,
  type: 'serial',
  episode: 0,
  season: 1,
  durationSeconds: 31.9,
}
const article = {
  id: link,
  title,
  link,
  authors,
  itunes,
  summary: description,
  content: '<b>hi</b>\n\n🐱',
  publishedAt: '2020-03-01',
  categories,
  enclosures: [
    { url: link },
    { url: link, type: 'audio/mpeg', length: 490, durationSeconds: 70, title },
  ],
}
const full = {
  ...basic,
  authors,
  itunes,
  categories,
  language: 'de',
  copyright: title,
  feedUrl: link,
  imageUrl: link,
  items: [
    article,
    {
      ...article,
      id: 'post',
      title: '',
      authors: [{ name: title }],
      publishedAt: 'bad',
      updatedAt: basic.updatedAt,
      link: 'data:abc',
      summary: '',
      contentIsHtml: false,
    },
    { id: 'a', title: 'ok' },
  ],
}
const rows = []
for (const f of [basic, full])
  for (const options of [{}, { pretty: false, xmlDeclaration: '' }, { pretty: true }])
    rows.push({
      f,
      options,
      rss: feed.serializeRss2(f, options),
      atom: feed.serializeAtom1(f, options),
      json: feed.serializeJsonFeed(f, options),
    })
const cases = []
for (const cacheTtlMs of [5500, 0]) {
  let calls = 0
  const handle = feed.createFeedHandler({
    cacheTtlMs,
    extensions: { xml: 'rss-2.0' },
    loadFeed: () => {
      calls++
      return full
    },
  })
  const requests = []
  for (const extension of ['RSS', 'xml', 'aTom', 'jsOn', 'bad']) {
    const req = { extension }
    const response = await handle(req)
    requests.push([req, response])
    if (response.status === 200) {
      const match = { ...req, ifNoneMatch: response.headers.ETag }
      requests.push([match, await handle(match)])
    }
  }
  cases.push({ cacheTtlMs, requests, calls })
}
const errors = []
for (const f of [
  null,
  {},
  { title },
  { title, link },
  { ...basic, items: null },
  ...[null, {}, { id: 'x' }].map((i) => ({ ...basic, items: [i] })),
]) {
  try {
    feed.serializeRss2(f)
  } catch (e) {
    errors.push([f, e.message])
  }
}
const strings = [
  '',
  null,
  " \x00a\n &<>'",
  'tel:123',
  'ftp://test',
  'javascript:void(0)',
  '  http://example.test  ',
  '/a?x&y=3',
  description,
].map((v) => [v, feed.escapeXml(v), feed.escapeUrl(v), feed.wrapCdata(v)])
console.log(JSON.stringify({ rows, cases, errors, strings }))
