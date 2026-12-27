---
'@molecule/api-sitemap': minor
'@molecule/api-sitemap-xml': minor
---

Add optional `lastBuildDate` to `RSSFeed` and emit `<lastBuildDate>` in XML RSS output only when explicitly provided so feed generation stays deterministic.
