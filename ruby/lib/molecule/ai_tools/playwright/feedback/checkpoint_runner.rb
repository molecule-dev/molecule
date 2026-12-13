# frozen_string_literal: true

require_relative '../analysis/suite_overlap/posix_path'
require_relative '../analysis/support'
require_relative 'feedback_selection'
require_relative 'feedback_types'

module Molecule
  module Core
    module AiTools
      module Playwright
        module Feedback
          # Checkpoint execution and last-failed orchestration included into Feedback::Controller.
          module CheckpointRunner
            private

            def run_checkpoint(check_options)
              @checking = true
              abort_ctrl = FeedbackTypes::AbortController.new
              @cancellation = abort_ctrl
              ctx = { options: check_options, version: @revision, abort_ctrl: abort_ctrl, results: [] }
              @checking_result = execute_checkpoint(ctx)
            ensure
              @cancellation = nil if @cancellation == abort_ctrl
              @checking = false
            end

            def execute_checkpoint(ctx)
              project = @load.call
              return [] if invalidated?(ctx)

              learn_project(project)
              walk_specs(prioritize_specs(project, ctx[:options]), ctx)
            end

            def prioritize_specs(project, check_options)
              list = FeedbackSelection.select_feedback_specs(project, resolved_revision_sources(project))
              list = list.select { |item| failing_spec_item?(item) } if failed_only?(check_options)
              list.each_with_index.sort_by { |item, idx| [failing_spec_item?(item) ? 0 : 1, idx] }.map(&:first)
            end

            def resolved_revision_sources(project)
              proj_root = Analysis::Support.fetch_key(project, :root)
              @revision_sources.map do |path|
                proj_root ? Analysis::SuiteOverlap::PosixPath.resolve(proj_root, path) : path
              end
            end

            def failing_spec_item?(item)
              @failing.include?(Analysis::Support.fetch_key(item[:spec], :path))
            end

            def failed_only?(check_options)
              Analysis::Support.fetch_key(check_options, :failedOnly)
            end

            def walk_specs(selected, ctx)
              selected.each do |entry|
                break if invalidated?(ctx)
                break if evaluate_spec(entry, ctx) == :stop
              end
              invalidated?(ctx) ? [] : ctx[:results]
            end

            def evaluate_spec(entry, ctx)
              path = Analysis::Support.fetch_key(entry[:spec], :path)
              answered, result = try_last_failed(entry, path, @outcomes[path], ctx)
              return :continue if answered == :handled
              return :stop if answered == :aborted

              finalize_whole_spec(entry, path, result, answered, ctx)
            end

            def try_last_failed(entry, path, result, ctx)
              record = lookup_last_failed(path, result, ctx[:options])
              return [false, result] unless record

              known = invoke_run(entry[:spec], entry[:sourceFiles], ctx, record)
              learn_groups(path, known)
              return [:aborted, nil] if invalidated?(ctx)

              @on_result&.call(known)
              handle_last_failed_result(path, known, ctx[:results])
            end

            def lookup_last_failed(path, result, check_options)
              return nil if result && RecordCodec.settled_clean?(result)
              return nil unless failed_only?(check_options)

              stored = @failed_records[path]
              stored && grouped_record(path, RecordCodec.recorded_test_ids(stored))
            end

            def handle_last_failed_result(path, known, results)
              if Analysis::Support.fetch_key(known, :selection) == 'last-failed'
                return classify_selective_result(path, known, results)
              end

              @outcomes[path] = known
              [true, known]
            end

            def classify_selective_result(path, known, results)
              return record_selective_failure(path, known, results) if status_of(known) == 'failed'
              return record_selective_clean(path, known, results) if RecordCodec.settled_clean?(known)

              @failed_records.delete(path)
              [false, nil]
            end

            def record_selective_failure(path, known, results)
              results << known
              @failing << path
              remember_failure(path, known)
              [:handled, nil]
            end

            def record_selective_clean(path, known, results)
              results << known
              clear_failing_record(path)
              [:handled, nil]
            end
          end

          # Whole-spec execution and invalidation helpers included into Feedback::Controller.
          module WholeSpecRunner
            private

            def finalize_whole_spec(entry, path, result, answered, ctx)
              if result.nil? || (!answered && !RecordCodec.settled_clean?(result))
                result = run_whole_spec(entry, path, ctx)
                return :stop if result == :aborted
              end
              record_checkpoint_result(path, result, ctx)
            end

            def run_whole_spec(entry, path, ctx)
              result = invoke_run(entry[:spec], entry[:sourceFiles], ctx)
              learn_groups(path, result)
              return :aborted if invalidated?(ctx)

              @on_result&.call(result)
              @outcomes[path] = result
            end

            def record_checkpoint_result(path, result, ctx)
              ctx[:results] << result
              if status_of(result) == 'failed'
                @failing << path
                remember_failure(path, result)
                return :continue if failed_only?(ctx[:options])
              end
              return :stop unless RecordCodec.settled_clean?(result)

              clear_failing_record(path)
              :continue
            end

            def invoke_run(spec, source_files, ctx, record = nil)
              noop = ->(_res) {}
              args = [spec, source_files, ctx[:version], noop, ctx[:abort_ctrl].signal]
              args << record unless record.nil?
              @run.call(*args)
            end

            def invalidated?(ctx)
              @stopped || ctx[:abort_ctrl].signal.aborted? || ctx[:version] != @revision
            end

            def status_of(result)
              Analysis::Support.fetch_key(result, :status)
            end
          end
        end
      end
    end
  end
end
