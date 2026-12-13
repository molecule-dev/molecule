# frozen_string_literal: true

require 'fileutils'
require 'open3'
require 'timeout'
require_relative 'docker_compose/dockerfile_generator'
require_relative 'docker_compose/compose_generator'
require_relative 'docker_compose/helpers'

module Molecule
  module Providers
    module Staging
      # File staging and cleanup helpers for the Docker Compose staging driver.
      module DockerComposeFiles
        private

        def write_staging_files(env, project_path, ports)
          staging_dir = File.join(project_path, DockerComposeHelpers::STAGING_DIR)
          FileUtils.mkdir_p(staging_dir)
          write_dockerfiles(staging_dir, ports[:api])
          write_compose_and_env(env, project_path, staging_dir, ports)
        end

        def write_compose_and_env(env, project_path, staging_dir, ports)
          cfg = { apiPort: ports[:api], appPort: ports[:app], dbPort: ports[:db], dockerfilePath: staging_dir }
          File.write(DockerComposeHelpers.compose_file_path(project_path, env[:slug]),
                     ComposeGenerator.generate_compose_file(env, cfg))
          File.write(File.join(project_path, ".env.staging.#{env[:slug]}"),
                     DockerComposeHelpers.render_branch_env(env, ports[:api], ports[:db]))
        end

        def write_dockerfiles(staging_dir, api_port)
          artifacts = DockerfileGenerator.generate_api_deployment_artifacts
          ignore = artifacts.fetch(:'.dockerignore')
          File.write(File.join(staging_dir, 'Dockerfile.api'), artifacts.fetch(:Dockerfile))
          File.write(File.join(staging_dir, 'Dockerfile.api.dockerignore'), ignore)
          app_df = DockerfileGenerator.generate_app_dockerfile('VITE_API_URL' => "http://localhost:#{api_port}/api")
          File.write(File.join(staging_dir, 'Dockerfile.app'), app_df)
          File.write(File.join(staging_dir, 'Dockerfile.app.dockerignore'), ignore)
          File.write(File.join(staging_dir, 'nginx.conf'), DockerfileGenerator.generate_nginx_conf)
        end

        def cleanup_staging_files(project_path, slug)
          staging_dir = File.join(project_path, DockerComposeHelpers::STAGING_DIR)
          targets = [DockerComposeHelpers.compose_file_path(project_path, slug),
                     File.join(project_path, ".env.staging.#{slug}")]
          if other_compose_files(staging_dir, slug).empty?
            DockerComposeHelpers::SHARED_FILES.each { |name| targets << File.join(staging_dir, name) }
          end
          targets.each { |path| FileUtils.rm_f(path) }
        end

        def other_compose_files(staging_dir, slug)
          own = "docker-compose.staging-#{slug}.yml"
          Dir.children(staging_dir).select do |f|
            f.start_with?('docker-compose.staging-') && f.end_with?('.yml') && f != own
          end
        rescue SystemCallError
          []
        end
      end

      # Subprocess execution and prerequisite helpers for Docker Compose staging.
      module DockerComposeExecution
        private

        def resolve_ports(env)
          meta = (env[:driverMeta] || {}).transform_keys(&:to_sym)
          {
            api: meta[:apiPort] || DockerComposeHelpers.fallback_port(4001, env[:slug]),
            app: meta[:appPort] || DockerComposeHelpers.fallback_port(5174, env[:slug]),
            db: meta[:dbPort] || DockerComposeHelpers.fallback_port(5433, env[:slug])
          }
        end

        def docker_available?
          @runner.call('docker', ['--version'], {})
          true
        rescue StandardError
          false
        end

        def check_compose_plugin
          res = @runner.call('docker', %w[compose version], {})
          version = DockerComposeHelpers.parse_compose_version(res[:stdout])
          return [] unless version && !DockerComposeHelpers.compose_version_sufficient?(version)

          req = DockerComposeHelpers::REQUIRED_COMPOSE_VERSION
          ["docker-compose >= #{req[:major]}.#{req[:minor]} (found #{version[:major]}.#{version[:minor]})"]
        rescue StandardError
          ['docker-compose']
        end

        def run_down_best_effort(project_path, slug)
          compose(project_path, slug, %w[down -v], DockerComposeHelpers::COMPOSE_QUERY_TIMEOUT_MS)
        rescue StandardError
          nil
        end

        def build_health_result(containers)
          api = containers.find { |row| row[:Service] == 'api' }
          app = containers.find { |row| row[:Service] == 'app' }
          {
            healthy: DockerComposeHelpers.container_healthy?(api) && DockerComposeHelpers.container_healthy?(app),
            api: { status: DockerComposeHelpers.container_status(api) },
            app: { status: DockerComposeHelpers.container_status(app) }
          }
        end

        def compose(project_path, slug, args, timeout_ms = DockerComposeHelpers::COMPOSE_BUILD_TIMEOUT_MS)
          DockerComposeHelpers.assert_safe_slug(slug)
          file = DockerComposeHelpers.compose_file_path(project_path, slug)
          argv = ['compose', '-f', file, '-p', DockerComposeHelpers.project_name(slug), *args]
          @runner.call('docker', argv, { cwd: project_path, timeout: timeout_ms })
        end

        def default_exec(cmd, args, opts)
          secs = opts[:timeout] ? opts[:timeout].to_f / 1000.0 : nil
          stdout, stderr, status = Timeout.timeout(secs) { Open3.capture3(cmd, *args, chdir: opts[:cwd] || Dir.pwd) }
          raise "Command failed (#{status.exitstatus}): #{stderr}" unless status.success?

          { stdout:, stderr: }
        end
      end

      # Docker Compose staging driver implementing the @molecule/api-staging contract.
      class DockerCompose
        include DockerComposeFiles
        include DockerComposeExecution

        NODE_DEPLOYMENT_IMAGE = DockerfileHelpers::NODE_DEPLOYMENT_IMAGE

        class << self
          def provider = @provider ||= new
          def generate_api_dockerfile(options = {}) = DockerfileGenerator.generate_api_dockerfile(options)
          def generate_app_dockerfile(env_vars = {}) = DockerfileGenerator.generate_app_dockerfile(env_vars)
          def generate_nginx_conf = DockerfileGenerator.generate_nginx_conf
          def generate_compose_file(env, config) = ComposeGenerator.generate_compose_file(env, config)
          def parse_compose_version(output) = DockerComposeHelpers.parse_compose_version(output)
          def compose_version_sufficient?(version) = DockerComposeHelpers.compose_version_sufficient?(version)
          def fallback_port(base, slug, range = 100) = DockerComposeHelpers.fallback_port(base, slug, range)
          def container_healthy?(container) = DockerComposeHelpers.container_healthy?(container)
          def container_status(container) = DockerComposeHelpers.container_status(container)

          def generate_api_deployment_artifacts(options = {})
            DockerfileGenerator.generate_api_deployment_artifacts(options)
          end
        end

        def initialize(runner: nil)
          @runner = runner || method(:default_exec)
        end

        def name = 'docker-compose'

        def check_prerequisites
          missing = []
          missing << 'docker' unless docker_available?
          missing.concat(check_compose_plugin)
          { met: missing.empty?, missing: }
        end

        def up(env, config)
          e = env.transform_keys(&:to_sym)
          c = config.transform_keys(&:to_sym)
          DockerComposeHelpers.assert_safe_slug(e[:slug])
          ports = resolve_ports(e)
          write_staging_files(e, c[:projectPath], ports)
          compose(c[:projectPath], e[:slug], %w[up -d --build])
          { api: "http://localhost:#{ports[:api]}", app: "http://localhost:#{ports[:app]}" }
        end

        def down(env, config)
          e = env.transform_keys(&:to_sym)
          c = config.transform_keys(&:to_sym)
          run_down_best_effort(c[:projectPath], e[:slug])
          cleanup_staging_files(c[:projectPath], e[:slug])
          nil
        end

        def health(env, config)
          e = env.transform_keys(&:to_sym)
          c = config.transform_keys(&:to_sym)
          res = compose(c[:projectPath], e[:slug], %w[ps --format json], DockerComposeHelpers::COMPOSE_QUERY_TIMEOUT_MS)
          build_health_result(DockerComposeHelpers.parse_ps_lines(res[:stdout]))
        rescue StandardError
          { healthy: false, api: { status: 'unreachable' }, app: { status: 'unreachable' } }
        end

        def logs(env, config, options = {})
          opts = (options || {}).transform_keys(&:to_sym)
          raise DockerComposeHelpers::FOLLOW_ERROR if opts[:follow]

          service = opts[:service] || 'all'
          res = run_logs(env, config, service, opts[:tail] || 100)
          { lines: res[:stdout].to_s.split("\n").reject(&:empty?), service: }
        end

        def list(config)
          staging_dir = File.join(config.transform_keys(&:to_sym)[:projectPath], DockerComposeHelpers::STAGING_DIR)
          return [] unless Dir.exist?(staging_dir)

          Dir.children(staging_dir).select { |f| f.start_with?('docker-compose.staging-') && f.end_with?('.yml') }
             .sort.map { |f| DockerComposeHelpers.parse_listed_environment(f, File.read(File.join(staging_dir, f))) }
        end

        private

        def run_logs(env, config, service, tail)
          args = ['logs', '--tail', tail.to_s, *(service == 'all' ? [] : [service])]
          compose(config.transform_keys(&:to_sym)[:projectPath], env.transform_keys(&:to_sym)[:slug], args)
        end
      end
    end
  end
end
