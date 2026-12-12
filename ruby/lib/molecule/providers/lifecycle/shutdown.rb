# frozen_string_literal: true

require_relative '../../bond'
require_relative 'warmup'

module Molecule
  module Providers
    module Lifecycle
      # Environment/config resolution and healthcheck-consistency checks for graceful shutdown.
      module ShutdownConfig
        HEALTHCHECK_MARGIN_MS = 2_000

        module_function

        def resolve_lifecycle_number(key, fallback, env: ENV)
          value = read_lifecycle_number(key, env:)
          value.nil? ? fallback : value
        end

        def read_lifecycle_number(key, env: ENV)
          configured = read_from_bond_config(key)
          return configured unless configured.nil?

          parse_number(env[key])
        end

        def read_from_bond_config(key)
          config = Bond.get('config')
          return nil unless config

          parse_number(config.get(key))
        rescue StandardError
          nil
        end

        def parse_number(raw)
          return nil if raw.nil?

          text = raw.to_s.strip
          return nil if text.empty?

          num = Float(text, exception: false)
          return nil unless num&.finite?

          (num % 1).zero? ? num.to_i : num
        end

        def resolve_healthcheck_declaration(env: ENV)
          interval = read_lifecycle_number('LB_HEALTHCHECK_INTERVAL_MS', env:)
          timeout = read_lifecycle_number('LB_HEALTHCHECK_TIMEOUT_MS', env:)
          result = {}
          result[:intervalMs] = interval unless interval.nil?
          result[:timeoutMs] = timeout unless timeout.nil?
          result
        end

        def derived_flip_wait_ms(declaration)
          interval = declaration[:intervalMs] || declaration['intervalMs']
          return 0 if interval.nil?

          timeout = declaration[:timeoutMs] || declaration['timeoutMs'] || 0
          (3 * interval) + timeout + HEALTHCHECK_MARGIN_MS
        end

        def resolve_flip_wait_ms(flip_wait_ms: nil, declaration: nil, env: ENV)
          return flip_wait_ms unless flip_wait_ms.nil?

          explicit = read_lifecycle_number('SHUTDOWN_LB_FLIP_WAIT_MS', env:)
          return explicit unless explicit.nil?

          derived = derived_flip_wait_ms(declaration || resolve_healthcheck_declaration(env:))
          return derived if derived.positive?

          env['NODE_ENV'] == 'production' ? 5_000 : 0
        end

        def check_healthcheck_consistency(declaration:, flip_wait_ms:)
          interval = declaration[:intervalMs] || declaration['intervalMs']
          return nil if interval.nil?

          timeout = declaration[:timeoutMs] || declaration['timeoutMs'] || 0
          required = (2 * interval) + timeout
          return nil if flip_wait_ms >= required

          recommended = (3 * interval) + timeout + HEALTHCHECK_MARGIN_MS
          format_mismatch(interval, timeout, required, flip_wait_ms, recommended)
        end

        def format_mismatch(interval, timeout, required, flip_wait_ms, recommended)
          "Load-balancer health check mismatch: the check runs every #{interval}ms with a #{timeout}ms timeout, " \
            "so the proxy needs at least #{required}ms (2 x interval + timeout) to observe two failed checks, " \
            "but the shutdown flip window is only #{flip_wait_ms}ms. Requests will keep arriving after " \
            "/health/ready turns 503 and be refused. Fix: set SHUTDOWN_LB_FLIP_WAIT_MS=#{recommended} " \
            "(3 x interval + timeout + #{HEALTHCHECK_MARGIN_MS}ms margin), or unset LB_HEALTHCHECK_INTERVAL_MS."
        end
      end

      # Signal-driven graceful shutdown coordinator matching @molecule/api-process-lifecycle-express.
      class GracefulShutdown
        def initialize(server:, provider:, **options)
          @server = server
          @provider = provider
          @options = options
          @logger = options[:logger] || DefaultLogger
          @exit = options[:exit] || ->(code) { Kernel.exit(code) }
          @env = options[:env] || ENV
          @stopping = false
          @previous_traps = {}
          @flip_wait_ms = resolve_and_check_flip_wait
          install_traps(options.fetch(:signals, %w[SIGTERM SIGINT])) unless options[:install_signals] == false
        end

        def stop(signal = 'SIGTERM')
          return force_exit(signal) if @stopping

          @stopping = true
          execute_shutdown(signal)
        end

        def uninstall
          @previous_traps.each { |sig, prev| Signal.trap(sig, prev || 'DEFAULT') }
          @previous_traps.clear
        end

        private

        def resolve_and_check_flip_wait
          declaration = ShutdownConfig.resolve_healthcheck_declaration(env: @env)
          wait = ShutdownConfig.resolve_flip_wait_ms(flip_wait_ms: @options[:flip_wait_ms], declaration:, env: @env)
          warning = ShutdownConfig.check_healthcheck_consistency(declaration:, flip_wait_ms: wait)
          @logger.warn(warning) if warning
          wait
        end

        def install_traps(signals)
          signals.each do |sig|
            @previous_traps[sig] = Signal.trap(sig) { Thread.new { stop(sig) } }
          rescue ArgumentError
            nil
          end
        end

        def force_exit(signal)
          @logger.warn("Second #{signal} during shutdown — exiting immediately.")
          @exit.call(1)
          nil
        end

        def execute_shutdown(signal)
          drain_timeout = @options[:drain_timeout_ms] ||
                          ShutdownConfig.resolve_lifecycle_number('SHUTDOWN_TIMEOUT_MS', 25_000, env: @env)
          run_drain_phase(signal)
          close_listener(drain_timeout)
          finalize_hooks(signal)
          @exit.call(0)
        rescue StandardError => e
          @logger.error('Graceful shutdown failed; exiting with code 1.', { error: e })
          @exit.call(1)
        end

        def run_drain_phase(signal)
          @provider.start_draining(signal)
          @logger.info("Draining before shutdown (#{signal}): #{@provider.in_flight_requests} request(s) in flight.")
          run_drain_hooks_safely(signal)
          sleep(@flip_wait_ms / 1000.0) if @flip_wait_ms.positive?
        end

        def run_drain_hooks_safely(signal)
          @provider.run_drain_hooks(signal)
        rescue StandardError => e
          @logger.error('Drain hooks failed; the load-balancer flip window still runs.', { error: e })
        end

        def close_listener(drain_timeout)
          close_idle_safely
          close_server_safely
          @server.close_idle_connections if @server.respond_to?(:close_idle_connections)
          return if @provider.wait_for_requests_to_drain([0, drain_timeout].max)

          @logger.warn("Drain timed out after #{drain_timeout}ms with #{@provider.in_flight_requests} " \
                       'request(s) still open — closing connections.')
          @server.close_all_connections if @server.respond_to?(:close_all_connections)
        end

        def close_idle_safely
          @server.close_idle_connections if @server.respond_to?(:close_idle_connections)
        rescue StandardError => e
          @logger.debug('closeIdleConnections after the flip window failed', { error: e })
        end

        def close_server_safely
          @server.close if @server.respond_to?(:close)
        rescue StandardError => e
          @logger.debug('server.close() during shutdown failed', { error: e })
        end

        def finalize_hooks(signal)
          report = @provider.run_shutdown_hooks(signal)
          @logger.info("Shutdown complete (#{signal}) in #{report[:durationMs]}ms; " \
                       "#{report[:hooks].length} hook(s) ran.")
        end
      end
    end
  end
end
