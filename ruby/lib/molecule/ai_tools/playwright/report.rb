# frozen_string_literal: true

require_relative '../analysis/support'
require_relative 'report/summarizer'

module Molecule
  module Core
    module AiTools
      module Playwright
        # Summarizes Playwright JSON reports into bounded records with preserved test identities.
        module Report
          PLAYWRIGHT_REPORT_ENV = 'PLAYWRIGHT_JSON_OUTPUT_FILE'
          PLAYWRIGHT_REPORT_SUFFIX = '.playwright.json'
          MAX_REPORT_PARSE_CHARS = Summarizer::MAX_REPORT_PARSE_CHARS
          MAX_REPORTED_FAILURES = Summarizer::MAX_REPORTED_FAILURES
          MAX_REPORTED_ATTACHMENTS = Summarizer::MAX_REPORTED_ATTACHMENTS
          MAX_REPORTED_ERROR_CHARS = Summarizer::MAX_REPORTED_ERROR_CHARS

          module_function

          def report_carries_identities?(status)
            %w[complete partial].include?(status)
          end

          singleton_class.alias_method(:report_carries_identities, :report_carries_identities?)

          def stored_attachments(test)
            raw = Analysis::Support.fetch_key(test, :attachments)
            return [] unless raw.is_a?(Array)

            raw.filter_map { |entry| normalize_stored_attachment(entry) }
          end

          def normalize_stored_attachment(entry)
            return nil unless entry.is_a?(Hash)

            path = nonempty_string(Analysis::Support.fetch_key(entry, :path))
            return nil if path.nil?

            {
              name: nonempty_string(Analysis::Support.fetch_key(entry, :name)) || '',
              contentType: nonempty_string(Analysis::Support.fetch_key(entry, :contentType)),
              path: path
            }
          end

          def nonempty_string(value)
            value.is_a?(String) && !value.empty? ? value : nil
          end

          def report_test_attachment_paths(test)
            stored_attachments(test).map { |attachment| attachment[:path] }
          end

          def report_test_artifact_dir(test)
            attachment = stored_attachments(test).find { |item| !item[:path].empty? }
            attachment ? File.dirname(attachment[:path]) : nil
          end

          def summarize_playwright_report(text, options)
            path = Analysis::Support.fetch_key(options, :path).to_s
            sanitize = Analysis::Support.fetch_key(options, :sanitize) || ->(value) { value }
            res = Summarizer.summarize(text, path, sanitize)
            res[:_unusable] ? res[:_unusable].merge(path: path) : res
          end

          def command_writes_report_to?(command, expected_path)
            escaped = Analysis::Support.escape_js_regexp(expected_path)
            /(?:\A|[\s;])#{PLAYWRIGHT_REPORT_ENV}=(['"]?)#{escaped}\1(?:[\s;]|\z)/.match?(command.to_s)
          end

          singleton_class.alias_method(:command_writes_report_to, :command_writes_report_to?)

          def playwright_report_path_for(task_id)
            "/tmp/#{task_id}#{PLAYWRIGHT_REPORT_SUFFIX}"
          end
        end
      end
    end
  end
end
