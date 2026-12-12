# frozen_string_literal: true

module Molecule
  module Providers
    module Deploy
      # Policy defaults, abort error and soak helpers for deploy rollouts.
      module RolloutPolicy
        DEFAULT_ROLLOUT_DRAIN_MS = 25_000
        DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS = 120_000
        DEFAULT_SOAK_PROBE_MS = 2000
        DEFAULT_MIN_HEALTHY = 1

        # Raised when a grow-then-shrink or in-place rollout aborts after cleanup/rollback.
        class RolloutAbortedError < StandardError
          attr_reader :role, :failed, :rolled_back, :rollback_failures, :outcome

          def error_key = 'deploy-rollout.error.aborted'

          def initialize(message, details = {})
            super(message)
            @role = details[:role]
            @failed = details[:failed]
            @rolled_back = details[:rolledBack] || details[:rolled_back] || []
            @rollback_failures = details[:rollbackFailures] || details[:rollback_failures] || []
            @outcome = details[:outcome]
          end
        end

        module_function

        def resolve_rollout_policy(policy, instance_count)
          pol = policy || {}
          soak_ms = clamped_int(pol[:soakMs], 0, 0)
          derived = derived_min_healthy(pol, instance_count)
          {
            replicas: clamped_int(pol[:replicas], instance_count, 1),
            minHealthy: clamped_int(pol[:minHealthy], derived, 1),
            rollback: pol[:rollback] || 'reverse',
            resume: pol[:resume].nil? || pol[:resume],
            **resolve_timing_policy(pol, soak_ms)
          }
        end

        def clamped_int(value, fallback, min) = [min, (value || fallback).floor].max

        def resolve_timing_policy(pol, soak_ms)
          {
            soakMs: soak_ms,
            soakProbeMs: clamped_int(pol[:soakProbeMs], DEFAULT_SOAK_PROBE_MS, 1),
            soakGraceMs: clamped_int(pol[:soakGraceMs], soak_ms + 60_000, 1),
            drainMs: clamped_int(pol[:drainMs], DEFAULT_ROLLOUT_DRAIN_MS, 0),
            readinessTimeoutMs: clamped_int(pol[:readinessTimeoutMs], DEFAULT_ROLLOUT_READINESS_TIMEOUT_MS, 1)
          }
        end

        def derived_min_healthy(pol, instance_count)
          return DEFAULT_MIN_HEALTHY if pol[:maxUnavailable].nil?

          [1, instance_count - [0, pol[:maxUnavailable].floor].max].max
        end

        def describe_rollout_result(outcome, replicas)
          return nil if replicas <= 1

          copies = replicas == 1 ? 'copy' : 'copies'
          retired_count = outcome.fetch(:retired).length
          retired_word = retired_count == 1 ? 'copy' : 'copies'
          "Running #{replicas} #{copies} of this app. Replaced #{retired_count} old #{retired_word} " \
            'one at a time. Each was told to finish its requests first.'
        end

        def cancelled?(probe)
          return false unless probe

          !probe.call.then { |value| value.nil? || value == false }
        rescue StandardError
          false
        end

        def safe_log(sink)
          lambda do |line|
            sink&.call(line)
          rescue StandardError
            nil
          end
        end

        def default_now = -> { (Time.now.to_f * 1000).to_i }
        def default_sleep = ->(ms) { sleep(ms / 1000.0) if ms.positive? }
        def soak_serving?(instance, ctx) = RolloutSoak.soak_serving?(instance, ctx)
      end

      # Continuous-health soak loop shared by grow-then-shrink and in-place rollouts.
      module RolloutSoak
        module_function

        def soak_serving?(instance, ctx)
          deadline = ctx[:now].call + ctx[:policy][:soakGraceMs]
          state = { healthy_since: nil, last_healthy: false }
          soak_loop?(instance, ctx, state, deadline)
        end

        def soak_loop?(instance, ctx, state, deadline)
          loop do
            at = ctx[:now].call
            return true if soak_step_done?(instance, probe_instance?(ctx[:is_serving], instance), at, state, ctx)
            return soak_timeout?(instance, ctx) if at >= deadline

            ctx[:sleep].call((deadline - at).clamp(1, ctx[:policy][:soakProbeMs]))
          end
        end

        def probe_instance?(is_serving, instance)
          is_serving.call(instance) == true
        rescue StandardError
          false
        end

        def soak_step_done?(instance, healthy, at, state, ctx)
          return record_soak_healthy?(instance, at, state, ctx) if healthy

          reset_soak_window(instance, state, ctx)
          false
        end

        def record_soak_healthy?(instance, at, state, ctx)
          state[:healthy_since] ||= at
          state[:last_healthy] = true
          return false unless at - state[:healthy_since] >= ctx[:policy][:soakMs]

          ctx[:log].call("Instance #{instance[:id]}: healthy for #{(ctx[:policy][:soakMs] / 1000.0).round} s.")
          true
        end

        def reset_soak_window(instance, state, ctx)
          if state[:last_healthy]
            ctx[:log].call("Instance #{instance[:id]}: stopped answering — restarting its soak window.")
          end
          state[:healthy_since] = nil
          state[:last_healthy] = false
        end

        def soak_timeout?(instance, ctx)
          ctx[:log].call("Instance #{instance[:id]}: never stayed healthy for the soak window — giving up.")
          false
        end
      end
    end
  end
end
