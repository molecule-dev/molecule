# frozen_string_literal: true

require 'json'
require_relative '../analysis/support'
require_relative 'report'

module Molecule
  module Core
    module AiTools
      module Playwright
        module Feedback
          # Report summarization and outcome classification for SpecRunner.
          module RunnerReporting
            private

            def build_completed_result(run_result)
              record = completed_record_fields
              report_text = read_optional_file(@report_path)
              return handle_missing_report(run_result, record) if report_text.nil?

              opts = { path: @report_path, sanitize: ->(str) { Analysis::Support.redact_secrets(str) } }
              report = Report.summarize_playwright_report(report_text, opts)
              evaluate_report(run_result, report_text, report, record)
            end

            def completed_record_fields
              last_run_raw = read_optional_file(@last_run_path)
              last_run = last_run_raw ? grouped_ids(RecordCodec.recorded_test_ids(last_run_raw)) : nil
              fields = group_fields
              fields[:lastRun] = last_run if last_run
              fields[:passedTests] = @passed_ids.to_a if @known && !@passed_ids.empty?
              fields
            end

            def handle_missing_report(run_result, record)
              unless @native_failures.empty?
                return base_result.merge(record).merge(
                  failures: @native_failures.values, status: 'failed', durationMs: now_ms - @started
                )
              end

              unavailable_result("the native runner produced no JSON report: #{missing_report_snippet(run_result)}")
            end

            def missing_report_snippet(run_result)
              raw_err = Analysis::Support.fetch_key(run_result, :stderr).to_s
              raw_out = Analysis::Support.fetch_key(run_result, :stdout).to_s
              Analysis::Support.redact_secrets((raw_err.empty? ? raw_out : raw_err).strip[0, 2000].to_s)
            end

            def evaluate_report(run_result, report_text, report, record)
              failures = @native_failures.values
              return build_failed_report(failures, report, record) unless failures.empty?

              classify_clean_report(run_result, report_text, report, record)
            end

            def classify_clean_report(run_result, report_text, report, record)
              stats = report[:stats]
              exit_code = Analysis::Support.fetch_key(run_result, :exitCode)
              return build_skipped_report(stats, record) if all_self_skipped?(report, stats, exit_code)
              if incomplete_report?(report, stats)
                return build_incomplete_report(run_result, report_text, report, stats, exit_code)
              end
              if unexpected_exit?(exit_code, stats)
                return unavailable_result('the native run failed outside a locator assertion')
              end

              base_result.merge(record).merge(nativeStats: stats, status: 'passed', durationMs: now_ms - @started)
            end

            def build_failed_report(failures, report, record)
              res = base_result.merge(record).merge(
                failures: failures, status: 'failed', durationMs: now_ms - @started
              )
              res[:nativeStats] = report[:stats] if report[:stats]
              res
            end

            def all_self_skipped?(report, stats, exit_code)
              report[:status] == 'complete' && stats && exit_code.zero? &&
                (stats[:expected] + stats[:unexpected] + stats[:flaky]).zero? && stats[:skipped].positive?
            end

            def build_skipped_report(stats, record)
              base_result.merge(record).merge(
                nativeStats: stats, status: 'skipped', durationMs: now_ms - @started,
                reason: "every selected test skipped itself (#{stats[:skipped]} skipped)"
              )
            end

            def incomplete_report?(report, stats)
              report[:status] != 'complete' || stats.nil? ||
                (stats[:expected] + stats[:unexpected] + stats[:flaky]).zero?
            end

            def build_incomplete_report(run_result, report_text, report, stats, exit_code)
              detail = incomplete_detail(run_result, report_text, report, stats, exit_code)
              redacted = Analysis::Support.redact_secrets(detail[0, 2000].to_s)
              res = unavailable_result("the native runner did not complete every selected test: #{redacted}")
              res[:nativeStats] = stats if stats
              res
            end

            def incomplete_detail(run_result, report_text, report, stats, exit_code)
              err_msg = report_error_messages(report_text)
              return err_msg unless err_msg.empty?
              return report[:reason] if report[:reason] && !report[:reason].empty?

              stderr_out = RecordCodec.runner_output(Analysis::Support.fetch_key(run_result, :stderr).to_s)
              return stderr_out unless stderr_out.empty?

              return 'zero executed tests' unless stats

              "the runner executed no test (#{stats[:skipped]} skipped, exit code #{exit_code})"
            end

            def report_error_messages(report_text)
              parsed = JSON.parse(report_text)
              Array(parsed['errors']).map { |err| err.is_a?(Hash) ? err['message'].to_s : '' }.join("\n")
            rescue JSON::ParserError
              ''
            end

            def unexpected_exit?(exit_code, stats)
              !exit_code.zero? || stats[:unexpected].positive? || stats[:flaky].positive?
            end
          end
        end
      end
    end
  end
end
