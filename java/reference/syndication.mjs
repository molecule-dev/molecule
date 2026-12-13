import * as p from '@molecule/api-feed-rss'
const now = 1780000000123
let time = now
const Native = Date
globalThis.Date = class extends Native {
  constructor(...args) {
    super(...(args.length ? args : [time]))
  }
  static now() {
    return time
  }
}
const title = 'Music & "Drama" <楽> 🌎',
  summary = "]]> <a>']]>&\n\nHello!"
const updatedAt = '2026-03-04T19:21:02.321-05:00'
const link = 'https://example.test/a?b=c&d=e'
const rows = [],
  errors = [],
  handlers = []
for (let n = 0; n < 36; n++) {
  const authors = [
    {
      name: n % 3 ? title : '',
      email: n % 4 ? 'one@example.test' : undefined,
      url: n % 3 ? link : 'javascript:void(0)',
      avatarUrl: 'logo',
    },
    { name: 'Two' },
  ]
  const categories = ['news', 'test<"']
  const itunes = { author: title, explicit: n % 2 === 0, summary, imageUrl: 'logo&' }
  const item = {
    id: n % 2 ? link : String(n),
    title,
    link: n % 3 ? link : 'mailto:info@example.test',
    summary: n % 2 ? summary : '',
    content: summary,
    contentIsHtml: n % 2 === 0,
    authors,
    categories,
    publishedAt: n % 2 ? 'bad' : '2026-02-20',
    updatedAt: n % 3 ? updatedAt : undefined,
    itunes: { ...itunes, durationSeconds: n * 540.25, episode: n, season: 0 },
    enclosures: [
      { url: link, length: n * 0.25, title, type: 'audio/mp3', durationSeconds: 123 },
      { url: 'second' },
    ],
  }
  const data = {
    title,
    link,
    description: summary,
    items: [{ id: 'xyz', title: '' }, item],
    updatedAt: n % 2 ? updatedAt : undefined,
    ...(n % 3
      ? {
          authors,
          categories,
          copyright: '©',
          imageUrl: n % 4 ? link : 'data:img',
          feedUrl: link,
          language: 'en',
          itunes: {
            ...itunes,
            type: 'serial',
            owner: { name: title, email: 'test@example.test' },
            categories,
          },
        }
      : {}),
  }
  const options = { pretty: n % 4 ? !!(n % 2) : undefined, xmlDeclaration: n % 3 ? undefined : '' }
  rows.push({
    data,
    options,
    rss: p.serializeRss2(data, options),
    atom: p.serializeAtom1(data, options),
    json: p.serializeJsonFeed(data, options),
  })
}
for (const format of Object.keys(p.FEED_CONTENT_TYPES)) {
  for (const data of [
    null,
    {},
    { title },
    { title, link },
    ...[undefined, [null], [{}], [{ id: 'id' }]].map((items) => ({
      title,
      link,
      description: 'x',
      items,
    })),
  ]) {
    try {
      p.serializeFeed(data, format)
    } catch (e) {
      errors.push({ data, format, message: e.message })
    }
  }
}
for (const ttl of [0, 1500, -1, undefined]) {
  time = now
  let loads = 0,
    failures = 0
  const handle = p.createFeedHandler({
    cacheTtlMs: ttl,
    extensions: { xml: 'rss-2.0' },
    loadFeed: async () => {
      if (++loads === 3) throw new Error('test')
      return rows[1].data
    },
    onError: () => failures++,
  })
  const calls = []
  let etag
  for (const [extension, elapsed] of [
    ['xyz', 0],
    ['rss', 0],
    ['XML', 1500],
    ['xml', 1501],
    ['json', 1502],
    ['atom', 1503],
    ['atom', 1504],
    ['rss', 60000],
    ['rss', 60001],
  ]) {
    time = now + elapsed
    const req = { extension, ifNoneMatch: etag }
    const result = await handle(req)
    etag = result.headers.ETag
    calls.push({ req, time, result, loads, failures })
  }
  handlers.push({ ttl, calls })
}
console.log(JSON.stringify({ now, rows, errors, handlers }))
