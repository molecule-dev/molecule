# frozen_string_literal: true

require_relative 'rollout_policy'

module Molecule
  module Providers
    module Deploy
      # Retirement, capacity-floor and reverse-cleanup helpers for grow-then-shrink rollouts.
      module GrowThenShrinkRetire
        private

        def retire_phase
          if RolloutPolicy.cancelled?(@options[:isCancelled])
            abort_rollout('cancelled', 'The deploy was cancelled before retiring the old instances.')
          end
          return if @joined.empty?

          check_capacity_floor
          @current.each { |old| retire_instance(old) }
        end

        def check_capacity_floor
          capacity = @joined.length + (@options[:primaryServing] ? 1 : 0)
          return unless @current.any? && capacity < @policy[:minHealthy]

          abort_rollout('capacity',
                        "Retiring the old set would leave #{capacity} healthy instances, " \
                        "below the floor of #{@policy[:minHealthy]}.")
        end

        def retire_instance(old)
          try_retire_step(old, 'leave', 'Could not remove an old copy from the edge') { @provider.leave(old) }
          try_retire_step(old, 'drain', 'An old copy did not finish draining cleanly') do
            @provider.drain(old, @policy[:drainMs])
          end
          try_retire_step(old, 'destroy', 'Could not destroy an old copy') do
            @provider.destroy(old)
            @retired << old
          end
        end

        def try_retire_step(old, step, prefix)
          yield
        rescue StandardError => e
          @failures << { instance: old, step:, error: e }
          @log.call("#{prefix}: #{e.message}.")
        end

        def abort_rollout(role, message, cause = nil)
          rolled_back = []
          rollback_failures = []
          @created.reverse_each { |inst| cleanup_created(inst, rolled_back, rollback_failures) }
          err = RolloutPolicy::RolloutAbortedError.new(
            message, { role:, rolledBack: rolled_back, rollbackFailures: rollback_failures,
                       outcome: outcome('aborted') }
          )
          cause ? raise(err, cause:) : raise(err)
        end

        def cleanup_created(instance, rolled_back, rollback_failures)
          leave_created(instance, rollback_failures) if @possibly_joined.include?(instance[:id])
          @provider.destroy(instance)
          rolled_back << instance[:id]
        rescue StandardError => e
          rollback_failures << { instance:, step: 'destroy', error: e }
          @log.call("Could not destroy a new copy: #{e.message}.")
        end

        def leave_created(instance, rollback_failures)
          @provider.leave(instance)
        rescue StandardError => e
          rollback_failures << { instance:, step: 'leave', error: e }
          @log.call("Could not remove a new copy from the edge: #{e.message}.")
        end

        def outcome(status)
          { status:, created: @created.dup, upstreams: @joined.dup, retired: @retired.dup,
            failures: @failures.dup, rolledBack: [], rollbackFailures: [] }
        end

        def empty_outcome(status, upstreams)
          { status:, created: [], upstreams:, retired: [], failures: [], rolledBack: [], rollbackFailures: [] }
        end
      end

      # Grow-then-shrink rollout execution with capacity floor and reverse cleanup.
      class GrowThenShrink
        include GrowThenShrinkRetire

        def initialize(options)
          @options = options
          @provider = options.fetch(:provider)
          @current = Array(options[:current]).dup
          @policy = RolloutPolicy.resolve_rollout_policy(options[:policy], @current.empty? ? 1 : @current.length)
          @log = RolloutPolicy.safe_log(options[:log])
          @now = options[:now] || RolloutPolicy.default_now
          @sleep = options[:sleep] || RolloutPolicy.default_sleep
          reset_state
        end

        def run
          raise 'soakMs requires provider.isServing' if @policy[:soakMs].positive? && !serving_capable?

          resumed = try_resume
          return resumed if resumed

          grow_phase
          retire_phase
          outcome('completed')
        end

        private

        def reset_state
          @created = []
          @joined = []
          @possibly_joined = Set.new
          @retired = []
          @failures = []
        end

        def serving_capable? = @provider.respond_to?(:serving?)

        def try_resume
          return nil unless @policy[:resume] && @provider.respond_to?(:list)

          listed = @provider.list
          return nil unless resume_complete?(listed)

          @log.call("Rollout is already complete: #{listed.length} instance(s) serving.")
          empty_outcome('completed', listed.dup)
        rescue StandardError => e
          @log.call("Could not list the current instances (#{e.message}); rolling anyway.")
          nil
        end

        def resume_complete?(listed)
          ids = listed.filter_map { |inst| inst[:id] unless inst[:id].to_s.empty? }.uniq
          return false unless listed.length == @policy[:replicas] && ids.length == listed.length

          !serving_capable? || listed.all? { |inst| @provider.serving?(inst) }
        end

        def grow_phase
          (@policy[:replicas] - 1).times do |index|
            if RolloutPolicy.cancelled?(@options[:isCancelled])
              abort_rollout('cancelled', 'The deploy was cancelled before all copies were started.')
            end
            instance = create_and_gate(index)
            join_and_soak(instance, index)
            @log.call("Copy #{index + 2} is ready and serving.")
          end
        end

        def create_and_gate(index)
          instance = create_copy(index)
          @created << instance
          gate_copy(instance, index)
          instance
        end

        def create_copy(index)
          @provider.create(index)
        rescue StandardError => e
          abort_rollout('create', "Could not start copy #{index + 2}: #{e.message}", e)
        end

        def gate_copy(instance, index)
          ready = @provider.wait_ready(instance, @policy[:readinessTimeoutMs])
          abort_rollout('ready', "Copy #{index + 2} did not become ready in time.") unless ready
        rescue RolloutPolicy::RolloutAbortedError
          raise
        rescue StandardError => e
          abort_rollout('ready', "Copy #{index + 2} did not become ready: #{e.message}", e)
        end

        def join_and_soak(instance, index)
          @possibly_joined.add(instance[:id])
          join_copy(instance, index)
          @joined << instance
          soak_copy(instance, index) if @policy[:soakMs].positive? && serving_capable?
        end

        def join_copy(instance, index)
          @provider.join(instance)
        rescue StandardError => e
          abort_rollout('join', "Copy #{index + 2} could not join the edge: #{e.message}", e)
        end

        def soak_copy(instance, index)
          ctx = { is_serving: ->(i) { @provider.serving?(i) }, policy: @policy,
                  now: @now, sleep: @sleep, log: @log }
          return if RolloutPolicy.soak_serving?(instance, ctx)

          abort_rollout('ready', "Copy #{index + 2} did not stay healthy for #{(@policy[:soakMs] / 1000.0).round} s.")
        end
      end
    end
  end
end
