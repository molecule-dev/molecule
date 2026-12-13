import * as xml from '@molecule/api-sitemap-xml'
const rows = []
for (const pretty of [false, true])
  for (const xslUrl of [undefined, 'https://test.example/x?a=1&b=2'])
    for (const count of [0, 1, 2, 3]) {
      const config = { pretty, xslUrl }
      const provider = xml.createProvider(config)
      const link = 'https://test.example/a?q=1&b=2'
      const title = 'A < B & "C" > D\'s 東京'
      const updated = '2024-02-29T11:23:02+02:00'
      const author = { name: title, email: 'user@example.org', uri: link }
      const urls = [
        { loc: link, priority: 0 },
        {
          loc: link + '/de',
          lastmod: updated,
          changefreq: 'daily',
          priority: 0.8,
          alternates: [
            { hreflang: 'es', href: link },
            { hreflang: 'en', href: link },
          ],
        },
        { loc: link, images: [{ loc: link, caption: title, title }, { loc: link }] },
      ].slice(0, count)
      const maps = urls.map((u) => u.loc)
      for (const url of urls) provider.addUrl(url)
      const index = await provider.generateIndex(maps)
      const sitemap = await provider.generate()
      const empty = await provider.generate()
      const items = [
        { title, link, description: 'hi' },
        { title, link, guid: title, author: 'abc', pubDate: updated, categories: [title, 'other'] },
        { title, link, description: '', pubDate: 'not-valid' },
      ].slice(0, count)
      const entries = [
        { title, link, content: '<i>text</i>' },
        { title, link, id: 'abc', summary: title, author, categories: ['a', title], updated },
        { link, title },
      ].slice(0, count)
      const rssFeed = { title, link, description: 'full', items, ...(count && { language: 'en' }) }
      const atomFeed = {
        title,
        link,
        id: 'feed',
        entries,
        ...(count && { updated, author, subtitle: title }),
      }
      const rss = await provider.rss(rssFeed)
      const atom = await provider.atom(atomFeed)
      rows.push({ config, urls, maps, rssFeed, atomFeed, index, sitemap, empty, rss, atom })
    }
console.log(JSON.stringify(rows))
