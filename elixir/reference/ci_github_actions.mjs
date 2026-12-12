import {
  commonSteps,
  workflows,
  toYAML,
  generateWorkflow,
  workflowPath,
} from '@molecule/api-ci-github-actions'

const samples = [
  ['ci', workflows.ci()],
  ['projectCi-bare', workflows.projectCi()],
  ['projectCi-full', workflows.projectCi({ database: true, e2e: true })],
  ['ciMatrix-default', workflows.ciMatrix()],
  ['ciMatrix-custom', workflows.ciMatrix(['22', '24'])],
  ['release', workflows.release()],
  ['integrationTests', workflows.integrationTests()],
  ['stagingDeploy-default', workflows.stagingDeploy()],
  [
    'stagingDeploy-custom',
    workflows.stagingDeploy({ driver: 'fly', excludeBranches: ['release/*', 'wip'] }),
  ],
  ['stagingTeardown', workflows.stagingTeardown()],
  ['mobileRelease-default', workflows.mobileRelease()],
  [
    'mobileRelease-android',
    workflows.mobileRelease({ appDir: '.', platforms: ['android'], androidTrack: 'beta' }),
  ],
]

const yamlEdges = [
  {
    a: '',
    b: ' true ',
    c: '20.10',
    d: '0x1A',
    e: '* * * * *',
    f: '- item',
    g: 'null',
    h: 'yes',
    i: 'a:b',
    j: "it's",
  },
  {
    multi: 'echo one\necho two',
    trailingNl: 'echo one\n',
    indented: '  lead\nnext',
    empty: {},
    list: [],
    short: ['a', 'b,c', 'd'],
  },
]

console.log(
  JSON.stringify({
    paths: ['ci', 'release'].map(workflowPath),
    cacheStep: commonSteps.cacheNodeModules(),
    samples: samples.map(([name, cfg]) => ({ name, config: cfg, yaml: generateWorkflow(cfg) })),
    yamlEdges: yamlEdges.map((obj) => ({ obj, yaml: toYAML(obj) })),
  }),
)
