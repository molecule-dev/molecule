# frozen_string_literal: true

require 'base64'
require 'json'
require_relative 'support'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Retains bounded native Playwright attachments in per-call scratch directories independent of cleanup.
        module ReportAttachmentRetention
          MAX_RETAINED_ATTACHMENT_BYTES = 32 * 1024 * 1024
          MAX_RETAINED_RUN_BYTES = 128 * 1024 * 1024
          SUFFIX_RE = /\A[A-Za-z0-9]{6}\z/

          module_function

          def retain_playwright_artifacts(backend, report)
            failures = Array(Support.fetch_key(report, :failures))
            return report unless failures.any? { |test| !Array(Support.fetch_key(test, :attachments)).empty? }

            execute_retention(backend, report, failures)
          rescue StandardError
            unavailable_report(report, failures)
          end

          def execute_retention(backend, report, failures)
            input = { report: report, single: MAX_RETAINED_ATTACHMENT_BYTES, total: MAX_RETAINED_RUN_BYTES }
            payload = Base64.strict_encode64(JSON.generate(input))
            cmd = "node -e #{Support.shell_quote(COPY_SCRIPT)} #{Support.shell_quote(payload)}"
            result = invoke_backend_run(backend, cmd)
            return unavailable_report(report, failures) unless Support.fetch_key(result, :exitCode).zero?

            retained = JSON.parse(Support.fetch_key(result, :stdout).to_s, symbolize_names: true)
            valid = valid_retained_report?(retained, Support.fetch_key(report, :path))
            valid ? retained : unavailable_report(report, failures)
          end

          def invoke_backend_run(backend, cmd)
            opts = { timeout: 10_000, budgetMs: 10_000 }
            return backend.run(cmd, opts) if backend.respond_to?(:run)

            Support.fetch_key(backend, :run).call(cmd, opts)
          end

          def unavailable_report(report, failures)
            omitted = failures.sum { |test| Array(Support.fetch_key(test, :attachments)).length }
            report.merge(
              failures: failures.map { |test| test.merge(attachments: []) },
              artifactRetention: { status: 'unavailable', omittedAttachments: omitted, bytes: 0 }
            )
          end

          def valid_retained_report?(retained, report_path)
            directory = retained.dig(:artifactRetention, :directory)
            prefix = "#{report_path}.attachments-"
            return false unless valid_retention_header?(retained, report_path, directory, prefix)

            retained[:failures].all? { |test| valid_retained_attachments?(test, directory) }
          end

          def valid_retention_header?(retained, report_path, directory, prefix)
            retained[:path] == report_path &&
              retained[:failures].is_a?(Array) &&
              directory.is_a?(String) &&
              directory.start_with?(prefix) &&
              SUFFIX_RE.match?(directory.delete_prefix(prefix))
          end

          def valid_retained_attachments?(test, directory)
            attachments = test[:attachments]
            return false unless attachments.is_a?(Array)

            attachments.all? do |item|
              path = item[:path].to_s
              path.start_with?("#{directory}/") && !path.split('/').include?('..')
            end
          end
        end
      end
    end
  end
end

require_relative 'report_attachment_retention/copy_script'
