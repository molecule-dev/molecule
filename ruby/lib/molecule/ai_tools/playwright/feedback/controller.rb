# frozen_string_literal: true

require 'json'
require_relative '../analysis/support'
require_relative 'checkpoint_runner'
require_relative 'controller_state'

module Molecule
  module Core
    module AiTools
      module Playwright
        module Feedback
          # Helpers for last-run JSON records and settlement predicates.
          module RecordCodec
            MAX_RECORD_CHARS = 200_000
            MAX_ID_CHARS = 200

            module_function

            def settled_clean?(result)
              %w[passed skipped].include?(Analysis::Support.fetch_key(result, :status))
            end

            def recorded_test_ids(text)
              list = parse_failed_list(text)
              list.select { |id| id.is_a?(String) && id.length <= MAX_ID_CHARS }
            end

            def parse_failed_list(text)
              return [] unless text.is_a?(String) && text.length <= MAX_RECORD_CHARS

              parsed = JSON.parse(text)
              parsed.is_a?(Hash) && parsed['failedTests'].is_a?(Array) ? parsed['failedTests'] : []
            rescue JSON::ParserError
              []
            end

            def failed_tests_record(ids)
              distinct = Array(ids).uniq
              distinct.empty? ? nil : JSON.generate({ status: 'failed', failedTests: distinct })
            end

            def last_run_record(text)
              failed_tests_record(recorded_test_ids(text))
            end

            def runner_output(text)
              text.to_s.split("\n", -1).reject do |line|
                trimmed = line.strip
                trimmed.empty? || /\Anpm (?:warn|notice)\b/i.match?(trimmed)
              end.join("\n").strip
            end
          end

          # Tracks source revisions, known failures, serial groups, and explicit checkpoints.
          class Controller
            include ControllerState
            include ControllerRecorder
            include CheckpointRunner
            include WholeSpecRunner

            attr_reader :revision

            def initialize(options)
              @load = Analysis::Support.fetch_key(options, :load)
              @run = Analysis::Support.fetch_key(options, :run)
              @on_result = Analysis::Support.fetch_key(options, :onResult)
              reset_state
            end

            def changed(paths)
              list = Array(paths)
              return if @stopped || list.empty?

              @revision += 1
              invalidate_records if touches_test_definition?(list)
              list.each { |path| @revision_sources << path }
              @outcomes.clear
              @cancellation&.abort if @checking
            end

            def check(check_options = {})
              return @checking_result if @checking
              return [] if @stopped
              return [] if failed_only?(check_options) && @failing.empty?

              run_checkpoint(check_options)
            end

            def failing_specs
              @failing.to_a
            end

            def record(results, at_revision)
              return if @stopped || at_revision != @revision

              Array(results).each { |result| record_single_outcome(result) }
            end

            def close
              @stopped = true
              @cancellation&.abort
              nil
            end
          end
        end
      end
    end
  end
end
