# frozen_string_literal: true

require 'json'
require_relative '../../analysis/support'

module Molecule
  module Core
    module AiTools
      module Playwright
        module FeedbackReporter
          # Parses failing test lines from the incremental JSONL feedback stream.
          module FailureParser
            VT_CONTROL_RE = %r{\e(?:\[[0-?]*[ -/]*[@-~]|\][^\a\e]*(?:\a|\e\\)|[@-Z\\-_])}
            LOCATOR_RE = /(?:Locator:\s*|waiting for )(locator\([^\n]+|getBy[^\n]+)/
            STRICT_RE = /strict mode violation: ([^\n]+)/
            ASSERTION_RE = /(?:\A|\n)((?:Error: )?expect\([^\n]+|AssertionError:[^\n]+)/
            TIMEOUT_OP_RE = /(?:\A|\n)TimeoutError: ((?:page|locator)\.[\w.]+): Timeout \d+ms exceeded\./
            TEST_TIMEOUT_RE = /Test timeout of \d+ms exceeded\./
            TIMEOUT_ACTION_RE = /(?:\A|\n)Error: ((?:page|locator)\.[\w.]+):/

            module_function

            def parse_failure_line(line, source_files)
              event = JSON.parse(line)
              return nil unless valid_failure_event?(event)

              error = Analysis::Support.redact_secrets(event['error'].gsub(VT_CONTROL_RE, '')[0, 6_000].to_s)
              operation = extract_operation(error)
              return nil unless operation

              build_failure_record(event, error, operation, source_files)
            rescue JSON::ParserError
              nil
            end

            def valid_failure_event?(event)
              event.is_a?(Hash) && event['spec'].is_a?(String) &&
                event['line'].is_a?(Numeric) && event['error'].is_a?(String)
            end

            def extract_operation(error)
              match = LOCATOR_RE.match(error) || STRICT_RE.match(error) || ASSERTION_RE.match(error) ||
                      TIMEOUT_OP_RE.match(error) || timeout_action_match(error)
              return match[1] if match

              error.split("\n", -1).find { |line| !line.strip.empty? }
            end

            def timeout_action_match(error)
              TEST_TIMEOUT_RE.match?(error) ? TIMEOUT_ACTION_RE.match(error) : nil
            end

            def build_failure_record(event, error, operation, source_files)
              rec = {
                spec: event['spec'], line: event['line'], error: error,
                locator: operation, sourceFiles: source_files
              }
              rec[:testId] = event['id'] if FeedbackReporter.valid_test_id?(event['id'])
              rendered = event['rendered']
              if rendered.is_a?(String) && !rendered.empty?
                rec[:rendered] = Analysis::Support.redact_secrets(rendered[0, 2000])
              end
              rec
            end
          end
        end
      end
    end
  end
end
