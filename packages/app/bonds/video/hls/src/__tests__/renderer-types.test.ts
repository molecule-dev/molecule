import { fileURLToPath } from 'node:url'

import ts from 'typescript'
import { expect, it } from 'vitest'

function compile(
  name: string,
  condition: 'browser' | 'react-native',
  lib = ['lib.es2022.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
) {
  const file = fileURLToPath(new URL(`../../type-fixtures/${name}.ts`, import.meta.url))
  const program = ts.createProgram([file], {
    noEmit: true,
    strict: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ES2022,
    lib,
    types: [],
    customConditions: [condition],
  })
  return ts.getPreEmitDiagnostics(program).map(({ code, messageText }) => ({
    code,
    message: ts.flattenDiagnosticMessageText(messageText, '\n'),
  }))
}

it('accepts the generated HLS bond on the web and rejects it on React Native', () => {
  expect(compile('bond', 'browser')).toEqual([])
  expect(compile('bond', 'react-native')).toEqual([
    {
      code: 2345,
      message: expect.stringMatching(
        /Property 'View' is missing .+ required in type 'NativeVideoProvider/,
      ),
    },
  ])
}, 15_000)

it('checks an alternate device factory and its session-specific view without DOM declarations', () => {
  expect(compile('native-bond', 'react-native', ['lib.es2022.d.ts'])).toEqual([])
}, 15_000)

it('requires a DOM element or ID in browser playback configs', () => {
  expect(compile('browser-host', 'browser')).toEqual([
    { code: 2345, message: expect.stringContaining("Property 'container' is missing") },
    {
      code: 2322,
      message: expect.stringContaining(
        "Type '{}' is not assignable to type 'string | HTMLElement'",
      ),
    },
  ])
}, 15_000)

it('rejects a browser config already carrying a DOM container in a device factory', () => {
  expect(compile('device-host', 'react-native')).toEqual([
    {
      code: 2345,
      message: expect.stringContaining("Types of property 'container' are incompatible"),
    },
  ])
}, 15_000)
