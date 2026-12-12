import { readFileSync, writeFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
const read = (path) =>
  readFileSync(new URL('../../packages/app/features/oauth-' + path, import.meta.url), 'utf8')
const file = new URL('../src/commonMain/composeResources/files/oauth.json', import.meta.url)
const labels = read('buttons-react/src/labels.ts')
const colors = read('buttons-react/src/brand-styles.ts')
const logos = {}
for (const [, id, key, name] of labels.matchAll(
  /(\w+): \{ key: '([^']+)', default: '([^']+)' \}/g,
)) {
  const component = id === 'x' ? 'Twitter' : name
  const source = read('logos-react/src/' + component + 'Logo.tsx')
  assert(source.includes('viewBox="0 0 24 24"'))
  const constants = Object.fromEntries(
    Array.from(source.matchAll(/const (\w+) =\s*'([^']+)'/g), (m) => [m[1], m[2]]),
  )
  const brand = colors
    .split('\n')
    .find((line) => line.trimStart().startsWith(id + ': { background:'))
  const palette = Object.fromEntries(
    Array.from(brand.matchAll(/(\w+): '(#[\da-f]+)'/gi), (m) => [m[1], m[2]]),
  )
  assert(palette.color && palette.background)
  const layers = Array.from(source.matchAll(/<(Path|Rect)\s+([^>]*?)\/>/g), ([, kind, attrs]) => {
    let path = attrs.match(/\bd="([^"]+)"/)?.[1] ?? constants[attrs.match(/\bd=\{(\w+)\}/)?.[1]]
    if (kind === 'Rect') {
      const { x, y, width, height } = Object.fromEntries(
        Array.from(attrs.matchAll(/(\w+)=\{([\d.]+)\}/g), (m) => [m[1], m[2]]),
      )
      path = 'M' + x + ' ' + y + 'h' + width + 'v' + height + 'h-' + width + 'z'
    }
    assert(path?.startsWith('M') && !path.includes('undefined'), id)
    const fill =
      attrs.match(/#[\da-f]{3,6}/i)?.[0] ?? source.match(/const fill = .*'(#[\da-f]+)'/i)?.[1]
    const alpha = Number(attrs.match(/opacity=\{([\d.]+)\}/)?.[1] ?? 1)
    return { path, fill, alpha }
  })
  const split = source.includes('{isMono ? <Path') || source.includes('{isMono ? (')
  const index = id === 'microsoft' ? 4 : 1
  const mono = (split ? layers.slice(0, index) : layers).map(({ path, alpha }) => ({ path, alpha }))
  const brandLayers = split ? layers.slice(index) : layers
  assert(mono.length && brandLayers.length)
  logos[id] = { name, key, ...palette, mono, brand: brandLayers }
}
assert.equal(Object.keys(logos).length, 11)
const json = JSON.stringify(logos, null, 2) + '\n'
if (process.argv.includes('--check'))
  assert.equal(readFileSync(file, 'utf8'), json, 'Run node scripts/sync-oauth.mjs')
else writeFileSync(file, json)
console.log(Object.keys(logos).length + ' OAuth provider identities')
