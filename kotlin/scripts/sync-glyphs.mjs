import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { strict as assert } from 'node:assert'
import { inflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
const read = (path) =>
  readFileSync(new URL('../../packages/app/bonds/fonts/' + path, import.meta.url))
const resource = (path) => new URL('../src/commonMain/composeResources/' + path, import.meta.url)
function sync(path, content) {
  const target = resource(path)
  if (process.argv.includes('--check')) {
    assert(
      readFileSync(target).equals(Buffer.from(content)),
      'Run node scripts/sync-glyphs.mjs for ' + path,
    )
  } else {
    mkdirSync(new URL('.', target), { recursive: true })
    writeFileSync(target, content)
  }
}
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
// WOFF 1 contains individually deflated sfnt tables. Rebuild the table
// directory and checksum adjustment so Android can use the same TrueType face.
function unpack(font) {
  assert.equal(font.toString('ascii', 0, 4), 'wOFF')
  assert.equal(font.readUInt32BE(4), 0x10000)
  const count = font.readUInt16BE(12)
  const power = Math.floor(Math.log2(count))
  const ttf = Buffer.alloc(font.readUInt32BE(16))
  ttf.writeUInt32BE(0x10000, 0)
  ttf.writeUInt16BE(count, 4)
  ttf.writeUInt16BE(16 << power, 6)
  ttf.writeUInt16BE(power, 8)
  ttf.writeUInt16BE(count * 16 - (16 << power), 10)
  let offset = 12 + count * 16
  let checksum
  for (let i = 0; i < count; i++) {
    const entry = 44 + i * 20
    const source = font.readUInt32BE(entry + 4)
    const length = font.readUInt32BE(entry + 8)
    const original = font.readUInt32BE(entry + 12)
    const packed = font.subarray(source, source + length)
    const bytes = length === original ? packed : inflateSync(packed, { maxOutputLength: original })
    assert.equal(bytes.length, original)
    const dest = 12 + i * 16
    ttf.writeUInt32BE(font.readUInt32BE(entry), dest)
    ttf.writeUInt32BE(font.readUInt32BE(entry + 16), dest + 4)
    ttf.writeUInt32BE(offset, dest + 8)
    ttf.writeUInt32BE(original, dest + 12)
    bytes.copy(ttf, offset)
    if (font.toString('ascii', entry, entry + 4) === 'head') checksum = offset + 8
    offset += (original + 3) & ~3
  }
  assert.equal(offset, ttf.length)
  assert(checksum)
  ttf.writeUInt32BE(0, checksum)
  let sum = 0
  for (let i = 0; i < ttf.length; i += 4) sum = (sum + ttf.readUInt32BE(i)) >>> 0
  ttf.writeUInt32BE((0xb1b0afba - sum) >>> 0, checksum)
  return ttf
}
const source = read('material-symbols/src/glyphs.data.ts').toString()
assert(source.includes(digest(read('material-symbols/fonts/MaterialSymbolsOutlined.woff2'))))
for (const [id, suffix] of [
  ['outlined', ''],
  ['filled', '-Filled'],
]) {
  sync(
    'font/glyph_symbols_' + id + '.ttf',
    read('material-symbols/fonts/MaterialSymbolsOutlined' + suffix + '.ttf'),
  )
}
sync(
  'files/glyphs/material.txt',
  source
    .match(/GLYPH_ENTRIES =\s*'([^']+)'/)[1]
    .split(';')
    .join('\n') + '\n',
)
sync(
  'files/glyphs/material-license.txt',
  read('material-symbols/LICENSE')
    .toString()
    .replace(/[ \t]+$/gm, '')
    .trim() + '\n',
)
const css = read('ionicons/src/utility-css.ts').toString()
const banner = css.match(/\/\*![\s\S]*?\*\//)[0].replaceAll('\\n', '\n')
sync('files/glyphs/ionicons-notice.txt', banner + '\n')
const glyphs = Array.from(
  css.matchAll(/\.ion-([\w-]+):before \{ content: "\\\\([\da-f]+)";/gi),
  (m) => m[1] + ':' + m[2],
)
assert(glyphs.length > 0)
sync('files/glyphs/ionicons.txt', glyphs.join('\n') + '\n')
sync('font/glyph_ionicons.ttf', unpack(read('ionicons/font-sources/ionicons.woff')))
// The original ionicons@2.0.1 license accompanies the upstream WOFF.
assert.equal(
  digest(readFileSync(resource('files/glyphs/ionicons-license.txt'))),
  '5407c91b6c8b7305f72aec4ee5ffb99b32ed9a5413c19cf3cd1b94354d2645e8',
)
console.log(glyphs.length + ' Ionicons, outlined and filled Material Symbols')
