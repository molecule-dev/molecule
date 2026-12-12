import * as ci from '@molecule/api-ci-github-actions'

const edgeConfig = {
  name: 'Edge: YAML #1',
  on: {
    schedule: [{ cron: '0 * * * *' }],
    delete: {},
  },
  env: {
    EMPTY: '',
    PADDED: ' padded ',
    NUM_STR: '20.10',
    HEX_STR: '0x1A',
    BOOL_STR: 'true',
    YES_STR: 'yes',
    TILDE: '~',
    INF_STR: '.inf',
    NAN_STR: '.NaN',
    DASH: '- item',
    STAR: '**',
    QUOTED: "it's ok",
    'with-dash': 'plain',
    'with space': 'ok',
    MULTILINE_STRIP: 'line1\nline2',
    MULTILINE_CLIP: 'line1\nline2\n',
    MULTILINE_INDENTED: '  indented\nline2',
    MULTILINE_TRAILING_SP: 'line1 \nline2',
    MULTILINE_DOUBLE_NL: 'line1\n\n',
    OMITTED: undefined,
    NULL_VAL: null,
  },
  jobs: {
    check: {
      'runs-on': 'ubuntu-latest',
      strategy: {
        matrix: {
          small: ['a', 'b', 'c'],
          flowSpecial: ['a[1]', 'ok'],
          big: ['a', 'b', 'c', 'd'],
          empty: [],
        },
        'fail-fast': false,
      },
      steps: [
        ci.commonSteps.checkout({ 'fetch-depth': 0 }),
        ci.commonSteps.setupNode('22', { registryUrl: 'https://registry.npmjs.org' }),
        ci.commonSteps.cacheNodeModules(),
        ci.commonSteps.stageUp('fly'),
        ci.commonSteps.stageDown(),
        ci.commonSteps.setupJava('17', 'zulu'),
        ci.commonSteps.setupRuby('3.4', false),
      ],
    },
  },
}

const configs = {
  ci: ci.workflows.ci(),
  projectCiDefault: ci.workflows.projectCi(),
  projectCiFull: ci.workflows.projectCi({ database: true, e2e: true }),
  ciMatrixDefault: ci.workflows.ciMatrix(),
  ciMatrixCustom: ci.workflows.ciMatrix(['20', '22']),
  release: ci.workflows.release(),
  integrationTests: ci.workflows.integrationTests(),
  stagingDeployDefault: ci.workflows.stagingDeploy(),
  stagingDeployCustom: ci.workflows.stagingDeploy({
    driver: 'fly',
    excludeBranches: ['release/*', 'hotfix/*'],
  }),
  stagingTeardown: ci.workflows.stagingTeardown(),
  mobileReleaseDefault: ci.workflows.mobileRelease(),
  mobileReleaseCustom: ci.workflows.mobileRelease({
    appDir: '.',
    platforms: ['android'],
    nodeVersion: '20',
    javaVersion: '17',
    rubyVersion: '3.2',
    androidTrack: 'beta',
    tagPattern: 'app-v*',
  }),
}

const generated = Object.fromEntries(
  Object.entries(configs).map(([key, cfg]) => [key, ci.generateWorkflow(cfg)]),
)

console.log(
  JSON.stringify({
    paths: ['ci', 'release', 'mobile-release'].map(ci.workflowPath),
    configs,
    generated,
    edgeYaml: ci.toYAML(edgeConfig),
  }),
)
