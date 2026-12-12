import {
  parseStackFrames,
  normalizeFrame,
  fingerprintError,
  groupErrors,
} from '@molecule/api-stack-fingerprint'
const traces = [
  null,
  '',
  'TypeError: one',
  '\r\n   \t',
  'Error\nat Object.run [as next] (/var/v1/src/main.a4e9be.js:123:4)\n at <anonymous>\nat fs (node:fs:13:7)\nat Object.call (native)\nunknown raw frame',
  'run@https://example.org/src/main.js:13:7\n@file:///abc/dist/chunk-abcdef.js:17',
  'at Module.run (file:///var/src/main.js:1:2)',
  'at eval (eval at run (foo.js:1:5), <anonymous>:12:3)',
  'a@a.js > eval:demo:3:7\n@node:timer:4',
  'at Node.<anonymous> (C:\\Projects\\app\\alpha.js:6)\r\nat /root/lib/test.js?hash:3:6',
  'at fn (/private/var/folders/ab/cd/T/tmp.js:20)\nat fn (/dir/node_modules/foo@1.2.3/node_modules/@scope/name@2.0.0/lib/main.js:4:5)',
  'at first (native)\nat second (hello)\nat third (third)\nat four (four)\nat five (five)\nat six (six)',
  'at /src/main.js:45:3\nat <anonymous>\nnonstandard@',
  'at abc (a.js:3:4)\n    at fn (b.js:5:6)',
]
const inputs = traces.flatMap((stack, i) => [
  { type: 'Error', message: 'msg', stack, id: i },
  { type: 'Error', message: 'new', stack, id: i },
])
const rows = traces.map((stack) => {
  const parsed = parseStackFrames(stack)
  return {
    stack,
    parsed,
    normalized: parsed.map((f) => normalizeFrame(f)),
    custom: parsed.map((f) =>
      normalizeFrame(f, { pathNormalizers: [(s) => s.toUpperCase(), (s) => 'prefix/' + s] }),
    ),
  }
})
const cases = [
  {},
  { includeMessage: true },
  { includeType: false, topFrames: 0 },
  { topFrames: -1 },
  { topFrames: 1 },
  { includeMessage: true, includeType: false, topFrames: 9 },
].map((options) => ({
  options,
  hashes: inputs.map((i) => fingerprintError(i, options)),
  groups: groupErrors(inputs, options),
}))
console.log(JSON.stringify({ inputs, rows, cases }))
