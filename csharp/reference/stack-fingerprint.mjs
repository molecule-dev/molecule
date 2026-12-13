import {
  fingerprintError,
  groupErrors,
  normalizeFrame,
  parseStackFrames,
} from '@molecule/api-stack-fingerprint'

const v8Stack = [
  'TypeError: Cannot read properties of undefined',
  '    at Object.handleRequest [as run] (file:///Users/alice/repo/src/handlers/user.abc123def.js?t=99:42:17)',
  '    at new Worker (C:\\Users\\bob\\app\\node_modules\\@scope\\pkg@1.2.3\\dist\\worker-deadbeef12.mjs:10:4)',
  '    at eval (eval at outer (/private/var/folders/xx/yy/T/run/index.js:1:1), <anonymous>:2:3)',
  '    at /var/folders/aa/bb/T/src/bare.js:7:8',
  '    at <anonymous>',
  '    at Array.forEach (native)',
  '    at node:internal/timers:512:7',
].join('\n')

const mozStack = [
  'handle@https://app.example/app/main.abcdef12.js?v=1:12:34',
  '@https://app.example/lib/outer.js line 1 > eval:5:6',
  'unparseable custom line here',
].join('\n')

const v8Frames = parseStackFrames(v8Stack)
const mozFrames = parseStackFrames(mozStack)
const inputs = [
  { type: 'TypeError', message: 'msg 1', stack: v8Stack },
  {
    type: 'TypeError',
    message: 'msg 2',
    stack: v8Stack.replace('/Users/alice/repo/', '/home/ci/work/').replace(':42:17', ':99:1'),
  },
  { type: 'RangeError', message: 'out of range', stack: mozStack },
  { type: 'Error', message: 'bare only' },
  { type: 'Error', message: 'bare only' },
  { type: 'Error', message: 'bare only' },
  {},
]

console.log(
  JSON.stringify({
    v8Frames,
    mozFrames,
    emptyFrames: parseStackFrames(''),
    v8Normalized: v8Frames.map((f) => normalizeFrame(f)),
    mozNormalized: mozFrames.map((f) => normalizeFrame(f)),
    customNormalized: normalizeFrame(v8Frames[0], {
      pathNormalizers: [(p) => p.replace(/^src\//, 'custom/')],
    }),
    fingerprintsDefault: inputs.map((i) => fingerprintError(i)),
    fingerprintsWithMsg: inputs.map((i) =>
      fingerprintError(i, { topFrames: 2, includeType: true, includeMessage: true }),
    ),
    fingerprintsNoType: inputs.map((i) => fingerprintError(i, { includeType: false })),
    grouped: groupErrors(inputs),
  }),
)
