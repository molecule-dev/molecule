import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { strict as assert } from 'node:assert'
const directory = new URL('../build/dist/wasmJs/productionExecutable/', import.meta.url)
const files = readdirSync(directory).filter((name) => name.endsWith('.wasm'))
assert(files.length, 'Build wasmJsBrowserDistribution first')
for (const name of files) {
  const bytes = readFileSync(new URL(name, directory))
  assert.equal(bytes.readUInt32BE(), 0x0061736d, 'Expected a WebAssembly module')
  // Kotlin/Wasm can include the build machine's absolute source paths in
  // generated metadata for callable references to local or private functions.
  // Published Compose and Skiko artifacts retain upstream source paths.
  // Reject our absolute checkout (including scaffolds with arbitrary names)
  // and paths attached to callable references in this Gradle module.
  const workspace = fileURLToPath(new URL('../', import.meta.url))
  for (const path of [
    workspace,
    "File '<molecule>/",
    "File '<molecule>file:",
    '/kotlin/src/commonMain/kotlin/',
    '/kotlin/src/wasmJsMain/kotlin/',
  ]) {
    for (const encoding of ['utf8', 'utf16le']) {
      for (const segment of [path, path.replaceAll('/', '\\')]) {
        assert(
          !bytes.includes(Buffer.from(segment, encoding)),
          name + ' contains Kotlin source paths. Replace private callable references with lambdas.',
        )
      }
    }
  }
}
console.log(files.length + ' Wasm modules checked for build paths')
