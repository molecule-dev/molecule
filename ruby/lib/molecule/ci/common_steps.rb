# frozen_string_literal: true

module Molecule
  module CI
    # Reusable step factory methods matching commonSteps in @molecule/api-ci-github-actions.
    module CommonSteps
      module_function

      def checkout(options = nil)
        step = { name: 'Checkout code', uses: 'actions/checkout@v4' }
        step[:with] = options unless options.nil?
        step
      end

      def setup_node(version = '20', options = nil)
        with_opts = { 'node-version': version, cache: 'npm' }
        registry_url = options&.dig(:registryUrl) || options&.dig(:registry_url)
        with_opts[:'registry-url'] = registry_url if registry_url && !registry_url.empty?
        { name: 'Setup Node.js', uses: 'actions/setup-node@v4', with: with_opts }
      end

      def npm_install = { name: 'Install dependencies', run: 'npm ci' }
      def npm_build = { name: 'Build', run: 'npm run build' }
      def npm_test = { name: 'Run tests', run: 'npm test' }
      def npm_lint = { name: 'Lint', run: 'npm run lint' }

      def cache_node_modules
        {
          name: 'Cache node_modules', uses: 'actions/cache@v4',
          with: {
            path: 'node_modules',
            key: "${{ runner.os }}-node-${{ hashFiles('**/package-lock.json') }}",
            'restore-keys': '${{ runner.os }}-node-'
          }
        }
      end

      def stage_up(driver = nil)
        run = 'npx mlcl stage up --branch "$MOLECULE_STAGE_BRANCH"'
        run += ' --driver "$MOLECULE_STAGE_DRIVER"' if driver && !driver.empty?
        env = { MOLECULE_STAGE_BRANCH: '${{ github.ref_name }}' }
        env[:MOLECULE_STAGE_DRIVER] = driver if driver && !driver.empty?
        { name: 'Deploy staging environment', run:, env: }
      end

      def stage_down
        {
          name: 'Tear down staging environment',
          run: 'npx mlcl stage down --branch "$MOLECULE_STAGE_BRANCH" --force',
          env: { MOLECULE_STAGE_BRANCH: '${{ github.head_ref || github.event.ref }}' },
          'continue-on-error': true
        }
      end

      def setup_java(version = '21', distribution = 'temurin')
        {
          name: 'Setup Java', uses: 'actions/setup-java@v4',
          with: { distribution:, 'java-version': version, cache: 'gradle' }
        }
      end

      def setup_ruby(version = '3.3', bundler_cache: true)
        {
          name: 'Setup Ruby', uses: 'ruby/setup-ruby@v1',
          with: { 'ruby-version': version, 'bundler-cache': bundler_cache }
        }
      end
    end
  end
end
