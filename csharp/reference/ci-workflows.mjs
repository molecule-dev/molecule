import {
  commonSteps,
  generateWorkflow,
  toYAML,
  workflowPath,
  workflows,
} from '@molecule/api-ci-github-actions'

const custom = {
  name: 'Edge YAML',
  on: {
    push: { branches: ['main', '**', 'release/v1'] },
    schedule: [{ cron: '0 0 * * *' }],
  },
  env: {
    EMPTY: '',
    SPACE: ' padded ',
    COLON: 'a:b',
    HASH: 'a#b',
    QUOTES: 'it\'s "quoted"',
    BOOL: 'true',
    ON_WORD: 'on',
    TILDE: '~',
    VER: '20.10',
    HEX: '0x1A',
    INF: '.inf',
    NAN: '.nan',
    DASH: '- item',
    MULTILINE_STRIP: 'echo one\necho two',
    MULTILINE_CLIP: 'echo one\n\necho two\n',
    MULTILINE_INDENTED: '  indented\nline2',
    MULTILINE_TRAILING: 'line1 \nline2',
    MULTILINE_DOUBLE_NL: 'line1\n\n',
    MULTILINE_CTRL: 'line1\u0007\nline2',
    EMPTY_OBJ: {},
    EMPTY_ARR: [],
    FLOW_SPECIAL: ['a,b', 'plain', '20.10'],
    LONG_ARR: ['a', 'b', 'c', 'd'],
    NESTED_STEP: {
      'runs-on': 'ubuntu-latest',
      steps: [
        commonSteps.checkout({ 'fetch-depth': 0 }),
        commonSteps.setupNode('20.10', { registryUrl: 'https://registry.npmjs.org' }),
        commonSteps.setupJava('17', 'zulu'),
        commonSteps.setupRuby('3.4', false),
        commonSteps.cacheNodeModules(),
        commonSteps.stageUp('fly'),
        commonSteps.stageDown(),
      ],
    },
  },
  jobs: {
    build: {
      'runs-on': 'ubuntu-latest',
      steps: [
        commonSteps.checkout(),
        commonSteps.npmInstall(),
        commonSteps.npmLint(),
        commonSteps.npmBuild(),
        commonSteps.npmTest(),
      ],
    },
  },
}

console.log(
  JSON.stringify({
    paths: [workflowPath('ci'), workflowPath('mobile-release')],
    ci: generateWorkflow(workflows.ci()),
    projectCiDefault: generateWorkflow(workflows.projectCi()),
    projectCiFull: generateWorkflow(workflows.projectCi({ database: true, e2e: true })),
    ciMatrixDefault: generateWorkflow(workflows.ciMatrix()),
    ciMatrixCustom: generateWorkflow(workflows.ciMatrix(['20.10', '22'])),
    release: generateWorkflow(workflows.release()),
    integrationTests: generateWorkflow(workflows.integrationTests()),
    stagingDeployDefault: generateWorkflow(workflows.stagingDeploy()),
    stagingDeployCustom: generateWorkflow(
      workflows.stagingDeploy({ driver: 'fly', excludeBranches: ['main', 'docs/**'] }),
    ),
    stagingTeardown: generateWorkflow(workflows.stagingTeardown()),
    mobileDefault: generateWorkflow(workflows.mobileRelease()),
    mobileCustom: generateWorkflow(
      workflows.mobileRelease({
        appDir: '.',
        platforms: ['android'],
        nodeVersion: '24',
        javaVersion: '17',
        rubyVersion: '3.2',
        macosRunner: 'macos-14',
        androidTrack: 'beta',
        tagPattern: 'app-v*',
      }),
    ),
    customYaml: toYAML(custom),
    customGenerated: generateWorkflow(custom),
  }),
)
