import assert from 'node:assert/strict'

import {
  commonSteps,
  workflows,
} from '../../packages/api/ci/github-actions/src/workflows/workflows.ts'

import { sync } from './lib/catalog.mjs'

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
await sync('ci-workflows.json', expected)

// Placeholders keep variable options separate from the generated YAML.
const mobile = {
  nodeVersion: '__NODE__',
  rubyVersion: '__RUBY__',
  javaVersion: '__JAVA__',
  macosRunner: '__MACOS__',
  tagPattern: '__TAG__',
  androidTrack: '__TRACK__',
}
await sync('../packages/ci-github-actions/data/workflows.json', {
  ...expected,
  common: Object.fromEntries(Object.entries(commonSteps).map(([name, fn]) => [name, fn()])),
  project: [
    workflows.projectCi(),
    workflows.projectCi({ database: true }),
    workflows.projectCi({ e2e: true }),
    expected.projectCi,
  ],
  mobile: workflows.mobileRelease({ ...mobile, appDir: '__APP__' }),
  mobileRoot: workflows.mobileRelease({ ...mobile, appDir: '.' }),
})
