import { createProvider } from '@molecule/api-sitemap-xml'
import { provider, words, shingles } from '@molecule/api-text-provenance-overlap'
const text = '<Hello "there" & it\'s here>'
const link = 'https://example.test/x?a=b&c=d'
const urls = [
  {
    loc: link,
    lastmod: '2026-03-01',
    priority: 0,
    changefreq: 'daily',
    alternates: [{ hreflang: 'es', href: link }],
    images: [{ loc: link, title: text, caption: text }, { loc: link }],
  },
  { loc: 'https://example.test', priority: 0.9 },
]
const date = '2026-03-01T10:11:12.000Z'
const author = { name: text, email: 'a@example.test', uri: link }
const rss = {
  title: text,
  description: 'desc',
  link,
  language: 'en',
  items: [
    {
      title: text,
      description: text,
      link,
      pubDate: date,
      author: text,
      categories: ['one', text],
    },
    { title: 'Two', link, description: '', guid: 'guid', pubDate: '2025-01-02' },
  ],
}
const atom = {
  title: text,
  subtitle: text,
  id: 'id',
  link,
  author,
  updated: date,
  entries: [
    {
      title: text,
      link,
      updated: date,
      summary: text,
      content: text,
      author,
      categories: ['first', text],
    },
    { title: text, id: 'second', link },
  ],
}
const xml = []
for (const pretty of [true, false]) {
  for (const config of [{ pretty }, { pretty, xslUrl: link }]) {
    const p = createProvider(config)
    for (const url of urls) p.addUrl(url)
    const map = await p.generate()
    const empty = await p.generate()
    p.addUrl(urls[1])
    xml.push({
      config,
      map,
      empty,
      simple: await p.generate(),
      index: await p.generateIndex(urls.map((u) => u.loc)),
      rss: await p.rss(rss),
      atom: await p.atom(atom),
    })
  }
}
const sessions = [
  {
    model: 'a',
    turns: [
      { role: 'user', text: 'red green and blue echo' },
      {
        role: 'assistant',
        text: 'red green and blue echo a nearby house stands alone',
        files: [{ text: 'new file with extra words' }],
      },
      { role: 'user', text: 'continue' },
      { role: 'assistant', text: 'single new line', files: [], model: 'b' },
    ],
  },
  {
    turns: [
      { role: 'assistant', text: 'a nearby house stands alone', files: [] },
      { role: 'user', text: 'please' },
      { role: 'assistant', text: 'a nearby house stands alone', files: [], model: 'c' },
    ],
  },
]
const paragraphs = [
  '',
  'red green',
  'new line',
  'alone',
  'single new line',
  'red green and blue echo a nearby house',
  'a nearby [house](https://a) stands **alone**',
  'new file with extra words',
  'a nearby house + original words over here',
  '１ Ⅳ É 中文 🎯 ![Test](url) https://foo.com/a',
  'red green and blue echo',
]
const cases = []
for (const minAiShare of [0, 0.3, 0.5, 1])
  for (const inputs of [sessions, sessions.slice(0, 1), []]) {
    const input = { sessions: inputs, paragraphs, options: { minAiShare } }
    cases.push({ input, output: provider.attribute(input) })
  }
console.log(
  JSON.stringify({
    xml,
    urls,
    rss,
    atom,
    cases,
    tokens: paragraphs.map((text) => ({
      text,
      words: words(text),
      shingles: shingles(words(text)),
      pairs: shingles(words(text), 2),
    })),
  }),
)
