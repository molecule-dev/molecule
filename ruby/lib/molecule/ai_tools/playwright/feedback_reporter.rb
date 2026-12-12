# frozen_string_literal: true

require 'json'
require_relative '../analysis/support'
require_relative 'feedback_reporter/failure_parser'

module Molecule
  module Core
    module AiTools
      module Playwright
        # Incremental Playwright feedback reporter generator and JSONL event parser.
        module FeedbackReporter
          MAX_EVENT_TEXT = 1_000_000

          module_function

          def feedback_reporter_source
            REPORTER_JS.chomp
          end

          def valid_test_id?(value)
            value.is_a?(String) && !value.empty? && value.length <= 200
          end

          def native_test_outcomes(text)
            state = { failed: [], passed: [], skipped: [], selected: nil, serial: [], tests: [] }
            return finalize_outcomes(state) if text.to_s.length > MAX_EVENT_TEXT

            completed_lines(text).each { |line| parse_outcome_line(line, state) }
            finalize_outcomes(state)
          end

          def native_feedback_failures(text, source_files)
            return [] if text.to_s.length > MAX_EVENT_TEXT

            completed_lines(text).filter_map { |line| FailureParser.parse_failure_line(line, source_files) }
          end

          def completed_lines(text)
            parts = text.to_s.split("\n", -1)
            parts.length > 1 ? parts[0...-1] : []
          end

          def parse_outcome_line(line, state)
            event = JSON.parse(line)
            return unless event.is_a?(Hash)
            return record_selection_event(event, state) if event['selected'].is_a?(Array)

            record_test_event(event, state) if valid_test_id?(event['id'])
          rescue JSON::ParserError
            nil
          end

          def record_selection_event(event, state)
            state[:selected] = filter_test_ids(event['selected'])
            state[:serial] = normalize_serial_groups(event['serial'])
          end

          def normalize_serial_groups(raw)
            return [] unless raw.is_a?(Array)

            raw.grep(Array).map { |grp| filter_test_ids(grp) }.select { |grp| grp.length > 1 }
          end

          def filter_test_ids(list)
            list.select { |id| valid_test_id?(id) }.first(1000)
          end

          def record_test_event(event, state)
            status = event_status(event)
            return unless status

            add_unique_outcome(state, status, event['id'])
            started = event['startedAfterMs']
            return unless started.is_a?(Numeric) && started.finite? && started >= 0

            state[:tests] << { id: event['id'], status: status, startedAfterMs: started }
          end

          def event_status(event)
            return 'passed' if event['passed'] == true
            return 'skipped' if event['skipped'] == true
            return 'failed' if event['error'].is_a?(String)

            nil
          end

          def add_unique_outcome(state, status, test_id)
            bucket = state[status.to_sym]
            bucket << test_id unless bucket.include?(test_id)
          end

          def finalize_outcomes(state)
            result = {
              failed: state[:failed], passed: state[:passed], skipped: state[:skipped],
              serial: state[:serial], tests: state[:tests]
            }
            result[:selected] = state[:selected] unless state[:selected].nil?
            result
          end
        end
      end
    end
  end
end

require_relative 'feedback_reporter/reporter_body'
