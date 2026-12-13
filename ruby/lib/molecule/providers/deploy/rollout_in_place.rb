# frozen_string_literal: true

require_relative 'rollout_policy'

module Molecule
  module Providers
    module Deploy
      # Validation and rollback helpers shared by in-place rollouts.
      module InPlaceValidation
        private

        def resolve_machines
          list = @options[:machines] ? Array(@options[:machines]).dup : []
          list = @provider.list if list.empty? && @provider
          raise 'runInPlace: no instances to roll' if list.empty?

          validate_machine_ids!(list)
          list
        end

        def validate_machine_ids!(list)
          ids = list.map { |m| m[:id] }
          return unless ids.uniq.length != list.length || ids.any? { |id| id.nil? || id == '' }

          raise 'runInPlace: missing or duplicate instance id in the target list'
        end

        def validate_callbacks!
          validate_probe!
          raise 'runInPlace: nothing to apply — pass apply or a provider' unless @apply
          return unless !@restore && @policy[:rollback] == 'reverse'

          raise 'runInPlace: nothing to roll back with — pass rollback or a provider'
        end

        def validate_probe!
          return if @probe || @provider

          raise 'runInPlace: soakMs requires probeServing — a soak needs something to ask' if @policy[:soakMs].positive?

          return unless @machines.length > 1

          raise 'runInPlace: probeServing is required with more than one instance — without it the roll ' \
                'cannot prove another instance is serving before a restart'
        end

        def probe_serving_safe?(id)
          probe_serving(id) == true
        rescue StandardError
          false
        end

        def probe_serving(id)
          return @probe.call(id) if @probe

          if @provider
            machine = @machines.find { |c| c[:id] == id }
            return @provider.serving?(machine) if machine
          end

          raise 'runInPlace: no probeServing and no provider.isServing'
        end

        def capacity_error(machine, serving, floor)
          s_word = serving == 1 ? 'instance is' : 'instances are'
          f_word = floor == 1 ? 'is' : 'are'
          msg = "refusing to change instance #{machine[:id]}: #{serving} other #{s_word} serving " \
                "but #{floor} #{f_word} required, so this step would take capacity below the floor"
          RolloutPolicy::RolloutAbortedError.new(msg, role: 'capacity', failed: machine[:id])
        end

        def abort_in_place(abort_err, cause = nil)
          rolled_back = []
          rollback_failures = []
          @touched.reverse_each { |m| rollback_machine(m, rolled_back, rollback_failures) } if @restore
          err = RolloutPolicy::RolloutAbortedError.new(
            abort_err.message,
            { role: abort_err.role, failed: abort_err.failed, rolledBack: rolled_back,
              rollbackFailures: rollback_failures, outcome: abort_err.outcome }
          )
          cause ? raise(err, cause:) : raise(err)
        end

        def rollback_machine(machine, rolled_back, rollback_failures)
          @log.call("Rolling instance #{machine[:id]} back to the old build.")
          @restore.call(machine)
          rolled_back << machine[:id]
        rescue StandardError => e
          rollback_failures << { instance: machine, step: 'restore', error: e }
          @log.call("Could not roll instance #{machine[:id]} back: #{e.message}")
        end
      end

      # In-place rollout replacing one instance at a time with reverse rollback.
      class InPlaceRollout
        include InPlaceValidation

        def initialize(options)
          @options = options
          @provider = options[:provider]
          @apply = options[:apply] || (@provider && ->(m) { @provider.replace(m) })
          @restore = resolve_restore(options)
          @probe = options[:probeServing]
          @now = options[:now] || RolloutPolicy.default_now
          @sleep = options[:sleep] || RolloutPolicy.default_sleep
          @log = RolloutPolicy.safe_log(options[:log])
          @touched = []
        end

        def run
          @machines = resolve_machines
          @policy = RolloutPolicy.resolve_rollout_policy(
            (@options[:policy] || {}).merge(replicas: @machines.length), @machines.length
          )
          validate_callbacks!
          execute_all
        end

        private

        def resolve_restore(options)
          return nil if options.dig(:policy, :rollback) == 'none'

          options[:rollback] || (@provider && ->(m) { @provider.restore(m) })
        end

        def execute_all
          applied = []
          between_ms = [0, (@options[:betweenMs] || 0).floor].max
          @machines.each_with_index do |machine, index|
            roll_one(machine)
            applied << machine[:id]
            @sleep.call(between_ms) if between_ms.positive? && index < @machines.length - 1
          end
          { applied:, instances: @machines.dup }
        end

        def roll_one(machine)
          check_cancelled!
          check_other_capacity!(machine) if @machines.length > 1
          @touched << machine
          apply_machine!(machine)
          soak_machine!(machine) if @policy[:soakMs].positive?
        end

        def check_cancelled!
          return unless RolloutPolicy.cancelled?(@options[:isCancelled])

          abort_in_place(RolloutPolicy::RolloutAbortedError.new(
                           'The rollout was cancelled before the next instance.', role: 'cancelled'
                         ))
        end

        def check_other_capacity!(machine)
          serving = count_other_serving(machine)
          floor = [@policy[:minHealthy], @machines.length - 1].min
          if serving < floor
            err = capacity_error(machine, serving, floor)
            @touched.any? ? abort_in_place(err) : raise(err)
          end
          verb = serving == 1 ? 'instance is' : 'instances are'
          @log.call("Instance #{machine[:id]}: #{serving} other #{verb} serving.")
        end

        def count_other_serving(machine)
          @machines.count do |other|
            other[:id] != machine[:id] && probe_serving_safe?(other[:id])
          end
        end

        def apply_machine!(machine)
          @apply.call(machine)
        rescue StandardError => e
          err = RolloutPolicy::RolloutAbortedError.new("instance #{machine[:id]} failed: #{e.message}",
                                                       role: 'replace', failed: machine[:id])
          abort_in_place(err, e)
        end

        def soak_machine!(machine)
          ctx = { is_serving: ->(c) { probe_serving(c[:id]) }, policy: @policy,
                  now: @now, sleep: @sleep, log: @log }
          return if RolloutPolicy.soak_serving?(machine, ctx)

          secs = (@policy[:soakMs] / 1000.0).round
          msg = "instance #{machine[:id]} did not stay healthy for #{secs} s after the change — " \
                'refusing to take the next instance out of rotation'
          abort_in_place(RolloutPolicy::RolloutAbortedError.new(msg, role: 'ready', failed: machine[:id]))
        end
      end
    end
  end
end
