# frozen_string_literal: true

require_relative 'trace_artifacts/auth_analysis'
require_relative 'trace_artifacts/config_rewrite'
require_relative 'trace_artifacts/constants'
require_relative 'trace_artifacts/diagnostics'
require_relative 'trace_artifacts/note_builder'
require_relative 'trace_artifacts/parser'
require_relative 'trace_artifacts/requests'
require_relative 'trace_artifacts/script'
require_relative 'trace_artifacts/zip_reader'

module Molecule
  module Core
    module AiTools
      module Playwright
        # Playwright trace.zip extraction, artifact parsing, failure trace notes, and trace config rewrites.
        module TraceArtifacts
          MAX_TRACE_ARTIFACTS = Constants::MAX_TRACE_ARTIFACTS
          MAX_TRACED_REQUESTS = Constants::MAX_TRACED_REQUESTS
          MAX_TRACED_CONSOLE = Constants::MAX_TRACED_CONSOLE
          MAX_TRACED_ACTIONS = Constants::MAX_TRACED_ACTIONS
          MAX_TRACED_BODY_CHARS = Constants::MAX_TRACED_BODY_CHARS
          MAX_TRACE_NOTE_TESTS = Constants::MAX_TRACE_NOTE_TESTS
          MAX_TRACE_NOTE_REQUESTS = Constants::MAX_TRACE_NOTE_REQUESTS
          TRACE_NOTE_LOOP_REPEATS = Constants::TRACE_NOTE_LOOP_REPEATS
          TRACE_NOTE_URL_CHARS = Constants::TRACE_NOTE_URL_CHARS
          TRACE_NOTE_SENT_CHARS = Constants::TRACE_NOTE_SENT_CHARS
          TRACE_NOTE_GOT_CHARS = Constants::TRACE_NOTE_GOT_CHARS
          TRACE_NOTE_LEAD_GOT_CHARS = Constants::TRACE_NOTE_LEAD_GOT_CHARS
          DIAGNOSIS_TRACE_FLAG = Constants::DIAGNOSIS_TRACE_FLAG

          module_function

          def trace_artifacts_script
            Script.trace_artifacts_script
          end

          def parse_trace_artifacts(stdout)
            Parser.parse_trace_artifacts(stdout)
          end

          def static_asset_request?(request)
            Requests.static_asset_request?(request)
          end

          def failed_request?(request)
            Requests.failed_request?(request)
          end

          def unanswered_request?(request)
            Requests.unanswered_request?(request)
          end

          def stalled_document_subresource?(request)
            Requests.stalled_document_subresource?(request)
          end

          def credential_exchange_path?(path, auth_endpoints = [])
            AuthAnalysis.credential_exchange_path?(path, auth_endpoints)
          end

          def hidden_box_note(items)
            Diagnostics.hidden_box_note(items)
          end

          def count_mismatch_sentence(mismatch)
            Diagnostics.count_mismatch_sentence(mismatch)
          end

          def count_mismatch_note(items)
            Diagnostics.count_mismatch_note(items)
          end

          def failure_trace_note(items, target, earlier_failures = [], api_prefixes = [], report = {})
            NoteBuilder.failure_trace_note(items, target, earlier_failures, api_prefixes, report)
          end

          def suite_records_traces?(config_text)
            ConfigRewrite.suite_records_traces?(config_text)
          end

          def names_no_retries?(command)
            ConfigRewrite.names_no_retries?(command)
          end

          def diagnosis_trace_command(args)
            ConfigRewrite.diagnosis_trace_command(args)
          end

          def zip_entries(bytes)
            ZipReader.zip_entries(bytes)
          end

          def zip_data(bytes, entry)
            ZipReader.zip_data(bytes, entry)
          end

          singleton_class.alias_method(:is_static_asset_request, :static_asset_request?)
          singleton_class.alias_method(:failed_request, :failed_request?)
          singleton_class.alias_method(:unanswered_request, :unanswered_request?)
          singleton_class.alias_method(:stalled_document_subresource, :stalled_document_subresource?)
          singleton_class.alias_method(:is_credential_exchange_path, :credential_exchange_path?)
          singleton_class.alias_method(:suite_records_traces, :suite_records_traces?)
          singleton_class.alias_method(:names_no_retries, :names_no_retries?)
        end
      end
    end
  end
end
