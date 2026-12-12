import { readFile } from 'node:fs/promises'
import {
  parseStackFrames,
  normalizeFrame,
  fingerprintError,
  groupErrors,
} from '@molecule/api-stack-fingerprint'
const { stack } = JSON.parse(
  await readFile(new URL('../apps/molecule_core/priv/contract.json', import.meta.url)),
)
const allGroups = groupErrors(stack.map((row) => row.input))
const groups = groupErrors(
  stack.filter((row) => Object.keys(row.options).length === 0).map((row) => row.input),
)
stack.push({
  input: {
    stack:
      'at eval (eval at foo, test.js:2:5)\n@file:///abc/dist/foo.js:43\nat <anonymous>\nfoo@x > eval:23:4\nfoo@native\nframe unknown',
  },
  options: { topFrames: 2 },
})
const rows = stack.map(({ input, options }) => {
  const frames = parseStackFrames(input.stack)
  return {
    input,
    options,
    frames,
    normalized: frames.map((f) => normalizeFrame(f, options)),
    expected: fingerprintError(input, options),
  }
})
console.log(JSON.stringify({ groups, allGroups, rows }))
