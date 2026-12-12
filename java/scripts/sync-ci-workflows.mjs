import { format } from 'prettier'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'

import {
  commonSteps,
  workflows,
} from '../../packages/api/ci/github-actions/src/workflows/workflows.ts'

const output = new URL('../core/src/main/resources/dev/molecule/workflows.json', import.meta.url)
const expected = {
  ci: workflows.ci(),
  ciMatrix: workflows.ciMatrix(),
  integrationTests: workflows.integrationTests(),
  projectCi: workflows.projectCi({ database: true, e2e: true }),
  release: workflows.release(),
  stagingDeploy: workflows.stagingDeploy(),
  stagingTeardown: workflows.stagingTeardown(),
  cacheNodeModules: commonSteps.cacheNodeModules(),
}

// Pass the GitHub context through the environment and quote it as one shell argument.
const deploy = expected.stagingDeploy.jobs.deploy.steps.find((step) =>
  step.run?.includes('stage up'),
)
assert.ok(deploy, 'expected a staging deploy step')
deploy.env = { ...deploy.env, MOLECULE_STAGE_BRANCH: '${{ github.ref_name }}' }
deploy.run = 'npx mlcl stage up --branch "$MOLECULE_STAGE_BRANCH"'
const teardown = expected.stagingTeardown.jobs.teardown.steps.find((step) =>
  step.run?.includes('stage down'),
)
assert.ok(teardown, 'expected a staging teardown step')
teardown.env = {
  ...teardown.env,
  MOLECULE_STAGE_BRANCH: '${{ github.head_ref || github.event.ref }}',
}
teardown.run = 'npx mlcl stage down --branch "$MOLECULE_STAGE_BRANCH" --force'
const json = await format(JSON.stringify(expected, null, 2) + '\n', {
  parser: 'json',
  printWidth: 100,
})
if (process.argv.includes('--check')) {
  assert.equal(await readFile(output, 'utf8'), json, 'Run node java/scripts/sync-ci-workflows.mjs')
} else {
  await writeFile(output, json)
}
