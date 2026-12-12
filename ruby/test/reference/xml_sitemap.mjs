import { createProvider, xmlElement, xmlSelfClosing, toRFC822 } from '@molecule/api-sitemap-xml'
const link = 'https://example.test/one?a=b&c=d'
const title = 'ü \' < > & "'
const updated = '2024-07-12T12:15:00+02:00'
const author = { name: 'Writer', email: 'author@example.test', uri: link }
const categories = ['news', title]
const common = { link, title, description: 'text', categories }
const urls = [
  {
    loc: link,
    priority: 0,
    changefreq: 'weekly',
    lastmod: updated,
    alternates: [{ hreflang: 'es', href: link }],
    images: [{ loc: link, title, caption: 'here' }, { loc: link }],
  },
  { loc: 'https://example.test' },
]
const rss = {
  ...common,
  language: 'en',
  items: [
    { ...common, author: 'Writer', pubDate: updated },
    { ...common, guid: 'item' },
  ],
}
const atom = {
  ...common,
  subtitle: 'example',
  author,
  updated,
  id: 'feed',
  entries: [
    { ...common, author, updated, content: '<p>Text</p>', summary: 'summary' },
    { ...common, id: '1' },
  ],
}
const index = urls.map((url) => url.loc)
const results = []
for (const options of [{}, { pretty: true }, { pretty: true, xslUrl: link }]) {
  const provider = createProvider(options)
  for (const url of urls) provider.addUrl(url)
  results.push([
    options,
    await provider.generate(),
    await provider.generate(),
    await provider.generateIndex(index),
    await provider.rss(rss),
    await provider.atom(atom),
  ])
}
const helpers = [
  xmlElement('a', title, { href: link }),
  xmlSelfClosing('br', {}),
  toRFC822('invalid'),
]
console.log(JSON.stringify({ urls, index, rss, atom, results, helpers }))
