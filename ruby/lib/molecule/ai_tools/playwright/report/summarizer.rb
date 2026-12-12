# frozen_string_literal: true

require 'json'
require_relative '../analysis/failure_text'
require_relative '../analysis/support'

module Molecule
  module Core
    module AiTools
      module Playwright
        module Report
          # Extracts bounded errors, attachments, and primitive coercions for report summaries.
          module EvidenceHelpers
            MAX_REPORTED_ATTACHMENTS = 4
            MAX_REPORTED_ERROR_CHARS = 400
            MAX_REPORTED_PATH_CHARS = 300
            MAX_REPORTED_TITLE_CHARS = 300
            ANSI_SEQUENCE = /\e\[[0-9;?]*[A-Za-z]/
            ELLIPSIS = "\u2026"

            module_function

            def extract_error(result, sanitize)
              errors = result['errors'].is_a?(Array) ? result['errors'] : []
              messages = errors.filter_map { |err| error_text(err) }
              text = messages.empty? ? error_text(result['error']) : messages.join("\n\n")
              return nil if text.nil?

              Analysis::FailureText.bounded_failure_text(
                sanitize.call(text.gsub(ANSI_SEQUENCE, '')), MAX_REPORTED_ERROR_CHARS
              )
            end

            def error_text(err)
              return nil unless err.is_a?(Hash)

              nonempty_str(err['message']) || nonempty_str(err['value']) || nonempty_str(err['stack'])
            end

            def extract_attachments(result)
              raw = result['attachments'].is_a?(Array) ? result['attachments'] : []
              mapped = raw.filter_map { |entry| format_attachment(entry) }
              mapped.each_with_index.sort_by { |att, idx| [att[:name] == 'trace' ? 0 : 1, idx] }
                    .map(&:first).first(MAX_REPORTED_ATTACHMENTS)
            end

            def format_attachment(entry)
              return nil unless entry.is_a?(Hash)

              path = nonempty_str(entry['path'])
              return nil if path.nil?

              { name: nonempty_str(entry['name']) || '', contentType: nonempty_str(entry['contentType']),
                path: clamp_str(path, MAX_REPORTED_PATH_CHARS) }
            end

            def finite_num(val)
              val.is_a?(Numeric) && val.finite? ? val : nil
            end

            def nonempty_str(val)
              val.is_a?(String) && !val.empty? ? val : nil
            end

            def clamp_str(val, max_len)
              val.length > max_len ? "#{val[0, max_len]}#{ELLIPSIS}" : val
            end
          end

          # Extracts bounded failure records from suite trees.
          module FailureExtractor
            MAX_REPORTED_ATTACHMENTS = EvidenceHelpers::MAX_REPORTED_ATTACHMENTS
            MAX_REPORTED_ERROR_CHARS = EvidenceHelpers::MAX_REPORTED_ERROR_CHARS
            MAX_REPORTED_PATH_CHARS = EvidenceHelpers::MAX_REPORTED_PATH_CHARS
            MAX_REPORTED_TITLE_CHARS = EvidenceHelpers::MAX_REPORTED_TITLE_CHARS

            module_function

            def collect_failures(suites, sanitize)
              specs = []
              suites.each { |entry| collect_specs(entry, [], specs, file_suite: true) if entry.is_a?(Hash) }
              failures = []
              specs.each { |item| collect_spec_failures(item[:spec], item[:title_path], sanitize, failures) }
              failures
            end

            def collect_specs(suite, prefix, out, file_suite: false)
              title = file_suite ? nil : EvidenceHelpers.nonempty_str(suite['title'])
              title_path = title.nil? ? prefix.dup : prefix + [title]
              Array(suite['specs']).each { |spec| out << { spec: spec, title_path: title_path } if spec.is_a?(Hash) }
              Array(suite['suites']).each { |child| collect_specs(child, title_path, out) if child.is_a?(Hash) }
            end

            def collect_spec_failures(spec, title_path, sanitize, failures)
              Array(spec['tests']).each do |test|
                next unless test.is_a?(Hash)

                status = EvidenceHelpers.nonempty_str(test['status']) || ''
                results = test['results'].is_a?(Array) ? test['results'] : []
                next unless failing_test?(status, results)

                failures << build_failure_entry(spec, title_path, test, { status: status, results: results }, sanitize)
              end
            end

            def build_failure_entry(spec, title_path, test, run, sanitize)
              evidence = evidence_attempt(run[:results])
              failure_identity_fields(spec, title_path, test).merge(
                status: run[:status], attempts: run[:results].length,
                **evidence_fields(evidence, sanitize)
              )
            end

            def failure_identity_fields(spec, title_path, test)
              spec_title = EvidenceHelpers.nonempty_str(spec['title']) || ''
              titles = (title_path + [spec_title]).reject(&:empty?)
              failure_location_fields(spec).merge(
                id: EvidenceHelpers.nonempty_str(spec['id']),
                project: EvidenceHelpers.nonempty_str(test['projectName']),
                titlePath: titles.map { |part| EvidenceHelpers.clamp_str(part, MAX_REPORTED_TITLE_CHARS) },
                title: EvidenceHelpers.clamp_str(spec_title, MAX_REPORTED_TITLE_CHARS)
              )
            end

            def failure_location_fields(spec)
              {
                file: EvidenceHelpers.clamp_str(EvidenceHelpers.nonempty_str(spec['file']) || '',
                                                MAX_REPORTED_PATH_CHARS),
                line: EvidenceHelpers.finite_num(spec['line']) || 0,
                column: EvidenceHelpers.finite_num(spec['column']) || 0
              }
            end

            def evidence_fields(evidence, sanitize)
              return { retry: 0, durationMs: 0, error: nil, attachments: [] } if evidence.nil?

              res = evidence[:result]
              {
                retry: EvidenceHelpers.finite_num(res['retry']) || evidence[:index],
                durationMs: EvidenceHelpers.finite_num(res['duration']) || 0,
                error: EvidenceHelpers.extract_error(res, sanitize),
                attachments: EvidenceHelpers.extract_attachments(res)
              }
            end

            def failing_test?(status, results)
              return true if %w[unexpected flaky].include?(status)

              results.any? { |entry| entry.is_a?(Hash) && %w[failed timedOut interrupted].include?(entry['status']) }
            end

            def evidence_attempt(results)
              chosen = nil
              results.each_with_index do |entry, idx|
                next unless entry.is_a?(Hash) && EvidenceHelpers.nonempty_str(entry['status'])

                chosen = { result: entry, index: idx } unless %w[passed skipped].include?(entry['status'])
              end
              return chosen if chosen

              last = results.last
              last.is_a?(Hash) ? { result: last, index: results.length - 1 } : nil
            end
          end

          # Parses Playwright JSON report payloads into bounded failure/attachment summaries.
          module Summarizer
            MAX_REPORT_PARSE_CHARS = 8_000_000
            MAX_REPORTED_FAILURES = 12
            MAX_REPORTED_ATTACHMENTS = FailureExtractor::MAX_REPORTED_ATTACHMENTS
            MAX_REPORTED_ERROR_CHARS = FailureExtractor::MAX_REPORTED_ERROR_CHARS
            CHEVRON = "\u203A"
            RIGHT_QUOTE = "\u2019"

            module_function

            def summarize(text, path, sanitize)
              return unusable('malformed', path, 'the report file is empty') if text.to_s.strip.empty?
              return oversized_report(path) if text.length > MAX_REPORT_PARSE_CHARS

              root = parse_json_object(text)
              return root if root[:_unusable]

              summarize_object(root, path, sanitize)
            end

            def oversized_report(path)
              msg = "the report is larger than #{MAX_REPORT_PARSE_CHARS} characters and was not summarized"
              unusable('partial', path, msg)
            end

            def parse_json_object(text)
              parsed = JSON.parse(text)
              return parsed if parsed.is_a?(Hash)

              { _unusable: unusable('malformed', '', 'the report is not a JSON object') }
            rescue JSON::ParserError
              { _unusable: unusable('malformed', '', 'the report file is not valid JSON (it may be truncated)') }
            end

            def summarize_object(report, path, sanitize)
              stats = extract_stats(report['stats'])
              suites = report['suites']
              unless suites.is_a?(Array)
                return unusable('partial', path, 'the report carries no suite tree (the run was cut short)')
              end

              errors = report['errors'].is_a?(Array) ? report['errors'].length : 0
              failures = FailureExtractor.collect_failures(suites, sanitize)
              build_summary_result(path, stats, errors, failures)
            end

            def extract_stats(raw)
              return nil unless raw.is_a?(Hash)

              vals = %w[expected skipped unexpected flaky duration].map { |key| EvidenceHelpers.finite_num(raw[key]) }
              return nil if vals.any?(&:nil?)

              { expected: vals[0], skipped: vals[1], unexpected: vals[2], flaky: vals[3], durationMs: vals[4] }
            end

            def build_summary_result(path, stats, errors, failures)
              omitted = [0, failures.length - MAX_REPORTED_FAILURES].max
              status, reason = summary_status_and_reason(stats, errors, failures.length)
              result = { status: status, path: path, stats: stats,
                         failures: failures.first(MAX_REPORTED_FAILURES), omittedFailures: omitted }
              attach_summary_extras(result, reason, failures, omitted)
            end

            def attach_summary_extras(result, reason, failures, omitted)
              result[:reason] = reason if reason
              if omitted.positive?
                result[:omittedFailureNames] = format_omitted_names(failures[MAX_REPORTED_FAILURES..])
              end
              result
            end

            def summary_status_and_reason(stats, errors, count)
              return ['partial', 'the report carries no run stats'] if stats.nil?
              return ['partial', "the run reported #{errors} error(s) of its own"] if errors.positive?

              named = stats[:unexpected] + stats[:flaky]
              if count < named
                return ['partial',
                        "the run#{RIGHT_QUOTE}s stats name #{named} failing test(s) but its tree lists #{count}"]
              end

              ['complete', nil]
            end

            def format_omitted_names(extra)
              extra.map do |test|
                proj = test[:project] ? "[#{test[:project]}] #{CHEVRON} " : ''
                loc = "#{test[:file]}:#{test[:line]}:#{test[:column]}"
                "#{proj}#{loc} #{CHEVRON} #{test[:titlePath].join(" #{CHEVRON} ")}"
              end
            end

            def unusable(status, path, reason)
              { status: status, path: path, reason: reason, stats: nil, failures: [], omittedFailures: 0 }
            end
          end
        end
      end
    end
  end
end
