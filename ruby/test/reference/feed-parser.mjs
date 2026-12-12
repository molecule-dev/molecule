import { detectFeedFormat, parseFeed, sanitizeHtml } from '@molecule/api-feed-rss-parser'
import { serializeFeed } from '@molecule/api-feed-rss'
const title = 'Music 🎶 & news'
const link = 'https://example.org/a?x=3&y=4'
const description = '<style>p{color:red}</style><p onclick="test">hello</p><script>1</script>'
const updatedAt = '2026-03-08T02:03:04.873-07:00'
const authors = [{ name: title, email: 'test@example.org', url: link, avatarUrl: link }]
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
const bodies = [
  '',
  '   ',
  'unknown',
  '<rss/>',
  '<feed/>',
  '<RDF/>',
  '[]',
  '{}',
  '<rdf:RDF xmlns:rdf="urn:rdf" xmlns:dc="urn:dc"><channel><title>Channel</title><dc:language>en</dc:language></channel><item><title>Text</title><dc:date>' +
    updatedAt +
    '</dc:date><dc:subject>art</dc:subject><category>news</category></item></rdf:RDF>',
  '<feed><title>Sample</title><entry><link href="alt"/><category label="tag"/><issued>' +
    updatedAt +
    '</issued><author><email>a@example.org</email></author></entry></feed>',
  JSON.stringify({
    title: 'Feed',
    author: 'Guest',
    items: [
      null,
      1,
      { external_url: 'here', author: { url: 'x' } },
      { title: 'generated', tags: [2, 'a', ''], attachments: [{}, null] },
    ],
  }),
  '<rss><channel><title>NS</title><item><dc:creator>Bob</dc:creator><title>T</title><pubDate>2026-03-08</pubDate></item></channel></rss>',
  '<rss><channel><title>BadDate</title><item><title>T</title><pubDate>March</pubDate></item></channel></rss>',
  JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'ArrAuthor',
    authors: [[{ name: 'Nested' }]],
    items: [{ id: '1', title: 'One', authors: [[{ name: 'Inner' }]] }],
  }),
]
for (const format of ['rss-2.0', 'atom-1.0', 'json-feed'])
  for (const data of [base, full]) bodies.push(serializeFeed(data, format))
for (const time of ['1', '02:34', '1:02:03', '9:8:7:6', 'oops', '1:3.5'])
  bodies.push(
    '<rss xmlns:itunes="urn:itunes"><channel><item><title>Episode</title><author>Author</author><itunes:category text="Music"/><enclosure url="file" length="-1"/><itunes:duration>' +
      time +
      '</itunes:duration></item></channel></rss>',
  )
const rows = []
for (const body of bodies)
  for (const options of [{}, { sanitizeHtml: false }]) {
    let result
    try {
      result = parseFeed(body, options)
    } catch (e) {
      result = { error: e.message, format: e.format }
    }
    rows.push({ body, options, result, detected: detectFeedFormat(body) ?? null })
  }
const html = [
  description,
  '<p onload=test>Hello</p>',
  '<img src="javascript:noop">',
  '<STYLE>\nexample\n</STYLE>word',
  '<script>x</script foo>y',
  'simple',
].map((value) => [value, sanitizeHtml(value)])
console.log(JSON.stringify({ rows, html }))
