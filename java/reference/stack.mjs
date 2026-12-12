import {
  parseStackFrames,
  normalizeFrame,
  fingerprintError,
  groupErrors,
} from '@molecule/api-stack-fingerprint'
const inputs = [
  'TypeError: bad\n at Object.read [as load] (file:///tmp/work/src/index.ts:10:4)\n at node:internal/main:23:4',
  'at Module.read (C:\\work\\src\\index.ts:12:8)\r\nat node:internal/main:2:4',
  'load@https://example.invalid/dist/main.abcdef.js:33:1\n@https://example.invalid/app/site.js?x=5:4',
  'at eval (eval at call (/a.js:4:5), <anonymous>:1:2)\nat <anonymous>',
  'Error\nodd stack line\nat Object.<anonymous> (native)',
  'at fn (/private/var/folders/x/y/T/tmp.js:11)',
  'at nested (/node_modules/foo/node_modules/@scope/lib@2.0.0/index.js:2:3)',
  'fn@a.js > eval:foo.js:2:4',
  'at fn (/build/bundle-abc123.js:2:3)',
  '',
  null,
].map((stack, i) => ({ stack, type: 'Example', message: 'issue ' + i }))
const rows = []
for (const options of [
  {},
  { topFrames: 0 },
  { topFrames: 1, includeType: false },
  { topFrames: -1, includeMessage: true },
]) {
  const errors = [...inputs, inputs[4], inputs[4], inputs[0]]
  const groups = groupErrors(errors, options)
  const cases = inputs.map((input) => {
    const frames = parseStackFrames(input.stack)
    return {
      input,
      frames,
      normalized: frames.map((f) => normalizeFrame(f, options)),
      fingerprint: fingerprintError(input, options),
    }
  })
  rows.push({ options, cases, groups })
}
console.log(JSON.stringify(rows))
