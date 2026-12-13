# frozen_string_literal: true

require_relative '../../http'

module Molecule
  module Providers
    module Deploy
      # Sandbox drain script and HTTP readiness probe helpers.
      module Sandbox
        DEFAULT_SANDBOX_READINESS_TIMEOUT_MS = 120_000
        DEFAULT_SANDBOX_READINESS_POLL_MS = 2000

        SIGTERM_PREFIX = [
          'for p in /proc/[0-9]*; do',
          '  c=$(tr "\\0" " " < "$p/cmdline" 2>/dev/null) || continue',
          '  case "$c" in',
          '    *node*) kill -TERM "${p#/proc/}" 2>/dev/null;;',
          '  esac',
          'done'
        ].join("\n")
        SIGTERM_SUFFIX = [
          'while [ "$(date +%s)" -lt "$end" ]; do',
          '  alive=0',
          '  for p in /proc/[0-9]*; do',
          '    c=$(tr "\\0" " " < "$p/cmdline" 2>/dev/null) || continue',
          '    case "$c" in',
          '      *node*) alive=1;;',
          '    esac',
          '  done',
          '  [ "$alive" = 0 ] && break',
          '  sleep 1',
          'done',
          'exit 0'
        ].join("\n")

        module_function

        def sigterm_node_processes_command(drain_ms)
          seconds = [1, (drain_ms / 1000.0).ceil].max
          "#{SIGTERM_PREFIX}\nend=$(( $(date +%s) + #{seconds} ))\n#{SIGTERM_SUFFIX}"
        end

        def probe_sandbox_readiness?(instance, timeout_ms = 5000)
          return false if instance[:upstreamUrl].to_s.empty?

          base = instance[:upstreamUrl].sub(%r{/+\z}, '')
          ['/health/ready', '/health'].each do |path|
            outcome = probe_path("#{base}#{path}", path, timeout_ms)
            return outcome == :ok unless outcome == :fallback
          end
          false
        end
        alias probe_sandbox_readiness probe_sandbox_readiness?
        module_function :probe_sandbox_readiness

        def probe_path(url, path, timeout_ms)
          Molecule::HTTP.request(url, method: 'GET', timeout: timeout_ms, responseType: 'text')
          :ok
        rescue Molecule::HTTP::Error => e
          status = e.response&.dig(:status).to_i
          return :fallback if path == '/health/ready' && [404, 405].include?(status)

          :fail
        rescue StandardError
          :fail
        end

        def create_sandbox_instance_provider(options)
          SandboxInstanceProvider.new(options)
        end
      end

      # Grow-then-shrink instance provider over a Molecule sandbox provider.
      class SandboxInstanceProvider
        attr_reader :name

        def initialize(options)
          @options = options
          @provider = options.fetch(:provider)
          @name = "sandbox:#{@provider.name}"
          @probe = options[:readinessProbe] || ->(inst) { Sandbox.probe_sandbox_readiness(inst) }
          define_singleton_method(:list) { options[:list].call } if options[:list]
        end

        def create(index)
          launched = @options.fetch(:launch).call(index)
          sandbox = launched.fetch(:sandbox)
          { id: sandbox.id, upstreamUrl: launched[:upstreamUrl], sandbox: }
        end

        def wait_ready(instance, timeout_ms = nil)
          return @options[:waitReady].call(instance) if @options[:waitReady]

          budget = [0, timeout_ms || @options[:readinessTimeoutMs] || Sandbox::DEFAULT_SANDBOX_READINESS_TIMEOUT_MS].max
          poll_ms = [1, @options[:readinessPollMs] || Sandbox::DEFAULT_SANDBOX_READINESS_POLL_MS].max
          poll_ready?(instance, budget, poll_ms)
        end

        def serving?(instance) = @probe.call(instance)
        def join(instance) = @options[:join]&.call(instance)
        def leave(instance) = @options[:leave]&.call(instance)

        def drain(instance, drain_ms)
          return if drain_ms <= 0 || instance[:sandbox].nil?

          command = drain_command_for(drain_ms)
          result = instance[:sandbox].exec(command, { timeout: drain_ms + 15_000 })
          return if result[:exitCode].zero?

          raise "drain command exited #{result[:exitCode]}: #{result[:stderr].to_s.strip[0, 200]}"
        end

        def destroy(instance)
          @provider.destroy(instance[:id])
          nil
        end

        private

        def poll_ready?(instance, budget, poll_ms)
          waited = 0
          while waited <= budget
            return true if @probe.call(instance)

            sleep(poll_ms / 1000.0)
            waited += poll_ms
          end
          false
        end

        def drain_command_for(drain_ms)
          cmd = @options[:drainCommand]
          return cmd.call(drain_ms) if cmd.respond_to?(:call)

          cmd || Sandbox.sigterm_node_processes_command(drain_ms)
        end
      end
    end
  end
end
