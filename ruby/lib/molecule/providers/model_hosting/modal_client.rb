# frozen_string_literal: true

require 'json'
require 'open3'

module Molecule
  module Providers
    module ModelHosting
      # Modal CLI / Python bridge and config resolution.
      module ModalApi
        MODAL_FUNCTION_NAME = 'serve'
        DNS_LABEL = /\A[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\z/i
        ALREADY_STOPPED = /not found|already stopped|no app/i

        module_function

        def resolve_modal_config(config = {}, env = ENV)
          {
            **env_fields(config, env),
            addPython: config[:addPython],
            modalBin: config[:modalBin] || 'modal',
            pythonBin: config[:pythonBin] || 'python3',
            startupTimeoutSeconds: config[:startupTimeoutSeconds] || 600,
            pollIntervalMs: config.fetch(:pollIntervalMs, 5000),
            runner: config[:runner]
          }
        end

        ENV_FIELDS = {
          tokenId: 'MODAL_TOKEN_ID', tokenSecret: 'MODAL_TOKEN_SECRET', workspace: 'MODAL_WORKSPACE',
          environment: 'MODAL_ENVIRONMENT', environmentSuffix: 'MODAL_ENVIRONMENT_SUFFIX',
          proxyTokenId: 'MODAL_PROXY_TOKEN_ID', proxyTokenSecret: 'MODAL_PROXY_TOKEN_SECRET'
        }.freeze

        def env_fields(config, env)
          ENV_FIELDS.each_with_object({}) { |(key, var), out| out[key] = config[key] || env[var] }
        end

        def endpoint_url(cfg, label)
          workspace = cfg[:workspace].to_s
          return '' if workspace.empty?

          suffix = cfg[:environmentSuffix].to_s
          parts = [workspace, (suffix.empty? ? 'default' : suffix), label]
          unless parts.all? { |value| DNS_LABEL.match?(value.to_s) }
            raise 'model-hosting (modal): endpoint URL components must be DNS labels'
          end

          source = suffix.empty? ? workspace : "#{workspace}-#{suffix}"
          "https://#{source}--#{label}.modal.run"
        end

        def default_runner
          lambda do |bin, args, opts|
            exec_opts = opts[:cwd] ? { chdir: opts[:cwd] } : {}
            stdout, stderr, status = Open3.capture3(opts[:env] || {}, bin, *args, **exec_opts)
            { code: status.exitstatus, stdout:, stderr: }
          rescue Errno::ENOENT => e
            { code: 1, stdout: '', stderr: e.message }
          end
        end

        # Talks to Modal by running its CLI and Python bridge.
        class ModalClient
          def initialize(config = {}, runner = nil)
            @cfg = ModalApi.resolve_modal_config(config)
            @run = runner || config[:runner] || ModalApi.default_runner
          end

          def command_env
            env = {}
            env['MODAL_TOKEN_ID'] = @cfg[:tokenId] if @cfg[:tokenId]
            env['MODAL_TOKEN_SECRET'] = @cfg[:tokenSecret] if @cfg[:tokenSecret]
            env['MODAL_ENVIRONMENT'] = @cfg[:environment] if @cfg[:environment]
            env
          end

          def deploy(dir, app, secrets = {})
            res = @run.call(@cfg[:modalBin], %w[deploy app.py], { env: command_env.merge(secrets), cwd: dir })
            raise "model-hosting (modal): deploy of \"#{app}\" failed (exit #{res[:code]})" unless res[:code]&.zero?

            nil
          end

          def list_apps
            res = @run.call(@cfg[:modalBin], %w[app list --json], { env: command_env })
            raise "model-hosting (modal): app list failed (exit #{res[:code]})" unless res[:code]&.zero?

            parse_app_rows(res[:stdout])
          end

          def stop_app(app)
            res = @run.call(@cfg[:modalBin], ['app', 'stop', '--yes', '--', app], { env: command_env })
            return if res[:code]&.zero? || ALREADY_STOPPED.match?("#{res[:stderr]}#{res[:stdout]}")

            raise "model-hosting (modal): stopping \"#{app}\" failed (exit #{res[:code]})"
          end

          def update_autoscaler(app, fn_name, scaling)
            expr = "import modal; f = modal.Function.from_name(#{JSON.generate(app)}, #{JSON.generate(fn_name)}); " \
                   "f.update_autoscaler(min_containers=#{scaling[:minInstances]}, " \
                   "max_containers=#{scaling[:maxInstances]}, scaledown_window=#{scaling[:idleTimeoutSeconds]})"
            res = @run.call(@cfg[:pythonBin], ['-c', expr], { env: command_env })
            raise "model-hosting (modal): scaling \"#{app}\" failed (exit #{res[:code]})" unless res[:code]&.zero?

            nil
          end

          private

          def parse_app_rows(stdout)
            parsed = JSON.parse(stdout, symbolize_names: true)
            parsed.is_a?(Array) ? parsed.grep(Hash) : []
          rescue JSON::ParserError
            raise 'model-hosting (modal): invalid app list'
          end
        end
      end
    end
  end
end
