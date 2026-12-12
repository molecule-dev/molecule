# frozen_string_literal: true

require 'monitor'

module Molecule
  module Providers
    module Lifecycle
      # Runs a callable with a wall-clock timeout without leaking background exceptions.
      module BoundedExecution
        TIMED_OUT = Object.new.freeze

        module_function

        def run(timeout_ms, &)
          return yield unless timeout_ms.is_a?(Numeric) && timeout_ms.finite? && timeout_ms.positive?

          box = { outcome: nil, raised: nil }
          worker = spawn_worker(box, &)
          return timed_out(worker) unless worker.join(timeout_ms / 1000.0)
          raise box[:raised] if box[:raised]

          box[:outcome]
        end

        def spawn_worker(box)
          worker = Thread.new do
            box[:outcome] = yield
          rescue StandardError => e
            box[:raised] = e
          end
          worker.report_on_exception = false
          worker
        end

        def timed_out(worker)
          worker.kill
          TIMED_OUT
        end
      end

      # Default quiet logger used when the caller does not pass one.
      module DefaultLogger
        module_function

        def info(message, context = nil) = Kernel.warn("[lifecycle] #{message} #{context}".rstrip)
        def warn(message, context = nil) = Kernel.warn("[lifecycle] #{message} #{context}".rstrip)
        def error(message, context = nil) = Kernel.warn("[lifecycle] #{message} #{context}".rstrip)
        def debug(_message, _context = nil) = nil
      end

      # One-shot boot warm-up gate plus consecutive passing-probe streak tracker.
      class WarmupGate
        DEFAULT_WARMUP_TIMEOUT_MS = 45_000
        DEFAULT_CONSECUTIVE_READY_PASSES = 2

        def initialize(timeout_ms: nil, consecutive_passes: nil, now: nil, logger: nil)
          @default_timeout_ms = timeout_ms || DEFAULT_WARMUP_TIMEOUT_MS
          @required_passes = [1, consecutive_passes || DEFAULT_CONSECUTIVE_READY_PASSES].max
          @now = now || -> { (Time.now.to_r * 1000).floor }
          @logger = logger || DefaultLogger
          @lock = Monitor.new
          @steps = {}
          reset
        end

        def register_step(step)
          name = step.fetch(:name)
          @lock.synchronize { @steps[name] = step }
          -> { @lock.synchronize { @steps.delete(name) if @steps[name].equal?(step) } }
        end

        def run(extra_steps = [], timeout_ms: nil, logger: nil)
          @lock.synchronize do
            return @report if @report

            execute_pass(extra_steps, timeout_ms || @default_timeout_ms, logger || @logger)
          end
        end

        def settled? = @lock.synchronize { @settled }
        alias is_settled settled?

        def mark_settled
          @lock.synchronize { @settled = true }
          nil
        end

        def observe(passing)
          @lock.synchronize do
            unless @settled && passing
              @streak = 0
              return false
            end
            @streak += 1
            @streak >= @required_passes
          end
        end

        def reset
          @lock.synchronize do
            @settled = false
            @report = nil
            @generation = (@generation || 0) + 1
            @streak = 0
          end
          nil
        end

        private

        def execute_pass(extra_steps, pass_timeout_ms, pass_logger)
          pass_generation = @generation
          started = @now.call
          reports = (@steps.values + extra_steps).map { |step| run_step(step, pass_timeout_ms, pass_logger) }
          report = { ok: reports.all? { |entry| entry[:ok] }, durationMs: @now.call - started, steps: reports }
          if pass_generation == @generation
            @settled = true
            @report = report
          end
          report
        end

        def run_step(step, default_timeout_ms, log)
          started = @now.call
          timeout = step[:timeoutMs] || step[:timeout_ms] || default_timeout_ms
          outcome = BoundedExecution.run(timeout) { step.fetch(:run).call }
          return timeout_report(step[:name], timeout, started, log) if outcome.equal?(BoundedExecution::TIMED_OUT)

          { name: step[:name], ok: true, durationMs: @now.call - started }
        rescue StandardError => e
          failure_report(step[:name], e, started, log)
        end

        def failure_report(name, error, started, log)
          log.error("Warm-up step '#{name}' failed; readiness opens when the pass settles.", { error: })
          { name:, ok: false, durationMs: @now.call - started, error: error.message }
        end

        def timeout_report(name, timeout_ms, started, log)
          log.warn("Warm-up step '#{name}' did not settle within #{timeout_ms}ms; " \
                   'readiness opens when the pass settles.')
          { name:, ok: false, durationMs: @now.call - started,
            error: "timed out after #{timeout_ms}ms", timedOut: true }
        end
      end
    end
  end
end
