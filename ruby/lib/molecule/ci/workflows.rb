# frozen_string_literal: true

require_relative 'common_steps'
require_relative 'mobile_release'

module Molecule
  module CI
    # Inline github-script payload used by the stagingDeploy workflow.
    module StagingCommentStep
      BODY_LINE = '  const body = `## Staging Environment\\n\\n' \
                  "- API: ${env.urls.api || 'N/A'}\\n- App: ${env.urls.app || 'N/A'}`;"
      SCRIPT = [
        "const fs = require('fs');",
        'try {',
        "  const state = JSON.parse(fs.readFileSync('.molecule/staging.json', 'utf-8'));",
        '  const branch = process.env.GITHUB_REF_NAME;',
        '  const slug = branch',
        '    .toLowerCase()',
        "    .replace(/^refs\\/heads\\//, '')",
        "    .replace(/[^a-z0-9-]/g, '-')",
        "    .replace(/-+/g, '-')",
        "    .replace(/^-|-$/g, '')",
        '    .slice(0, 40)',
        "    .replace(/-$/, '');",
        '  const env = state.environments[slug];',
        '  if (!env) {',
        '    console.log(`No staging state found for slug "${slug}" (branch "${branch}")`);',
        '    return;',
        '  }',
        '  const { data: prs } = await github.rest.pulls.list({',
        '    ...context.repo,',
        '    head: `${context.repo.owner}:${branch}`,',
        "    state: 'open',",
        '  });',
        '  if (prs.length === 0) {',
        '    console.log(`No open pull request found for branch "${branch}"`);',
        '    return;',
        '  }',
        BODY_LINE,
        '  await Promise.all(',
        '    prs.map((pr) =>',
        '      github.rest.issues.createComment({ ...context.repo, issue_number: pr.number, body }),',
        '    ),',
        '  );',
        "} catch (e) { console.log('Could not comment staging URL on PR: ' + e.message); }"
      ].join("\n")

      def self.step
        { name: 'Comment PR with staging URL', uses: 'actions/github-script@v7', with: { script: SCRIPT } }
      end
    end

    # Database and service-container workflow helpers for projectCi and integrationTests.
    module ProjectWorkflows
      MAIN_TRIGGERS = { push: { branches: ['main'] }, pull_request: { branches: ['main'] } }.freeze
      PG_HEALTH = '--health-cmd "pg_isready -U molecule" ' \
                  '--health-interval 5s --health-timeout 5s --health-retries 10'

      module_function

      def project_ci(options = {})
        database = options[:database] == true
        e2e = options[:e2e] == true
        job = { 'runs-on': 'ubuntu-latest' }
        job[:services] = project_ci_services if database
        job[:env] = database ? { DATABASE_URL: 'postgres://molecule:molecule@localhost:5432/app_test' } : {}
        job[:steps] = project_ci_steps(database, e2e)
        { name: 'CI', on: MAIN_TRIGGERS, jobs: { build: job } }
      end

      def project_ci_services
        {
          postgres: {
            image: 'postgres:16',
            env: { POSTGRES_USER: 'molecule', POSTGRES_PASSWORD: 'molecule', POSTGRES_DB: 'app_test' },
            ports: ['5432:5432'], options: PG_HEALTH
          }
        }
      end

      def project_ci_steps(database, e2e)
        steps = [CommonSteps.checkout, CommonSteps.setup_node, CommonSteps.npm_install, CommonSteps.npm_lint,
                 { name: 'Type-check', run: 'npm run typecheck' }, CommonSteps.npm_build]
        steps << { name: 'Run database migrations', run: 'npm run db:setup' } if database
        steps << CommonSteps.npm_test
        return steps unless e2e

        steps + [{ name: 'Install Playwright browsers', run: 'npx playwright install --with-deps chromium' },
                 { name: 'Run E2E tests', run: 'npm run test:e2e' }]
      end

      def integration_tests
        job = {
          'runs-on': 'ubuntu-latest', services: integration_services,
          env: { DATABASE_URL: 'postgresql://test:test@localhost:5432/test', REDIS_URL: 'redis://localhost:6379' },
          steps: [CommonSteps.checkout, CommonSteps.setup_node, CommonSteps.npm_install, CommonSteps.npm_build,
                  { name: 'Run integration tests', run: 'npm run test:integration' }]
        }
        { name: 'Integration Tests', on: MAIN_TRIGGERS, jobs: { test: job } }
      end

      def integration_services
        {
          postgres: {
            image: 'postgres:16', ports: ['5432:5432'],
            env: { POSTGRES_USER: 'test', POSTGRES_PASSWORD: 'test', POSTGRES_DB: 'test' },
            options: '--health-cmd pg_isready --health-interval 10s --health-timeout 5s --health-retries 5'
          },
          redis: { image: 'redis:7', ports: ['6379:6379'] }
        }
      end
    end

    # Pre-built GitHub Actions workflow factories matching @molecule/api-ci-github-actions.
    module Workflows
      MAIN_TRIGGERS = ProjectWorkflows::MAIN_TRIGGERS

      module_function

      def ci
        job = { 'runs-on': 'ubuntu-latest',
                steps: [CommonSteps.checkout, CommonSteps.setup_node, CommonSteps.npm_install,
                        CommonSteps.npm_build, CommonSteps.npm_test] }
        { name: 'CI', on: MAIN_TRIGGERS, jobs: { build: job } }
      end

      def project_ci(options = {}) = ProjectWorkflows.project_ci(options)
      def integration_tests = ProjectWorkflows.integration_tests

      def ci_matrix(node_versions = %w[20 22 24])
        job = {
          'runs-on': 'ubuntu-latest',
          strategy: { matrix: { 'node-version': node_versions }, 'fail-fast': false },
          steps: [CommonSteps.checkout, matrix_node_step, CommonSteps.npm_install,
                  CommonSteps.npm_build, CommonSteps.npm_test]
        }
        { name: 'CI Matrix', on: MAIN_TRIGGERS, jobs: { test: job } }
      end

      def matrix_node_step
        { name: 'Setup Node.js ${{ matrix.node-version }}', uses: 'actions/setup-node@v4',
          with: { 'node-version': '${{ matrix.node-version }}', cache: 'npm' } }
      end

      def release
        job = { 'runs-on': 'ubuntu-latest', steps: release_steps }
        { name: 'Release', on: { push: { tags: ['v*'] } }, jobs: { release: job } }
      end

      def release_steps
        [
          CommonSteps.checkout,
          CommonSteps.setup_node('20', { registryUrl: 'https://registry.npmjs.org' }),
          CommonSteps.npm_install, CommonSteps.npm_build, CommonSteps.npm_test,
          { name: 'Publish to npm', run: 'npm publish --access public',
            env: { NODE_AUTH_TOKEN: '${{ secrets.NPM_TOKEN }}' } }
        ]
      end

      def staging_deploy(options = {})
        excluded = Array(options[:excludeBranches] || options[:exclude_branches]).map { |p| "!#{p}" }
        {
          name: 'Staging Deploy',
          on: { push: { branches: ['**', *excluded], 'paths-ignore': ['docs/**', '*.md'] } },
          concurrency: { group: 'staging-${{ github.ref_name }}', 'cancel-in-progress': true },
          jobs: { deploy: staging_deploy_job(options[:driver]) }
        }
      end

      def staging_deploy_job(driver)
        {
          'runs-on': 'ubuntu-latest', if: "github.ref != 'refs/heads/main'",
          steps: [CommonSteps.checkout, CommonSteps.setup_node, CommonSteps.npm_install, CommonSteps.npm_build,
                  CommonSteps.stage_up(driver), StagingCommentStep.step]
        }
      end

      def staging_teardown
        job = { 'runs-on': 'ubuntu-latest',
                steps: [CommonSteps.checkout, CommonSteps.setup_node, CommonSteps.npm_install, CommonSteps.stage_down] }
        { name: 'Staging Teardown', on: { pull_request: { types: ['closed'] }, delete: {} },
          jobs: { teardown: job } }
      end

      def mobile_release(options = {}) = MobileRelease.build(options)
    end
  end
end
