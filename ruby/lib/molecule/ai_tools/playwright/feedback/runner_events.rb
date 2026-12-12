# frozen_string_literal: true

require 'json'
require_relative '../analysis/suite_overlap/posix_path'
require_relative '../analysis/support'
require_relative 'feedback_records'
require_relative 'feedback_reporter'

module Molecule
  module Core
    module AiTools
      module Playwright
        module Feedback
          # Incremental JSONL event polling, failure emission, and preemption detection for SpecRunner.
          module RunnerEvents
            private

            def start_event_poller
              interval = (Analysis::Support.fetch_key(@options, :pollMs) || 1000) / 1000.0
              @poll_thread = Thread.new do
                until @done
                  read_events
                  sleep(interval) unless @done
                end
              end
            end

            def stop_poller
              @done = true
              @poll_thread&.join(2)
              @poll_thread = nil
            end

            def read_events
              text = backend_read(@events_path)
              ended = FeedbackReporter.native_test_outcomes(text)
              fresh = ingest_outcomes(ended)
              emit_new_failures(text, fresh)
            rescue StandardError
              nil
            end

            def ingest_outcomes(ended)
              fresh = ended[:tests].filter_map { |test| record_test_outcome(test) }
              ended[:failed].each { |id| @failed_ids << id }
              ended[:passed].each { |id| @passed_ids << id }
              update_selection_meta(ended)
              fresh
            end

            def record_test_outcome(test)
              outcome = { id: test[:id], status: test[:status], startedAfter: @dispatched_at + test[:startedAfterMs] }
              is_new = !@test_results.key?(test[:id])
              @test_results[test[:id]] = outcome
              is_new ? outcome : nil
            end

            def update_selection_meta(ended)
              return unless ended[:selected]

              @selected_ids = ended[:selected]
              @serial = ended[:serial]
            end

            def emit_new_failures(text, fresh)
              emit_cb = Analysis::Support.fetch_key(@options, :emit)
              FeedbackReporter.native_feedback_failures(text, @source_files).each do |failure|
                identity = JSON.generate(failure)
                @native_failures[identity] = failure
                next unless @emitted.add?(identity)
                next if aborted? || emit_cb.nil?

                emit_cb.call(build_emit_payload(failure, fresh))
              end
            end

            def build_emit_payload(failure, fresh)
              payload = base_result.merge(
                failures: [failure], tests: fresh, status: 'failed', durationMs: now_ms - @started
              )
              payload[:selectedTests] = @selected_ids if @selected_ids
              payload
            end

            def preempted?
              yield_file = Analysis::SuiteOverlap::PosixPath.join(@dir, 'yielded')
              return false unless read_optional_file(yield_file) == 'foreground'

              parse_yield_reason
              true
            end

            def parse_yield_reason
              raw = read_optional_file(Analysis::SuiteOverlap::PosixPath.join(@dir, 'yield-reason.json'))
              return unless raw

              parsed = JSON.parse(raw)
              return unless parsed['pid'].is_a?(Numeric) && parsed['kind'].is_a?(String)

              @yield_reason = "yielded to #{parsed['kind']} (pid #{parsed['pid']})"
            rescue JSON::ParserError
              nil
            end

            def stopped_early
              stop_poller
              read_events
              res = cancelled_result.merge(group_fields)
              rec = grouped_ids(@failed_ids.to_a)
              res[:lastRun] = rec if rec
              res[:passedTests] = @passed_ids.to_a unless @passed_ids.empty?
              res
            end

            def group_fields
              fields = { tests: @test_results.values }
              fields[:serialGroups] = @serial.map(&:dup) unless @serial.empty?
              fields[:selectedTests] = @selected_ids if @selected_ids
              fields
            end

            def grouped_ids(ids)
              RecordCodec.failed_tests_record(FeedbackRecords.with_serial_groups(ids, @serial))
            end
          end
        end
      end
    end
  end
end
