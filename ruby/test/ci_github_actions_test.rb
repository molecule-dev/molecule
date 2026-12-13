# frozen_string_literal: true

require 'json'
require 'minitest/autorun'
require 'open3'
require_relative '../lib/molecule/ci/github_actions'

# Fixture builders for GitHub Actions CI parity comparisons.
module CiGithubActionsFixtures
  GA = Molecule::CI::GitHubActions
  CS = GA.common_steps
  WF = GA.workflows

  def edge_config
    { name: 'Edge: YAML #1', on: { schedule: [{ cron: '0 * * * *' }], delete: {} },
      env: edge_env, jobs: { check: edge_job } }
  end

  def edge_env
    {
      EMPTY: '', PADDED: ' padded ', NUM_STR: '20.10', HEX_STR: '0x1A',
      BOOL_STR: 'true', YES_STR: 'yes', TILDE: '~', INF_STR: '.inf', NAN_STR: '.NaN',
      DASH: '- item', STAR: '**', QUOTED: "it's ok", 'with-dash': 'plain', 'with space': 'ok',
      MULTILINE_STRIP: "line1\nline2", MULTILINE_CLIP: "line1\nline2\n",
      MULTILINE_INDENTED: "  indented\nline2", MULTILINE_TRAILING_SP: "line1 \nline2",
      MULTILINE_DOUBLE_NL: "line1\n\n", OMITTED: Molecule::CI::YamlSerializer::UNDEFINED, NULL_VAL: nil
    }
  end

  def edge_job
    strategy = { matrix: { small: %w[a b c], flowSpecial: ['a[1]', 'ok'], big: %w[a b c d], empty: [] },
                 'fail-fast': false }
    steps = [CS.checkout('fetch-depth': 0), CS.setup_node('22', { registryUrl: 'https://registry.npmjs.org' }),
             CS.cache_node_modules, CS.stage_up('fly'), CS.stage_down,
             CS.setup_java('17', 'zulu'), CS.setup_ruby('3.4', bundler_cache: false)]
    { 'runs-on': 'ubuntu-latest', strategy:, steps: }
  end

  def all_configs
    base_configs.merge(
      stagingDeployDefault: WF.staging_deploy,
      stagingDeployCustom: WF.staging_deploy(driver: 'fly', excludeBranches: ['release/*', 'hotfix/*']),
      stagingTeardown: WF.staging_teardown,
      mobileReleaseDefault: WF.mobile_release,
      mobileReleaseCustom: WF.mobile_release(appDir: '.', platforms: ['android'], nodeVersion: '20',
                                             javaVersion: '17', rubyVersion: '3.2',
                                             androidTrack: 'beta', tagPattern: 'app-v*')
    )
  end

  def base_configs
    {
      ci: WF.ci, projectCiDefault: WF.project_ci,
      projectCiFull: WF.project_ci(database: true, e2e: true),
      ciMatrixDefault: WF.ci_matrix, ciMatrixCustom: WF.ci_matrix(%w[20 22]),
      release: WF.release, integrationTests: WF.integration_tests
    }
  end
end

# Behavioral parity tests for @molecule/api-ci-github-actions.
class CiGithubActionsTest < Minitest::Test
  include CiGithubActionsFixtures

  raw, status = Open3.capture2('node', File.join(__dir__, 'reference/ci_github_actions.mjs'))
  raise 'Published ci-github-actions reference unavailable' unless status.success?

  REF = JSON.parse(raw, symbolize_names: true)

  def test_ci_github_actions
    assert_equal(REF[:paths], %w[ci release mobile-release].map { |name| GA.workflow_path(name) })
    configs = all_configs
    assert_equal REF[:configs], configs
    generated = configs.transform_values { |cfg| GA.generate_workflow(cfg) }
    assert_equal REF[:generated], generated
    assert_equal REF[:edgeYaml], GA.to_yaml(edge_config)
  end
end
