# frozen_string_literal: true

require 'json'
require_relative '../analysis/suite_overlap/posix_path'
require_relative '../analysis/support'
require_relative 'feedback_records'

module Molecule
  module Core
    module AiTools
      module Playwright
        module Feedback
          # State and record-tracking helpers included into Feedback::Controller.
          module ControllerState
            private

            def reset_state
              init_control_flags
              init_tracking_maps
            end

            def init_control_flags
              @revision = 0
              @stopped = false
              @checking = false
              @checking_result = nil
              @cancellation = nil
              @root = nil
              @test_roots = nil
            end

            def init_tracking_maps
              @commands = {}
              @failing = Set.new
              @outcomes = {}
              @failed_records = {}
              @serial_groups = {}
              @revision_sources = Set.new
            end

            def invalidate_records
              @failed_records.clear
              @serial_groups.clear
            end

            def touches_test_definition?(paths)
              paths.any? do |path|
                abs = @root ? Analysis::SuiteOverlap::PosixPath.resolve(@root, path) : path
                @commands.key?(abs) || in_test_roots?(abs)
              end
            end

            def in_test_roots?(abs)
              Array(@test_roots).any? { |root| root == '/' || abs == root || abs.start_with?("#{root}/") }
            end

            def learn_groups(path, result)
              groups = Analysis::Support.fetch_key(result, :serialGroups)
              return unless groups.is_a?(Array) && !groups.empty?

              @serial_groups[path] = FeedbackRecords.join_serial_groups(@serial_groups.fetch(path, []), groups)
            end

            def grouped_record(path, ids)
              RecordCodec.failed_tests_record(FeedbackRecords.with_serial_groups(ids, @serial_groups.fetch(path, [])))
            end

            def remember_failure(path, result)
              last_run = Analysis::Support.fetch_key(result, :lastRun)
              rec = last_run ? grouped_record(path, RecordCodec.recorded_test_ids(last_run)) : nil
              rec ? @failed_records[path] = rec : @failed_records.delete(path)
            end

            def remember_selection(path, result)
              last_run = Analysis::Support.fetch_key(result, :lastRun)
              failed_now = last_run ? RecordCodec.recorded_test_ids(last_run) : []
              passed_now = Set.new(Array(Analysis::Support.fetch_key(result, :passedTests)))
              return if failed_now.empty? && passed_now.empty?

              apply_selection_delta(path, failed_now, passed_now)
            end

            def apply_selection_delta(path, failed_now, passed_now)
              known = @failed_records[path]
              kept = known ? RecordCodec.recorded_test_ids(known).reject { |id| passed_now.include?(id) } : []
              merged = grouped_record(path, kept + failed_now)
              if merged
                mark_failing_record(path, merged)
              elsif known
                clear_failing_record(path)
              end
            end

            def mark_failing_record(path, record)
              @failing << path
              @failed_records[path] = record
            end

            def clear_failing_record(path)
              @failing.delete(path)
              @failed_records.delete(path)
            end
          end

          # Outcome recording and project registration helpers included into Feedback::Controller.
          module ControllerRecorder
            private

            def record_single_outcome(result)
              status = Analysis::Support.fetch_key(result, :status)
              return unless status == 'failed' || RecordCodec.settled_clean?(result)

              spec = Analysis::Support.fetch_key(result, :spec)
              learn_groups(spec, result)
              selection = Analysis::Support.fetch_key(result, :selection)
              selection ? @outcomes.delete(spec) : @outcomes[spec] = result.merge(revision: @revision)
              update_failing_state(spec, result, status, selection)
            end

            def update_failing_state(spec, result, status, selection)
              if selection
                remember_selection(spec, result)
                clear_record_if_unrecorded_failure(spec, result, status)
              elsif status == 'failed'
                @failing << spec
                remember_failure(spec, result)
              else
                clear_failing_record(spec)
              end
            end

            def clear_record_if_unrecorded_failure(spec, result, status)
              return unless status == 'failed' && Analysis::Support.fetch_key(result, :lastRun).nil?

              @failing << spec
              @failed_records.delete(spec)
            end

            def learn_project(project)
              @root = Analysis::Support.fetch_key(project, :root)
              raw_roots = Analysis::Support.fetch_key(project, :testRoots)
              @test_roots = raw_roots&.map { |dir| Analysis::SuiteOverlap::PosixPath.resolve(dir) }
              Array(Analysis::Support.fetch_key(project, :specs)).each { |spec| register_spec_command(spec) }
            end

            def register_spec_command(spec)
              path = Analysis::Support.fetch_key(spec, :path)
              cmd = [Analysis::Support.fetch_key(spec, :cwd), Analysis::Support.fetch_key(spec, :command)]
              identity = JSON.generate(cmd)
              previous = @commands[path]
              @commands[path] = identity
              return if previous.nil? || previous == identity

              @failed_records.delete(path)
              @serial_groups.delete(path)
              @outcomes.delete(path)
            end
          end
        end
      end
    end
  end
end
