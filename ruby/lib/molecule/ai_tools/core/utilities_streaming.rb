# frozen_string_literal: true

require_relative 'command_plan'
require_relative 'part2_bridge'
require_relative 'utilities_commands'
require_relative 'utilities_constants'
require_relative 'utilities_redaction'

module Molecule
  module Core
    module AiTools
      # Reporter-flag parsing and collapse helpers for Playwright commands.
      module ReporterFlags
        REPORTER_FLAG = /--reporter(=|\s+)(?:"([^"]*)"|'([^']*)'|(\S+))/
        PRINTING_REPORTERS = Set.new(%w[list line dot basic spec]).freeze
        STATUS_CAPTURE_STEP = /\A[A-Za-z_][A-Za-z0-9_]*=(?:\$\?|"\$\?"|\$\{\?\})\z/
        STATUS_EXIT_ARITHMETIC = %r{\A[A-Za-z0-9_|&+\-*/%^<>=!~() \t]*\z}

        module_function

        def last_reporter_flag(step)
          last = scan_last_flag(step)
          return nil unless last

          raw = last.captures[1..3].compact.first.to_s
          { start: last.begin(0), end: last.end(0), separator: last[1] || '=',
            values: raw.split(',').map(&:strip).reject(&:empty?) }
        end

        def scan_last_flag(step)
          last = nil
          pos = 0
          while (match = REPORTER_FLAG.match(step, pos))
            last = match
            pos = match.end(0)
          end
          last
        end

        def status_only_step?(step)
          text = step.strip
          bare = text.sub(/[\s)}]+\z/, '')
          return true if /\A(?:echo|printf)\b/.match?(bare) || bare == 'true'
          return true if /\Aexit(?:\s+\S+)?\z/.match?(bare) || STATUS_CAPTURE_STEP.match?(bare)

          arith = /\Aexit\s+\$\(\((.*)\)\)\z/.match(text)
          !arith.nil? && STATUS_EXIT_ARITHMETIC.match?(arith[1].to_s)
        end

        def collapse_printers(values)
          placed = false
          values.filter_map do |val|
            next val unless PRINTING_REPORTERS.include?(val)
            next nil if placed

            placed = true
            'list'
          end
        end
      end

      # Rewrites earlier Playwright invocations in a compound command onto `--reporter=list`.
      module EarlierReporterRewriter
        class << self
          def rewrite(command)
            located = SuiteCommandAnalysis.located_segments(command)
            runs = earlier_suite_run_indexes(located)
            rewrites = []
            out = runs.reverse_each.reduce(command) { |acc, at| rewrite_one(acc, located[at], rewrites) }
            { command: out, changes: summarize(rewrites) }
          end

          private

          def earlier_suite_run_indexes(located)
            indexes = located.each_with_index.filter_map do |loc, idx|
              idx if SuiteCommandAnalysis.matches_suite_command?(Support.lookup(loc[:segment], :text).to_s)
            end
            indexes[0...-1] || []
          end

          def rewrite_one(out, site, rewrites)
            return out if site.nil? || site[:start].nil? || site[:end].nil?

            raw = out[site[:start]...site[:end]]
            return out unless SuiteCommandAnalysis.playwright_run_command?(raw)

            reporters = ReporterFlags.last_reporter_flag(raw)
            reporters.nil? ? insert_list(out, site, rewrites) : replace_printers(out, site, reporters, rewrites)
          end

          def insert_list(out, site, rewrites)
            insert_at = Part2Bridge.call_part2(:Analysis, :CommandPosition, :statement_argument_end,
                                               out, site[:start], site[:end]) { nil }
            return out unless insert_at

            rewrites << { kind: :added, from: '' }
            "#{out[0...insert_at]} --reporter=list#{out[insert_at..]}"
          end

          def replace_printers(out, site, reporters, rewrites)
            printing = reporters[:values].select { |val| ReporterFlags::PRINTING_REPORTERS.include?(val) }
            return out if printing.empty? || (printing.length == 1 && printing[0] == 'list')

            rewrites << { kind: printing.include?('list') ? :dropped : :switched, from: reporters[:values].join(',') }
            splice_flag(out, site[:start], reporters, ReporterFlags.collapse_printers(reporters[:values]).join(','))
          end

          def splice_flag(out, offset, reporters, joined)
            from = offset + reporters[:start]
            to = offset + reporters[:end]
            "#{out[0...from]}--reporter#{reporters[:separator]}#{joined}#{out[to..]}"
          end

          def summarize(rewrites)
            changes = []
            added = rewrites.count { |rw| rw[:kind] == :added }
            changes << added_note(added) if added.positive?
            append_switched_and_dropped(changes, rewrites)
            changes
          end

          def added_note(count)
            noun = count == 1 ? 'the earlier test run' : 'each earlier test run'
            "Added `--reporter=list` to #{noun} so each test result is written to the log as it finishes " \
              '(a config reporter may print nothing until the end).'
          end

          def append_switched_and_dropped(changes, rewrites)
            switched = rewrites.count { |rw| rw[:kind] == :switched }
            changes << switched_note(switched) if switched.positive?
            dropped = rewrites.select { |rw| rw[:kind] == :dropped }
            changes << dropped_note(dropped.length, dropped.first[:from]) unless dropped.empty?
          end

          def switched_note(count)
            noun = count == 1 ? 'the earlier test run’s' : 'each earlier test run’s'
            "Switched #{noun} reporters to `--reporter=list`: `list` writes each test result as it finishes " \
              'and is the shape the platform reads back, and it is the only printing reporter — two of them ' \
              'write every result into the log twice (X1 flash-m83).'
          end

          def dropped_note(count, from)
            noun = count == 1 ? 'the earlier test run’s' : 'each earlier test run’s'
            "Dropped a second printing reporter from #{noun} `--reporter=#{from}`: two reporters that both " \
              'print each failure write every test result into the log twice, so this run keeps `list` alone.'
          end
        end
      end

      # Step/pipe stripping helpers for StreamingCommandRewriter.
      module StreamingPipeStripping
        TRAILING_TAIL = /\s*\|\s*tail(?:\s+-n)?\s+[-+]?\d+\s*\z/
        TRAILING_HEAD = /\s*\|\s*head(?:\s+-n)?\s+-?\d+\s*\z/

        module_function

        def resolve_selection_paths(command, changes)
          resolved = Part2Bridge.call_part2(:Analysis, :SuiteOverlap, :resolve_playwright_selection_paths,
                                            command) { command }
          return command if resolved == command

          changes << 'Resolved dot-relative Playwright file selections to absolute paths against the runner’s ' \
                     'working directory: Playwright matches positional selections against absolute test-file paths.'
          resolved
        end

        def strip_pipes(command, changes)
          out = apply_dropped_filters(command, changes)
          out = strip_trailing_tail(out, changes)
          strip_trailing_head(out, changes)
        end

        def apply_dropped_filters(command, changes)
          filtered = SuitePipelineTools.suite_filter_drops(command)
          return command if filtered[:drops].empty?

          filtered[:drops].each { |dropped| changes << dropped_filter_sentence(dropped) }
          filtered[:command]
        end

        def dropped_filter_sentence(dropped)
          tail_only = TRAILING_TAIL.match(dropped)
          if tail_only && tail_only[0].strip == dropped
            return "Dropped the trailing `#{dropped}`: it holds all output back until the command ends, " \
                   'and wait_for_task returns the end of the log anyway.'
          end
          "Dropped `#{dropped}` from after the test runner: a filtered log cannot be diagnosed — the failing " \
            'test’s own error is not in it — and wait_for_task returns the end of the full log anyway.'
        end

        def strip_trailing_tail(command, changes)
          tail = TRAILING_TAIL.match(command)
          return command unless tail

          changes << "Dropped the trailing `#{tail[0].strip}`: it holds all output back until the command ends, " \
                     'and wait_for_task returns the end of the log anyway.'
          command[0...tail.begin(0)]
        end

        def strip_trailing_head(command, changes)
          head = TRAILING_HEAD.match(command)
          return command unless head && SuiteCommandAnalysis.playwright_run_command?(command)

          changes << "Dropped the trailing `#{head[0].strip}`: Playwright prints its pass/fail count last, " \
                     'and it would be cut.'
          command[0...head.begin(0)]
        end

        def locate_last_step(command)
          parts = command.split(/&&|\|\||;/, -1)
          idx = last_non_status_index(parts)
          raw = parts[idx].to_s
          { raw:, clean: raw.sub(/[\s)}]+\z/, ''),
            start: raw.empty? ? command.length : [0, command.rindex(raw).to_i].max }
        end

        def last_non_status_index(parts)
          idx = parts.length - 1
          idx -= 1 while idx.positive? && ignorable_tail_step?(parts[idx].to_s)
          idx
        end

        def ignorable_tail_step?(part)
          /\A[\s)}]*\z/.match?(part) || ReporterFlags.status_only_step?(part)
        end

        def reporter_change_note(printing, reporters, printers)
          if printing.include?('list')
            dropped = printing.reject { |val| val == 'list' }.join(',')
            return "Dropped `#{dropped}` from your `--reporter=#{reporters[:values].join(',')}`: " \
                   'two reporters that both print each failure write every test result into the log ' \
                   'twice — the whole log doubled for nothing (X1 flash-m83) — so this run keeps `list` alone.'
          end
          "Switched the test reporters to `--reporter#{reporters[:separator]}#{printers}`: `list` writes " \
            'each test result as it finishes and is the shape the platform reads back from a background run, ' \
            'and it is the only printing reporter — two of them write every result into the log twice (X1 flash-m83).'
        end
      end

      # Stateful builder for `streaming_background_command`.
      class StreamingCommandRewriter
        def initialize(command, context, report_path)
          @out = command
          @context = context
          @report_path = report_path
          @changes = []
          @report = nil
        end

        def rewrite
          @out = StreamingPipeStripping.resolve_selection_paths(@out, @changes)
          @out = StreamingPipeStripping.strip_pipes(@out, @changes)
          final_pw, reporters = configure_final_reporters
          apply_exports_and_scope(final_pw, reporters)
          apply_earlier_reporters
          result = { command: @out, changes: @changes }
          result[:reportPath] = @report unless @report.nil?
          result
        end

        private

        def configure_final_reporters
          step = StreamingPipeStripping.locate_last_step(@out)
          final_pw = final_playwright_run?(step[:clean])
          reporters = final_pw ? ReporterFlags.last_reporter_flag(step[:clean]) : nil
          apply_final_reporter_change(step, final_pw, reporters, report_wanted?(final_pw, reporters))
          [final_pw, reporters]
        end

        def final_playwright_run?(last_step)
          return false unless SuiteCommandAnalysis.playwright_run_command?(last_step)

          redirect = UtilitiesCommands.output_redirect_target(last_step)
          return !last_step.gsub(/\d?>&\d/, '').include?('>') if redirect.nil?

          redirect == UtilitiesCommands.output_redirect_target(@out)
        end

        def report_wanted?(final_pw, reporters)
          !@report_path.nil? && final_pw &&
            !/(?:^|[\s;])PLAYWRIGHT_JSON_OUTPUT_FILE=/.match?(@out) &&
            !(reporters && reporters[:values].include?('json'))
        end

        def apply_final_reporter_change(step, final_pw, reporters, wanted)
          return rewrite_existing_reporters(step, reporters, wanted) if reporters
          return unless final_pw && add_flag_to_run?(wanted ? '--reporter=list,json' : '--reporter=list')

          @report = @report_path if wanted
          @changes << 'Added `--reporter=list` so each test result is written to the log as it finishes ' \
                      '(the config reporter may print nothing until the end).'
        end

        def add_flag_to_run?(flag)
          run = SuiteCommandAnalysis.suite_runner_arguments(@out)
          return false unless run

          @out = "#{@out[0...run[:at]]} #{flag}#{@out[run[:at]..]}"
          true
        end

        def rewrite_existing_reporters(step, reporters, wanted)
          printing = reporters[:values].select { |val| ReporterFlags::PRINTING_REPORTERS.include?(val) }
          rewrite = !printing.empty? && !(printing.length == 1 && printing[0] == 'list')
          add_report = wanted && !reporters[:values].include?('json')
          return unless rewrite || add_report

          splice_reporters(step, reporters, printing, rewrite, add_report)
        end

        def splice_reporters(step, reporters, printing, rewrite, add_report)
          kept = ReporterFlags.collapse_printers(reporters[:values])
          printers = kept.join(',')
          kept << 'json' if add_report
          @out = replace_step_reporter(step, reporters, kept.join(','))
          @changes << StreamingPipeStripping.reporter_change_note(printing, reporters, printers) if rewrite
          @report = @report_path if add_report
        end

        def replace_step_reporter(step, reporters, value)
          clean = step[:clean]
          rebuilt = "#{clean[0...reporters[:start]]}--reporter#{reporters[:separator]}#{value}" \
                    "#{clean[reporters[:end]..]}#{step[:raw][clean.length..]}"
          "#{@out[0...step[:start]]}#{rebuilt}#{@out[(step[:start] + step[:raw].length)..]}"
        end

        def apply_exports_and_scope(final_pw, reporters)
          prepend_env_exports
          append_inline_failure_note if final_pw && ends_on_list?(reporters)
          apply_request_scope if final_pw
        end

        def prepend_env_exports
          @out = UtilitiesStreaming.prepend_report_env(@out, @report)
          @out = "export #{UtilitiesConstants::PLAYWRIGHT_FAILURES_INLINE_ENV}=1; #{@out}"
        end

        def ends_on_list?(reporters)
          reporters.nil? || reporters[:values].any? { |val| ReporterFlags::PRINTING_REPORTERS.include?(val) }
        end

        def append_inline_failure_note
          @changes << 'Each failure’s own error is now written into the log as that test fails, not only in the ' \
                      'summary at the end — so a run that is still walking already says what its failures are, ' \
                      'and you need not wait for it to end to start on them.'
        end

        def apply_request_scope
          exclusions = Array(Support.fetch_opt(@context, :approved_exclusions, :approvedExclusions))
          scoped = UtilitiesStreaming.scope_request_command(@out, exclusions)
          @out = scoped[:command]
          @changes << scoped[:note] if scoped[:note]
        end

        def apply_earlier_reporters
          earlier = EarlierReporterRewriter.rewrite(@out)
          return if earlier[:changes].empty?

          @out = earlier[:command]
          @changes.concat(earlier[:changes])
        end
      end

      # Streaming background command rewriter and foreground Playwright JSON report wiring.
      module UtilitiesStreaming
        class << self
          def prepend_report_env(command, report)
            return command unless report

            env = Part2Bridge.constant_part2(:Playwright, :PlaywrightReport, :PLAYWRIGHT_REPORT_ENV,
                                             Part2Bridge::PLAYWRIGHT_REPORT_ENV)
            "export #{env}=#{UtilitiesRedaction.shell_quote(report)}; #{command}"
          end

          def scope_request_command(command, exclusions)
            Part2Bridge.call_part2(:Playwright, :RequestTestExclusions, :request_scoped_command,
                                   command, exclusions, UtilitiesRedaction.method(:shell_quote)) do
              { command:, note: nil }
            end
          end

          def streaming_background_command(command, context = nil, report_path = nil)
            return { command:, changes: [] } if CommandPlan.command_plan(command)
            return { command:, changes: [] } if SuiteCommandAnalysis.no_test_run?(command)

            StreamingCommandRewriter.new(command, context, report_path).rewrite
          end

          def with_playwright_run_report(command, report_path)
            unchanged = { command:, reportPath: nil }
            return unchanged unless eligible_foreground_report?(command, report_path)

            run = SuiteCommandAnalysis.suite_runner_arguments(command)
            flag = run ? ReporterFlags.last_reporter_flag(command[run[:start]...run[:at]]) : nil
            return unchanged if flag.nil? || flag[:values].include?('json')

            splice_foreground_report(command, run[:start], flag, report_path)
          end

          private

          def eligible_foreground_report?(command, report_path)
            !report_path.to_s.empty? &&
              SuiteCommandAnalysis.playwright_run_command?(command) &&
              !/(?:^|[\s;])PLAYWRIGHT_JSON_OUTPUT_FILE=/.match?(command)
          end

          def splice_foreground_report(command, run_start, flag, report_path)
            start_at = run_start + flag[:start]
            end_at = run_start + flag[:end]
            rewritten = "#{command[0...start_at]}--reporter#{flag[:separator]}#{[*flag[:values], 'json'].join(',')}" \
                        "#{command[end_at..]}"
            env = Part2Bridge.constant_part2(:Playwright, :PlaywrightReport, :PLAYWRIGHT_REPORT_ENV,
                                             Part2Bridge::PLAYWRIGHT_REPORT_ENV)
            { command: "export #{env}=#{UtilitiesRedaction.shell_quote(report_path)}; #{rewritten}",
              reportPath: report_path }
          end
        end
      end
    end
  end
end
