# frozen_string_literal: true

require_relative '../analysis/support'
require_relative 'controller'
require_relative 'runner_events'
require_relative 'runner_reporting'
require_relative 'runner_setup'

module Molecule
  module Core
    module AiTools
      module Playwright
        module Feedback
          # Executes one native Playwright spec with incremental event reading and yield handling.
          class SpecRunner
            include RunnerSetup
            include RunnerBackend
            include RunnerEvents
            include RunnerReporting

            def initialize(backend, spec, source_files, revision, options)
              @backend = backend
              @spec = spec
              @source_files = source_files
              @revision = revision
              @options = options
              init_paths_and_state
            end

            def execute
              return cancelled_result if aborted?

              prepare_scratch_files
              return cancelled_result if @cancelling

              run_and_collect
            ensure
              cleanup
            end

            private

            def base_result
              res = { spec: Analysis::Support.fetch_key(@spec, :path), revision: @revision, failures: [] }
              res[:selection] = 'last-failed' if @known
              res
            end

            def unavailable_result(reason)
              base_result.merge(status: 'unavailable', durationMs: now_ms - @started, reason: reason)
            end

            def cancelled_result
              res = base_result.merge(status: 'cancelled', durationMs: now_ms - @started)
              res[:reason] = aborted? ? 'cancelled by host' : @yield_reason if aborted? || @yield_reason
              res
            end

            def run_and_collect
              start_event_poller if Analysis::Support.fetch_key(@options, :emit)
              @dispatched_at = Process.clock_gettime(Process::CLOCK_MONOTONIC, :float_millisecond)
              result = backend_run(supervisor_command, run_opts)
              return stopped_early if aborted? || preempted?

              stop_poller
              read_events
              build_completed_result(result)
            end
          end
        end
      end
    end
  end
end
