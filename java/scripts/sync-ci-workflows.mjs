import { format } from 'prettier'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'

import {
  commonSteps,
  workflows,
} from '../../packages/api/ci/github-actions/src/workflows/workflows.ts'

const output = new URL('../core/src/main/resources/dev/molecule/workflows.json', import.meta.url)
const options = Object.fromEntries(
  [
    'appDir',
    'nodeVersion',
    'javaVersion',
    'rubyVersion',
    'macosRunner',
    'androidTrack',
    'tagPattern',
  ].map((k) => [k, '@@' + k + '@@']),
)
const expected = {
  ...Object.fromEntries(Object.entries(workflows).map(([k, f]) => [k, f()])),
  ...Object.fromEntries(Object.entries(commonSteps).map(([k, f]) => ['step.' + k, f()])),
  projectDatabase: workflows.projectCi({ database: true }),
  projectE2e: workflows.projectCi({ e2e: true }),
  projectBoth: workflows.projectCi({ database: true, e2e: true }),
  mobile: workflows.mobileRelease(options),
  rootMobile: workflows.mobileRelease({ ...options, appDir: '.' }),
  stageDriver: commonSteps.stageUp('@@driver@@'),
}
for (const step of [expected['step.stageUp'], expected['step.stageDown'], expected.stageDriver]) {
  assert.ok(step.env.MOLECULE_STAGE_BRANCH)
  assert.ok(step.run.includes('"$MOLECULE_STAGE_BRANCH"'))
  assert.ok(!step.run.includes('${{'))
}
const json = await format(JSON.stringify(expected, null, 2) + '\n', {
  parser: 'json',
  printWidth: 100,
})
if (process.argv.includes('--check')) {
  assert.equal(await readFile(output, 'utf8'), json, 'Run node java/scripts/sync-ci-workflows.mjs')
} else {
  await writeFile(output, json)
}
