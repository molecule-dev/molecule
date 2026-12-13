import { readFileSync, writeFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'
const read = (path) =>
  readFileSync(
    new URL('../../packages/app/bonds/icons/molecule/src/icons/' + path, import.meta.url),
    'utf8',
  )
const file = new URL('../src/commonMain/composeResources/files/icons.json', import.meta.url)
function shapes(svg) {
  const paths = []
  let transform = [1, 0, 0]
  const width = Number(svg.match(/stroke-width="([\d.]+)"/)?.[1] ?? 0)
  for (const [, tag, attrs] of svg.matchAll(/<(\w+)\s+([^>]+)>/g)) {
    const props = Object.fromEntries(
      Array.from(attrs.matchAll(/([\w-]+)="([^"]*)"/g), (m) => [m[1], m[2]]),
    )
    if (tag === 'g') {
      if (props.transform) {
        const [, op, raw] = props.transform.match(/^(matrix|translate)\((.+)\)$/)
        const numbers = raw.split(' ').map(Number)
        if (op === 'matrix') {
          const [xx, xy, yx, yy, x, y] = numbers
          assert(xx === yy && xy === 0 && yx === 0)
          transform = [xx, x, y]
        } else transform = [1, ...numbers]
      }
      continue
    }
    const [scale, x, y] = transform
    const layer = { scale, x, y, fill: props.fill ?? 'currentColor' }
    if (tag === 'path') layer.d = props.d
    else if (tag === 'polygon') layer.d = 'M' + props.points + 'Z'
    else if (tag === 'line') {
      layer.d = 'M' + props.x1 + ' ' + props.y1 + 'L' + props.x2 + ' ' + props.y2
      layer.width = width
    } else if (tag === 'circle') {
      const { cx, cy, r } = props
      layer.d =
        'M' +
        (Number(cx) - Number(r)) +
        ' ' +
        cy +
        'a' +
        r +
        ' ' +
        r +
        ' 0 1 0 ' +
        2 * r +
        ' 0a' +
        r +
        ' ' +
        r +
        ' 0 1 0 ' +
        -2 * r +
        ' 0z'
      layer.width = width
    } else throw Error('Unsupported icon geometry ' + tag)
    assert(layer.d && !layer.d.includes('undefined'))
    paths.push(layer)
  }
  return paths
}
const catalog = {}
for (const [, fileName] of read('index.ts').matchAll(/export \* from '\.\/([\w-]+)\.js'/g)) {
  const source = read(fileName + '.ts')
  const [, name, body] = source.match(/export const (\w+): IconData = (\{[\s\S]+\})\s*$/)
  const key = name.replace(/[A-Z]/g, (l) => '-' + l.toLowerCase())
  const svg = body.match(/svg: `([^`]+)`/)?.[1]
  const json = body
    .replace(/svg: `[^`]+`/, "svg: ''")
    .replace(/(\w+):\s/g, '"$1": ')
    .replaceAll("'", '"')
    .replace(/,\s*([\]}])/g, '$1')
  const data = JSON.parse(json)
  if (svg) {
    data.svg = svg
    data.paths = shapes(svg)
  }
  assert(data.paths.length && !catalog[key], key)
  catalog[key] = data
}
assert(Object.keys(catalog).length > 0)
const json = JSON.stringify(catalog, null, 2) + '\n'
if (process.argv.includes('--check'))
  assert.equal(readFileSync(file, 'utf8'), json, 'Run node scripts/sync-icons.mjs')
else writeFileSync(file, json)
console.log(Object.keys(catalog).length + ' icons')
