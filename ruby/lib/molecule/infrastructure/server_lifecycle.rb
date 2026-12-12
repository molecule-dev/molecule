# frozen_string_literal: true

require 'monitor'
require_relative '../logger'
require_relative '../process_lifecycle'
require_relative '../providers/lifecycle/warmup'

module Molecule
  module Infrastructure
    # Standalone process-lifecycle provider and installer shared by Fastify and NestJS servers.
    module ServerLifecycle
      DEFAULT_CHECK_TIMEOUT_MS = 2_000
      DEFAULT_HOOK_TIMEOUT_MS = 10_000
      DEFAULT_WARMUP_TIMEOUT_MS = 45_000
      DEFAULT_DRAIN_TIMEOUT_MS = 25_000

      # Check and bounded-step runner matching server-default-{fastify,nestjs}/src/lifecycle.ts.
      module Runners
        module_function

        def run_check(check)
          started = now_ms
          timeout = check[:timeoutMs] || DEFAULT_CHECK_TIMEOUT_MS
          critical = check[:critical] != false
          outcome = Providers::Lifecycle::BoundedExecution.run(timeout) { check.fetch(:check).call }
          format_check(check[:name], critical, outcome, timeout, now_ms - started)
        rescue StandardError => e
          { name: check[:name], ok: false, critical:, durationMs: now_ms - started, detail: e.message }
        end

        def format_check(name, critical, outcome, timeout, duration)
          if outcome.equal?(Providers::Lifecycle::BoundedExecution::TIMED_OUT)
            return { name:, ok: false, critical:, durationMs: duration,
                     detail: "Check timed out after #{timeout}ms", timedOut: true }
          end
          return { name:, ok: false, critical:, durationMs: duration } if outcome == false
          return format_hash_check(name, critical, outcome, duration) if outcome.is_a?(Hash)

          { name:, ok: true, critical:, durationMs: duration }
        end

        def format_hash_check(name, critical, outcome, duration)
          result = { name:, ok: outcome[:ok], critical:, durationMs: duration }
          result[:detail] = outcome[:detail] unless outcome[:detail].nil?
          result
        end

        def run_step(name, timeout_ms, &)
          started = now_ms
          outcome = Providers::Lifecycle::BoundedExecution.run(timeout_ms, &)
          if outcome.equal?(Providers::Lifecycle::BoundedExecution::TIMED_OUT)
            return { name:, ok: false, durationMs: now_ms - started,
                     error: "Timed out after #{timeout_ms}ms", timedOut: true }
          end
          { name:, ok: true, durationMs: now_ms - started }
        rescue StandardError => e
          { name:, ok: false, durationMs: now_ms - started, error: e.message }
        end

        def now_ms = (Time.now.to_r * 1000).floor
      end

      # Registration and in-flight tracking helpers for StandaloneProvider.
      module StandaloneState
        def state = @lock.synchronize { @state }
        def draining? = @lock.synchronize { %w[draining stopped].include?(@state) }
        alias is_draining draining?

        def in_flight_requests = @lock.synchronize { @in_flight }
        def warm? = @lock.synchronize { @warm }
        alias is_warm warm?

        def start_draining(reason = nil)
          @lock.synchronize do
            return if %w[draining stopped].include?(@state)

            @state = 'draining'
            @drain_reason = reason
          end
        end

        def begin_request
          @lock.synchronize { @in_flight += 1 }
          released = false
          lambda do
            @lock.synchronize do
              next if released

              released = true
              @in_flight = [0, @in_flight - 1].max
              @cond.broadcast if @in_flight.zero?
            end
          end
        end

        def wait_for_requests_to_drain(timeout_ms)
          deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + ([0, timeout_ms].max / 1000.0)
          @lock.synchronize do
            while @in_flight.positive?
              rem = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
              return false if rem <= 0

              @cond.wait(rem)
            end
            true
          end
        end

        def register_readiness_check(check) = add_item(:ready, check)
        def register_liveness_check(check) = add_item(:live, check)
        def register_shutdown_hook(hook) = add_ordered(:shutdown, hook)
        def register_drain_hook(hook) = add_ordered(:drain, hook)

        def register_warmup_step(step)
          @lock.synchronize do
            @registries[:warmup] << step
            @warm = false unless @warmup_report
          end
          -> { @lock.synchronize { @registries[:warmup].delete(step) } }
        end

        private

        def add_item(key, item)
          @lock.synchronize { @registries[key] << item }
          -> { @lock.synchronize { @registries[key].delete(item) } }
        end

        def add_ordered(key, hook)
          entry = @lock.synchronize { { hook:, seq: (@sequence += 1) } }
          @lock.synchronize { @registries[key] << entry }
          -> { @lock.synchronize { @registries[key].delete(entry) } }
        end

        def sorted(key) = @lock.synchronize { @registries[key].sort_by { |e| [e[:hook][:order] || 0, e[:seq]] } }
      end

      # Standalone Node-style ProcessLifecycleProvider with zero Express dependency.
      class StandaloneProvider
        include StandaloneState

        def initialize
          @started_at = Runners.now_ms
          @state = 'starting'
          @in_flight = 0
          @drain_reason = nil
          @warm = true
          init_synchronization
        end

        def mark_ready
          should_warm = transition_to_ready
          return unless should_warm

          @lock.synchronize { @warm = false }
          run_warmup
        end

        def run_warmup
          @lock.synchronize { return @warmup_report if @warmup_report }
          started = Runners.now_ms
          steps = run_warmup_steps
          @lock.synchronize do
            @warm = true
            @warmup_report = { ok: steps.all? { |s| s[:ok] }, durationMs: Runners.now_ms - started, steps: }
          end
        end

        def run_drain_hooks(reason = nil)
          active_reason = reason || @lock.synchronize { @drain_reason }
          sorted(:drain).map do |entry|
            hook = entry[:hook]
            timeout = hook[:timeoutMs] || DEFAULT_HOOK_TIMEOUT_MS
            Runners.run_step(hook[:name], timeout) { hook[:run].call(active_reason) }
          end
        end

        def readiness_report
          return draining_report if draining?

          checks = run_checks(:ready)
          ready = state == 'ready' && warm? && critical_passed?(checks)
          { ready:, state:, draining: false, warm: warm?, inFlightRequests: in_flight_requests, checks: }
        end
        alias is_ready readiness_report

        def liveness_report
          checks = run_checks(:live)
          { live: state != 'stopped' && critical_passed?(checks), state:,
            uptimeMs: Runners.now_ms - @started_at, checks: }
        end
        alias is_live liveness_report

        def run_shutdown_hooks(reason = nil)
          @lock.synchronize { return @shutdown_report if @shutdown_report }
          started = Runners.now_ms
          in_flight_at_start = in_flight_requests
          final_reason = reason || @lock.synchronize { @drain_reason }
          hooks = sorted(:shutdown).map do |entry|
            hook = entry[:hook]
            Runners.run_step(hook[:name], hook[:timeoutMs] || DEFAULT_HOOK_TIMEOUT_MS) { hook[:run].call }
          end
          build_shutdown(started, in_flight_at_start, final_reason, hooks)
        end

        private

        def init_synchronization
          @warmup_report = nil
          @shutdown_report = nil
          @sequence = 0
          @lock = Monitor.new
          @cond = @lock.new_cond
          @registries = { ready: [], live: [], shutdown: [], drain: [], warmup: [] }
        end

        def transition_to_ready
          @lock.synchronize do
            next false unless @state == 'starting'

            @state = 'ready'
            !@registries[:warmup].empty? && @warmup_report.nil?
          end
        end

        def run_warmup_steps
          @lock.synchronize { @registries[:warmup].dup }.map do |step|
            Runners.run_step(step[:name], step[:timeoutMs] || DEFAULT_WARMUP_TIMEOUT_MS) { step[:run].call }
          end
        end

        def run_checks(key) = @lock.synchronize { @registries[key].dup }.map { |c| Runners.run_check(c) }
        def critical_passed?(checks) = checks.all? { |c| !c[:critical] || c[:ok] }

        def draining_report
          { ready: false, state:, draining: true, warm: warm?,
            inFlightRequests: in_flight_requests, checks: [] }
        end

        def build_shutdown(started, in_flight_at_start, reason, hooks)
          @lock.synchronize do
            @state = 'stopped'
            report = { state: @state, durationMs: Runners.now_ms - started,
                       inFlightAtStart: in_flight_at_start, hooks: }
            report[:reason] = reason unless reason.nil?
            @shutdown_report = report
          end
        end
      end

      # Lifecycle handle mounted on Fastify or NestJS server instances.
      class Handle
        attr_reader :provider

        def initialize(server_label:, provider:, on_close:, options: {}, production: false)
          @label = server_label
          @provider = provider
          @on_close = on_close
          @options = options
          @production = production
          @stopping = false
          @exit = options[:exit] || ->(code) { Kernel.exit(code) }
          @traps = {}
        end

        def mark_ready = @provider.mark_ready

        def install_signals
          uninstall
          (@options[:signals] || %w[SIGTERM SIGINT]).each do |sig|
            @traps[sig] = Signal.trap(sig) { Thread.new { stop(sig) } }
          rescue ArgumentError
            nil
          end
        end

        def uninstall
          @traps.each { |sig, prev| Signal.trap(sig, prev || 'DEFAULT') }
          @traps.clear
        end

        def stop(signal = 'SIGTERM')
          return force_exit(signal) if @stopping

          @stopping = true
          run_stop_sequence(signal)
        end

        private

        def force_exit(signal)
          Logger.warn("Second #{signal} during shutdown — exiting immediately.")
          @exit.call(1)
        end

        def run_stop_sequence(signal)
          drain_and_close(signal, resolve_flip_wait, resolve_drain_timeout)
          @provider.run_shutdown_hooks(signal)
          @exit.call(0)
        rescue StandardError => e
          Logger.error("#{@label} graceful shutdown failed; exiting with code 1.", { error: e })
          @exit.call(1)
        end

        def drain_and_close(signal, flip, drain)
          @provider.start_draining(signal)
          @provider.run_drain_hooks(signal)
          sleep(flip / 1000.0) if flip.positive?
          @on_close&.call
          @provider.wait_for_requests_to_drain([0, drain].max)
        end

        def resolve_flip_wait
          @options[:flip_wait_ms] || env_num('SHUTDOWN_LB_FLIP_WAIT_MS') || (@production ? 5_000 : 0)
        end

        def resolve_drain_timeout
          @options[:drain_timeout_ms] || env_num('SHUTDOWN_TIMEOUT_MS') || DEFAULT_DRAIN_TIMEOUT_MS
        end

        def env_num(key)
          raw = ENV.fetch(key, '').strip
          return nil if raw.empty?

          val = Float(raw, exception: false)
          val&.finite? ? val.to_i : nil
        end
      end

      module_function

      def mount_probes(app, provider)
        app.use(request_tracker(provider))
        app.get('/health/live') { |_req, res, _next| send_live(provider, res) }
        app.get('/health/ready') { |_req, res, _next| send_ready(provider, res) }
      end

      def request_tracker(provider)
        lambda do |req, res, next_fn|
          res.set_header('connection', 'close') if provider.is_draining
          return next_fn.call if ['/health/live', '/health/ready'].include?(req.path)

          release = provider.begin_request
          res.once('finish', &release)
          res.once('close', &release)
          next_fn.call
        end
      end

      def send_live(provider, res)
        report = provider.is_live
        res.set_header('cache-control', 'no-store')
        res.status(report[:live] ? 200 : 503).json(
          status: report[:live] ? 'live' : 'not_live', uptimeMs: report[:uptimeMs], checks: report[:checks]
        )
      end

      def send_ready(provider, res)
        report = provider.is_ready
        status = readiness_label(report)
        res.set_header('cache-control', 'no-store')
        res.set_header('connection', 'close') if report[:draining]
        res.status(report[:ready] ? 200 : 503).json(
          status:, state: report[:state], warm: report[:warm],
          inFlightRequests: report[:inFlightRequests], checks: report[:checks]
        )
      end

      def readiness_label(report)
        return 'ready' if report[:ready]

        report[:draining] ? 'draining' : 'not_ready'
      end
    end
  end
end
