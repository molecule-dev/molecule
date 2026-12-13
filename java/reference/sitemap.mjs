import * as xml from '@molecule/api-sitemap-xml'
const title = '東京 <&"\\\'>',
  link = 'https://example.test/a?b=1&c=2',
  date = '2026-03-01T04:05:06.000Z',
  author = { name: title, email: 'user@example.test', uri: link }
const urls = [
  {
    loc: link,
    lastmod: date,
    priority: 1,
    changefreq: 'daily',
    alternates: [{ hreflang: 'pt', href: link }],
    images: [{ loc: link, title, caption: 'Photo' }],
  },
  { loc: '/', priority: 0 },
]
const rss = {
  title,
  description: title,
  link,
  language: 'en',
  items: [
    { title, link, description: 'text', pubDate: date, author: title, categories: ['one', title] },
    { title, link, description: title },
  ],
}
const atom = {
  title,
  link,
  id: link,
  subtitle: title,
  author,
  updated: date,
  entries: [
    {
      title,
      link,
      summary: title,
      content: '<p>Text</p>',
      author,
      categories: [title],
      updated: date,
    },
    { title, link },
  ],
}
const out = []
for (const pretty of [true, false]) {
  const p = xml.createProvider({ pretty, xslUrl: link })
  urls.forEach((u) => p.addUrl(u))
  out.push(
    await p.generate(),
    await p.generate(),
    await p.generateIndex([link, '/']),
    await p.rss(rss),
    await p.atom(atom),
  )
}
out.push(
  xml.escapeXml(title),
  xml.xmlElement('el', title, { a: title }),
  xml.xmlSelfClosing('link', { a: title }),
  xml.toISODate(new Date(date)),
  xml.toRFC822(date),
  xml.joinLines(['a', '', 'b'], ' ', 3),
)
console.log(JSON.stringify({ urls, rss, atom, out }))
