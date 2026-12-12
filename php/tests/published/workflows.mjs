import {
  commonSteps,
  workflows,
  generateWorkflow,
  workflowPath,
  toYAML,
} from '@molecule/api-ci-github-actions'
const cases = []
for (const [group, builders] of Object.entries({ step: commonSteps, workflow: workflows })) {
  for (const [name, fn] of Object.entries(builders)) {
    const extra =
      {
        checkout: [[{ 'fetch-depth': 0 }]],
        setupNode: [['24', { registryUrl: 'https://registry.npmjs.org' }]],
        stageUp: [['docker-compose']],
        setupJava: [['17', 'zulu']],
        setupRuby: [['3.2', false]],
        projectCi: [[{ database: true }], [{ e2e: true }], [{ database: true, e2e: true }]],
        ciMatrix: [[['22', '24']]],
        stagingDeploy: [[{ driver: 'compose', excludeBranches: ['main', 'release/*'] }]],
        mobileRelease: [
          [{ appDir: '.', platforms: ['ios'], rubyVersion: '3.4', macosRunner: 'macos-latest' }],
          [
            {
              platforms: ['android'],
              appDir: 'clients/test',
              androidTrack: 'beta',
              javaVersion: '19',
              nodeVersion: '24',
              tagPattern: 'rc-*',
            },
          ],
          [{ platforms: [] }],
        ],
      }[name] ?? []
    for (const args of [[], ...extra]) {
      const config = fn(...args)
      cases.push({
        group,
        name,
        args,
        config,
        yaml: toYAML(config),
        generated: generateWorkflow(config),
        path: workflowPath(name),
      })
    }
  }
}
for (const value of [
  null,
  false,
  123,
  0.75,
  '',
  '  x',
  '-',
  'on',
  '+2.5e3',
  '[array]',
  '0x1a',
  'a:b',
  "it's",
  '.Inf',
  '~',
  'a\nb',
  'start\n\n',
  ' a\nb',
  'a\nb\n',
  'a \nb',
  'x\t\ny',
  'control\u0001\nline',
  [],
  {},
  ['hi', 'one,two', '2'],
  [1, 2, 3, 4],
  [{ name: 'step', run: 'line\nline\n' }, { with: { 'foo-bar': 'no' } }],
]) {
  const config = { name: 'Example', jobs: { test: { value } } }
  cases.push({ config, yaml: toYAML(config), generated: generateWorkflow(config) })
}
console.log(JSON.stringify(cases))
