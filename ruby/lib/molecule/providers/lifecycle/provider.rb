# frozen_string_literal: true

require 'monitor'
require_relative 'warmup'

module Molecule
  module Providers
    module Lifecycle
      # Runs named checks and ordered hooks with per-item timeouts and normalized reports.
      module RunnerHelpers
        module_function

        def normalize_outcome(outcome)
          return { ok: false } if outcome == false
          return normalize_hash_outcome(outcome) if outcome.is_a?(Hash) && outcome.key?(:ok)

          { ok: true }
        end

        def normalize_hash_outcome(outcome)
          result = { ok: outcome[:ok] == true }
          result[:detail] = outcome[:detail] if outcome.key?(:detail) && !outcome[:detail].nil?
          result
        end

        def run_check(check, default_timeout_ms, now)
          started = now.call
          timeout = check[:timeoutMs] || check[:timeout_ms] || default_timeout_ms
          critical = check.fetch(:critical, true)
          outcome = BoundedExecution.run(timeout) { check.fetch(:check).call }
          build_check_report(check[:name], critical, outcome, timeout, now.call - started)
        rescue StandardError => e
          { name: check[:name], ok: false, critical:, durationMs: now.call - started, detail: e.message }
        end

        def build_check_report(name, critical, outcome, timeout, duration)
          if outcome.equal?(BoundedExecution::TIMED_OUT)
            return { name:, ok: false, critical:, durationMs: duration,
                     detail: "timed out after #{timeout}ms", timedOut: true }
          end

          normalized = normalize_outcome(outcome)
          report = { name:, ok: normalized[:ok], critical:, durationMs: duration }
          report[:detail] = normalized[:detail] if normalized.key?(:detail)
          report
        end

        def sort_entries(entries)
          entries.sort_by { |entry| [entry[:hook][:order] || 0, entry[:sequence]] }
        end

        def run_hook(hook, kind, default_timeout_ms, ctx, &)
          started = ctx[:now].call
          timeout = hook[:timeoutMs] || hook[:timeout_ms] || default_timeout_ms
          outcome = BoundedExecution.run(timeout, &)
          return hook_timeout(hook[:name], kind, timeout, started, ctx) if outcome.equal?(BoundedExecution::TIMED_OUT)

          { name: hook[:name], ok: true, durationMs: ctx[:now].call - started }
        rescue StandardError => e
          hook_failure(hook[:name], kind, e, started, ctx)
        end

        def hook_timeout(name, kind, timeout, started, ctx)
          msg = "timed out after #{timeout}ms"
          ctx[:logger].error("#{kind} hook '#{name}' #{msg}.")
          ctx[:on_hook_error]&.call(name, RuntimeError.new(msg))
          { name:, ok: false, durationMs: ctx[:now].call - started, error: msg, timedOut: true }
        end

        def hook_failure(name, kind, error, started, ctx)
          ctx[:logger].error("#{kind} hook '#{name}' failed.", { error: })
          ctx[:on_hook_error]&.call(name, error)
          { name:, ok: false, durationMs: ctx[:now].call - started, error: error.message }
        end
      end

      # Registration and in-flight request tracking primitives for the Express lifecycle provider.
      module ProviderState
        def state = @lock.synchronize { @state }

        def mark_ready
          @lock.synchronize { @state = 'ready' if @state == 'starting' }
          @warmup_gate.run
          nil
        end

        def draining? = @lock.synchronize { %w[draining stopped].include?(@state) }
        alias is_draining draining?

        def start_draining(reason = nil)
          @lock.synchronize do
            return if @state == 'stopped'

            @drain_reason = reason unless reason.nil?
            @state = 'draining'
          end
          nil
        end

        def begin_request
          @lock.synchronize { @in_flight += 1 }
          released = false
          lambda do
            @lock.synchronize do
              next if released

              released = true
              @in_flight = [0, @in_flight - 1].max
              @idle_cond.broadcast if @in_flight.zero?
            end
          end
        end

        def in_flight_requests = @lock.synchronize { @in_flight }

        def wait_for_requests_to_drain(timeout_ms)
          deadline = Process.clock_gettime(Process::CLOCK_MONOTONIC) + ([0, timeout_ms].max / 1000.0)
          @lock.synchronize do
            while @in_flight.positive?
              remaining = deadline - Process.clock_gettime(Process::CLOCK_MONOTONIC)
              return false if remaining <= 0

              @idle_cond.wait(remaining)
            end
            true
          end
        end

        private

        def register_check(map, check)
          name = check.fetch(:name)
          @lock.synchronize { map[name] = check }
          -> { @lock.synchronize { map.delete(name) if map[name].equal?(check) } }
        end

        def register_ordered(map, hook)
          name = hook.fetch(:name)
          @lock.synchronize { map[name] = { hook:, sequence: (@sequence += 1) } }
          -> { @lock.synchronize { map.delete(name) if map.dig(name, :hook).equal?(hook) } }
        end
      end

      # Process-lifecycle provider matching @molecule/api-process-lifecycle-express.
      class Provider
        include ProviderState

        def initialize(**options)
          @check_timeout = options.fetch(:default_check_timeout_ms, 2_000)
          @hook_timeout = options.fetch(:default_hook_timeout_ms, 10_000)
          @now = options[:now] || -> { (Time.now.to_r * 1000).floor }
          @logger = options[:logger] || DefaultLogger
          @on_hook_error = options[:on_hook_error]
          @started_at = @now.call
          init_state(options[:default_warmup_step_timeout_ms], options[:consecutive_ready_passes])
        end

        def register_readiness_check(check) = register_check(@readiness_checks, check)
        def register_liveness_check(check) = register_check(@liveness_checks, check)
        def register_shutdown_hook(hook) = register_ordered(@shutdown_hooks, hook)
        def register_drain_hook(hook) = register_ordered(@drain_hooks, hook)
        def register_warmup_step(step) = @warmup_gate.register_step(step)
        def run_warmup = @warmup_gate.run
        def warm? = @warmup_gate.settled?
        alias is_warm warm?

        def readiness_report
          return draining_readiness if draining?

          checks = run_all_checks(@readiness_checks)
          passing = state == 'ready' && all_critical_passed?(checks)
          { ready: @warmup_gate.observe(passing), state:, draining: false,
            warm: warm?, inFlightRequests: in_flight_requests, checks: }
        end
        alias is_ready readiness_report

        def liveness_report
          checks = run_all_checks(@liveness_checks)
          { live: state != 'stopped' && all_critical_passed?(checks), state:,
            uptimeMs: @now.call - @started_at, checks: }
        end
        alias is_live liveness_report

        def run_drain_hooks(reason = nil)
          @lock.synchronize { return @drain_report if @drain_report }
          ordered = @lock.synchronize { RunnerHelpers.sort_entries(@drain_hooks.values) }
          reports = ordered.map do |entry|
            RunnerHelpers.run_hook(entry[:hook], 'Drain', @hook_timeout, hook_ctx) { entry[:hook][:run].call(reason) }
          end
          @lock.synchronize { @drain_report = reports }
        end

        def run_shutdown_hooks(reason = nil)
          @lock.synchronize { return @shutdown_report if @shutdown_report }
          execute_shutdown_hooks(reason)
        end

        private

        def init_state(warmup_timeout, consecutive_passes)
          @lock = Monitor.new
          @idle_cond = @lock.new_cond
          @state = 'starting'
          @drain_reason = nil
          @in_flight = 0
          @sequence = 0
          init_registries(warmup_timeout, consecutive_passes)
        end

        def init_registries(warmup_timeout, consecutive_passes)
          @readiness_checks = {}
          @liveness_checks = {}
          @shutdown_hooks = {}
          @drain_hooks = {}
          @drain_report = nil
          @shutdown_report = nil
          @warmup_gate = WarmupGate.new(timeout_ms: warmup_timeout, consecutive_passes:,
                                        now: @now, logger: @logger)
        end

        def run_all_checks(map)
          @lock.synchronize { map.values }.map { |c| RunnerHelpers.run_check(c, @check_timeout, @now) }
        end

        def all_critical_passed?(reports) = reports.all? { |r| r[:ok] || !r[:critical] }

        def draining_readiness
          { ready: false, state:, draining: true, warm: warm?,
            inFlightRequests: in_flight_requests, checks: [] }
        end

        def execute_shutdown_hooks(reason)
          started = @now.call
          in_flight_at_start = in_flight_requests
          start_draining(reason)
          ordered = @lock.synchronize { RunnerHelpers.sort_entries(@shutdown_hooks.values) }
          reports = ordered.map do |entry|
            RunnerHelpers.run_hook(entry[:hook], 'Shutdown', @hook_timeout, hook_ctx) { entry[:hook][:run].call }
          end
          build_shutdown_report(started, in_flight_at_start, reports)
        end

        def build_shutdown_report(started, in_flight_at_start, reports)
          @lock.synchronize do
            @state = 'stopped'
            report = { state: @state, durationMs: @now.call - started,
                       inFlightAtStart: in_flight_at_start, hooks: reports }
            report[:reason] = @drain_reason unless @drain_reason.nil?
            @shutdown_report = report
          end
        end

        def hook_ctx = { now: @now, logger: @logger, on_hook_error: @on_hook_error }
      end
    end
  end
end
