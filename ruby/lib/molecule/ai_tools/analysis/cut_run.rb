# frozen_string_literal: true

require_relative 'command_position'
require_relative 'cut_run/summary_parser'
require_relative 'support'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Detects and describes commands stopped by a tool budget, command timeout, or external process stop.
        module CutRun
          CUT_AT_BUDGET = 'cut_at_budget'
          FAILED_TALLY = /\b[1-9]\d*\s+failed\b/
          WITHHELD_PIPE = /\|\s*(?:tail|head|grep|egrep|fgrep|sort|uniq|wc|jq)\b/

          # Internal cut-reason evaluation and fact normalization for CutRun.
          module Detector
            module_function

            def detect(command, result, elapsed_ms, budget_seconds, raw_output)
              ctx = build_context(command, result, elapsed_ms, budget_seconds, raw_output)
              return nil if ctx[:summary]&.dig(:finished)

              check_timeout_exit(ctx) || check_own_timeout(ctx) ||
                check_masked_budget(ctx) || check_partial_summary(ctx)
            end

            def build_context(command, result, elapsed_ms, budget_seconds, raw_output)
              text = "#{Support.fetch_key(result, :stdout)}\n#{Support.fetch_key(result, :stderr)}"
              detected = raw_output.is_a?(String) ? raw_output : text
              summary = SummaryParser.suite_summary(detected)
              suite = Support.suite_run_command?(command)
              declared = CommandPosition.command_timeout_seconds(command)
              context_flags(command, budget_seconds, declared).merge(
                exit_code: numeric_or_nil(Support.fetch_key(result, :exitCode)), elapsed_ms: elapsed_ms,
                suite: suite, summary: summary, base: build_base_fields(command, text, detected, suite, summary)
              )
            end

            def context_flags(command, budget_seconds, declared)
              {
                budget: budget_seconds, declared: declared, background: budget_seconds.zero?,
                own_stops: budget_seconds.zero? || (!declared.nil? && declared < budget_seconds),
                withheld: WITHHELD_PIPE.match?(command)
              }
            end

            def build_base_fields(command, text, detected, suite, summary)
              SummaryParser.run_progress(detected, suite, summary).merge(
                doing: SummaryParser.last_printed(text),
                inlineScript: Support.inline_local_script_command(command)
              )
            end

            def check_timeout_exit(ctx)
              return nil unless ctx[:budget].positive? && ctx[:exit_code] == 124

              own_fired = own_timeout_fired?(ctx)
              return nil unless own_fired || ctx[:elapsed_ms] >= ctx[:budget] * 1000

              secs = own_fired ? ctx[:declared] : ctx[:budget]
              assemble_cut(ctx, secs, own_fired ? 'command-timeout' : 'tool-budget', ctx[:exit_code])
            end

            def own_timeout_fired?(ctx)
              !ctx[:declared].nil? && ctx[:own_stops] &&
                ctx[:elapsed_ms] >= ctx[:declared] * 1000 && ctx[:elapsed_ms] < ctx[:budget] * 1000
            end

            def check_own_timeout(ctx)
              return nil unless !ctx[:declared].nil? && ctx[:own_stops] && ctx[:elapsed_ms] >= ctx[:declared] * 1000

              assemble_cut(ctx, ctx[:declared], 'command-timeout', masked_code(ctx))
            end

            def check_masked_budget(ctx)
              return nil unless ctx[:budget].positive? && ctx[:withheld] && ctx[:elapsed_ms] >= ctx[:budget] * 1000

              assemble_cut(ctx, ctx[:budget], 'tool-budget', ctx[:exit_code]&.zero? ? nil : ctx[:exit_code])
            end

            def check_partial_summary(ctx)
              return nil unless ctx[:suite] && ctx[:summary]&.dig(:announced)

              used_budget = ctx[:budget].positive? && ctx[:elapsed_ms] >= ctx[:budget] * 1000
              secs = used_budget ? ctx[:budget] : [1, (ctx[:elapsed_ms] / 1000.0).round].max
              assemble_cut(ctx, secs, used_budget ? 'tool-budget' : 'process-stop', masked_code(ctx))
            end

            def masked_code(ctx)
              ctx[:withheld] || ctx[:exit_code]&.zero? ? nil : ctx[:exit_code]
            end

            def assemble_cut(ctx, seconds, stopped_by, exit_code)
              { seconds: seconds, stoppedBy: stopped_by, background: ctx[:background],
                exitCode: exit_code, **ctx[:base] }
            end

            def normalize_facts(cut)
              seconds = Support.fetch_key(cut, :seconds)
              stopped_by = Support.fetch_key(cut, :stoppedBy)
              return nil unless seconds.is_a?(Numeric) && stopped_by.is_a?(String)

              build_normalized_facts(cut, seconds, stopped_by)
            end

            def build_normalized_facts(cut, seconds, stopped_by)
              {
                seconds: seconds, stoppedBy: stopped_by, background: Support.fetch_key(cut, :background) == true,
                exitCode: numeric_or_nil(Support.fetch_key(cut, :exitCode)),
                ran: numeric_or_nil(Support.fetch_key(cut, :ran)),
                total: numeric_or_nil(Support.fetch_key(cut, :total)),
                noun: Support.fetch_key(cut, :noun) == 'tests' ? 'tests' : 'files',
                **normalized_fact_strings(cut)
              }
            end

            def normalized_fact_strings(cut)
              {
                doing: nonempty_string(Support.fetch_key(cut, :doing)),
                inlineScript: nonempty_string(Support.fetch_key(cut, :inlineScript)),
                browserProbe: nonempty_string(Support.fetch_key(cut, :browserProbe))
              }
            end

            def numeric_or_nil(val)
              val.is_a?(Numeric) ? val : nil
            end

            def nonempty_string(val)
              val.is_a?(String) && !val.empty? ? val : nil
            end
          end

          module_function

          def command_run_state(result)
            return 'ran' unless result.is_a?(Hash)

            Support.fetch_key(result, :status) == CUT_AT_BUDGET ? CUT_AT_BUDGET : 'ran'
          end

          def suite_summary(text)
            SummaryParser.suite_summary(text)
          end

          def suite_tally?(text)
            !suite_summary(text).nil?
          end

          singleton_class.alias_method(:suite_tally, :suite_tally?)

          def suite_run_exit_code(exit_code, output, piped)
            return nil if piped
            return nil if exit_code&.zero? && FAILED_TALLY.match?(output.to_s)

            exit_code
          end

          def command_cut_run(command, result, elapsed_ms, budget_seconds = 0, raw_output = nil)
            return nil unless valid_cut_inputs?(command, result, elapsed_ms)

            Detector.detect(command, result, elapsed_ms, budget_seconds, raw_output)
          end

          def cut_run_facts(result)
            return nil unless result.is_a?(Hash) && command_run_state(result) == CUT_AT_BUDGET

            cut = Support.fetch_key(result, :cutRun)
            cut.is_a?(Hash) ? Detector.normalize_facts(cut) : nil
          end

          def cut_run_sentence(run)
            SentenceFormatter.cut_run_sentence(run)
          end

          def valid_cut_inputs?(command, result, elapsed_ms)
            command.is_a?(String) && !command.strip.empty? && result.is_a?(Hash) &&
              elapsed_ms.is_a?(Numeric) && elapsed_ms.finite?
          end
        end
      end
    end
  end
end
