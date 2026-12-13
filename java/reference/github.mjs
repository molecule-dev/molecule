import {
  workflows,
  commonSteps,
  toYAML,
  generateWorkflow,
  workflowPath,
} from '@molecule/api-ci-github-actions'
const cases = []
function check(name, options, value) {
  cases.push({
    name,
    options,
    value,
    yaml: toYAML(value),
    workflow: generateWorkflow(value),
    path: workflowPath(name),
  })
}
for (const [k, f] of Object.entries(workflows)) check(k, null, f())
for (const [k, f] of Object.entries(commonSteps)) check('step.' + k, null, f())
for (const database of [true, false])
  for (const e2e of [true, false])
    check('projectCi', { database, e2e }, workflows.projectCi({ database, e2e }))
for (const driver of ['', 'docker-compose', 'a b', 'preview-"a"']) {
  const excludeBranches = ['main', 'release/**']
  check(
    'stagingDeploy',
    { driver, excludeBranches },
    workflows.stagingDeploy({ driver, excludeBranches }),
  )
  check('stageUp', { driver }, commonSteps.stageUp(driver))
}
for (const appDir of ['.', 'app', 'my app', 'nested/path'])
  for (const platforms of [[], ['ios'], ['android'], ['android', 'ios']]) {
    const options = {
      appDir,
      platforms,
      nodeVersion: '24',
      javaVersion: '25',
      rubyVersion: '3.4',
      macosRunner: 'macos-26',
      androidTrack: 'beta',
      tagPattern: 'v*',
    }
    check('mobileRelease', options, workflows.mobileRelease(options))
    check('mobileRelease', { appDir, platforms }, workflows.mobileRelease({ appDir, platforms }))
  }
for (const versions of [[], ['22'], ['20.10', '22', '24', '25']])
  check('ciMatrix', versions, workflows.ciMatrix(versions))
for (const depth of [0, 1, 55])
  check('checkout', { depth }, commonSteps.checkout({ 'fetch-depth': depth }))
check('setupNode', {}, commonSteps.setupNode('24', { registryUrl: 'https://registry.npmjs.org/' }))
check('setupJava', {}, commonSteps.setupJava('25', 'zulu'))
check('setupRuby', {}, commonSteps.setupRuby('3.4', false))
for (const v of [
  '',
  'a',
  '00',
  '2.1e-2',
  '0b11',
  '0xAB',
  '-.Inf',
  '.NaN',
  'off',
  'Yes',
  '~',
  '@',
  '? k',
  '-1',
  'a:b',
  'a[b]',
  'a,b',
  "a'b",
  '"',
  'a\n\nb',
  'a\nb\n',
  'a\nb\n\n',
  ' a\nb',
  'a \nb',
  'a\n\u0001',
  '🥨\nxy',
  '$x',
  'a#',
  'foo ',
  '[v]',
  '\n',
  'a\n  b\nc',
  '|',
  '&',
  '1_000',
  '123n',
  'false',
  'true',
  '?',
  '-',
]) {
  check(
    'scalar',
    {},
    { name: v, 'runs-on': [v, true, 1], steps: [{ run: v, env: { X: v } }, null, v, {}] },
  )
}
console.log(JSON.stringify(cases))
