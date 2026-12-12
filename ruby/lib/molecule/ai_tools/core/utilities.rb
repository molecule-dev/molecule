# frozen_string_literal: true

require_relative 'utilities_causes'
require_relative 'utilities_commands'
require_relative 'utilities_constants'
require_relative 'utilities_paths'
require_relative 'utilities_redaction'
require_relative 'utilities_running'
require_relative 'utilities_streaming'
require_relative 'utilities_text'

module Molecule
  module Core
    module AiTools
      # Delegated path, glob, text, and parse utilities included by Utilities.
      module UtilitiesCoreDelegates
        def resolve_path(path, root) = UtilitiesPaths.resolve_path(path, root)
        def outside_root?(path, root) = UtilitiesPaths.outside_root?(path, root)
        alias is_outside_root outside_root?
        def command_starts_with_cd_into?(cmd, dir, root) = UtilitiesPaths.command_starts_with_cd_into?(cmd, dir, root)
        alias command_starts_with_cd_into command_starts_with_cd_into?
        def valid_glob?(pattern) = UtilitiesGlobs.valid_glob?(pattern)
        alias is_valid_glob valid_glob?
        def expand_brace_glob(pattern) = UtilitiesGlobs.expand_brace_glob(pattern)
        def find_pattern_args(pattern) = UtilitiesGlobs.find_pattern_args(pattern)
        def find_path_args(pattern) = UtilitiesGlobs.find_path_args(pattern)
        def literal_dir_prefix(pattern, root = nil) = UtilitiesGlobs.literal_dir_prefix(pattern, root)
        def command_timeout?(error) = UtilitiesPaths.command_timeout?(error)
        alias is_command_timeout command_timeout?
        def search_timeout_error(tool, searched, pat, secs, hint)
          UtilitiesPaths.search_timeout_error(tool, searched, pat, secs, hint)
        end

        def path_arg_error(path, tool) = UtilitiesPaths.path_arg_error(path, tool)
        def empty_call_error(input, tool) = UtilitiesPaths.empty_call_error(input, tool)
        def directory_read_hint(msg, path) = UtilitiesPaths.directory_read_hint(msg, path)
        def slice_lines(content, window = nil) = UtilitiesHtmlAndLines.slice_lines(content, window)
        def serialized_chars(text) = UtilitiesHtmlAndLines.serialized_chars(text)
        def lines_within_serialized(content, chars) = UtilitiesHtmlAndLines.lines_within_serialized(content, chars)
        def looks_like_html?(text) = UtilitiesHtmlAndLines.looks_like_html?(text)
        alias looks_like_html looks_like_html?
        def html_outline(text, label = 'document') = UtilitiesHtmlAndLines.html_outline(text, label)
        def truncate(str, max_len) = UtilitiesTruncation.truncate(str, max_len)
        def truncate_middle(str, max_len) = UtilitiesTruncation.truncate_middle(str, max_len)
        def failure_blocks(str) = UtilitiesTruncation.failure_blocks(str)

        def whitespace_tolerant_replace(content, old_s, new_s)
          UtilitiesParseAndEdit.whitespace_tolerant_replace(content, old_s, new_s)
        end

        def same_module_note(path, stdout) = UtilitiesParseAndEdit.same_module_note(path, stdout)
        def parse_check_command(path) = UtilitiesParseAndEdit.parse_check_command(path)
        def parse_check_problem(result) = UtilitiesParseAndEdit.parse_check_problem(result)
        def fused_line(content, new_s) = UtilitiesParseAndEdit.fused_line(content, new_s)
      end

      # Delegated command, streaming, running-log, and cause utilities included by Utilities.
      module UtilitiesSuiteDelegates
        def shell_quote(str) = UtilitiesRedaction.shell_quote(str)
        def strip_control_chars(str) = UtilitiesRedaction.strip_control_chars(str)
        def redact_secrets(str) = UtilitiesRedaction.redact_secrets(str)
        def redact_secrets_in_code(str) = UtilitiesRedaction.redact_secrets_in_code(str)
        def added_redaction_mask(nxt, prev) = UtilitiesRedaction.added_redaction_mask(nxt, prev)
        def prints_only_source?(cmd) = SourcePrintClassifier.prints_only_source?(cmd)
        alias prints_only_source prints_only_source?
        def read_only_inspection?(cmd) = SourcePrintClassifier.read_only_inspection?(cmd)
        alias is_read_only_inspection read_only_inspection?
        def env_file_path?(path) = UtilitiesRedaction.env_file_path?(path)
        alias is_env_file_path env_file_path?
        def declared_budget_seconds(cmd, timeout) = UtilitiesCommands.declared_budget_seconds(cmd, timeout)
        def output_withheld_until_exit?(cmd) = UtilitiesCommands.output_withheld_until_exit?(cmd)
        alias output_is_withheld_until_exit output_withheld_until_exit?
        def output_redirect_target(cmd) = UtilitiesCommands.output_redirect_target(cmd)

        def streaming_background_command(cmd, ctx = nil, rep = nil)
          UtilitiesStreaming.streaming_background_command(cmd, ctx, rep)
        end

        def with_playwright_run_report(cmd, rep) = UtilitiesStreaming.with_playwright_run_report(cmd, rep)
        def suite_run_statements(cmd) = SuiteCommandAnalysis.suite_run_statements(cmd)
        def suite_run_command?(cmd) = SuiteCommandAnalysis.suite_run_command?(cmd)
        alias is_suite_run_command suite_run_command?
        def repeated_suite_run_error(cmd) = UtilitiesCommands.repeated_suite_run_error(cmd)
        def suite_run_budget_command(cmd, flags) = UtilitiesCommands.suite_run_budget_command(cmd, flags)
        def suite_run_config_command(cmd, config) = UtilitiesCommands.suite_run_config_command(cmd, config)
        def without_suite_timeout(cmd) = UtilitiesCommands.without_suite_timeout(cmd)
        def playwright_run_command?(cmd) = SuiteCommandAnalysis.playwright_run_command?(cmd)
        alias is_playwright_run_command playwright_run_command?
        def strip_trailing_suite_filters(cmd) = SuitePipelineTools.strip_trailing_suite_filters(cmd)
        def suite_run_pipeline_placement(cmd) = SuitePipelineTools.suite_run_pipeline_placement(cmd)
        def suite_run_piped_after_runner?(cmd) = SuitePipelineTools.suite_run_piped_after_runner?(cmd)
        alias suite_run_piped_after_runner suite_run_piped_after_runner?
        def suite_run_priority_launch(cmd, launch) = SuitePipelineTools.suite_run_priority_launch(cmd, launch)
        def check_blocked_command(cmd) = CommandBlocking.check_blocked_command(cmd)
      end

      # Delegated running-log and failure-cause analysis utilities included by Utilities.
      module UtilitiesFailureDelegates
        def running_output_slice_command(log, own = nil) = UtilitiesRunning.running_output_slice_command(log, own)
        def running_cause_command(log, own = nil, cmd = nil) = UtilitiesRunning.running_cause_command(log, own, cmd)
        def running_log_read_command(log, own = nil) = UtilitiesRunning.running_log_read_command(log, own)
        def parse_running_log_read(stdout) = UtilitiesRunning.parse_running_log_read(stdout)
        def repeating_failure(log) = UtilitiesRunning.repeating_failure(log)

        def log_shows_inline_failure_bodies?(log, exc = [], opts = {})
          UtilitiesRunning.log_shows_inline_failure_bodies?(log, exc, opts)
        end
        alias log_shows_inline_failure_bodies log_shows_inline_failure_bodies?
        def spec_files_selected(cmd) = UniversalCauseAnalyzer.spec_files_selected(cmd)
        def universal_cause(log, found, cmd = nil) = UniversalCauseAnalyzer.universal_cause(log, found, cmd)
        def early_return_cause(found, univ) = UniversalCauseAnalyzer.early_return_cause(found, univ)
        def matching_excluded_titles(heading, exc) = FailureLogParser.matching_excluded_titles(heading, exc)
        def failures_by_cause(log, exc = []) = UtilitiesCauses.failures_by_cause(log, exc)
        def required_landmark(sel) = UtilitiesCauses.required_landmark(sel)
        def missing_header_note(log, errs = []) = UtilitiesCauses.missing_header_note(log, errs)

        def failure_causes_note(log, exc = [], run = nil, errs = [], *)
          UtilitiesCauses.failure_causes_note(log, exc, run, errs, *)
        end

        def rerun_of_running_suite(run, locs, exc = []) = UtilitiesCauses.rerun_of_running_suite(run, locs, exc)
        def repeating_failure_note(found, opts) = UtilitiesCauses.repeating_failure_note(found, opts)
      end

      # Unified facade exposing every exported constant and helper from `utilities.ts`.
      module Utilities
        include UtilitiesConstants
        extend UtilitiesCoreDelegates
        extend UtilitiesSuiteDelegates
        extend UtilitiesFailureDelegates
      end
    end
  end
end
