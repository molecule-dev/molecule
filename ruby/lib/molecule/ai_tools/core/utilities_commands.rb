# frozen_string_literal: true

require_relative 'command_plan'
require_relative 'part2_bridge'
require_relative 'utilities_constants'
require_relative 'utilities_redaction'

module Molecule
  module Core
    module AiTools
      # Security command blocking for env dumps, /proc/*/environ, and /etc/mol.
      module CommandBlocking
        PROC_ENVIRON = %r{\A/proc/(?:\d+|self)/environ(?:/|\z)}
        PROC_PATH = %r{\A/proc(?:/|\z)}
        MOL_SECRETS = %r{\A/etc/mol(?:/|\z)}
        INTERPRETER_PROGRAMS = Set.new(%w[node perl python python2 python3 ruby]).freeze
        INTERPRETER_ENV_DUMP = /(?:^|\s)(?:-e|-c)\s[^\n]*(?:os\.environ|process\.env|ENV\[|%ENV|ENVIRON)/i
        BLOCKED_PROC_REDIRECT = %r{<\s*/proc/(?:\d+|self)/environ}i
        BLOCKED_MOL_REDIRECT = %r{<\s*/etc/mol}i
        HEAD_LIKE_PROGS = Set.new(%w[base64 head less od strings tail xxd]).freeze
        SED_LIKE_PROGS = Set.new(%w[sed awk cp]).freeze

        ENV_DUMP_STEER =
          ' Nothing in this command ran — none of its other parts either, so run those again ' \
          'without the dump. You do NOT need to dump it: the managed service values (DATABASE_URL, etc.) ' \
          'are already in the process environment — read them IN CODE via process.env / your config loader, ' \
          "or check the project's provisioned env file to see WHICH services exist. Printing them only " \
          'leaks secrets into the transcript. To check whether ONE variable is set without printing ' \
          'it: `test -n "$NAME" && echo set || echo missing`.'

        class << self
          def check_blocked_command(command)
            statements = Part2Bridge.call_part2(:Analysis, :CommandPosition, :executed_commands, command) { [] }
            block_reason(command, statements)
          end

          private

          def block_reason(command, statements)
            return env_block('dumping environment variables') if statements.any? { |stmt| blocked_env_or_secret?(stmt) }
            return env_block('/proc/environ access') if BLOCKED_PROC_REDIRECT.match?(command)
            return env_block('/etc/mol (platform secrets) access') if BLOCKED_MOL_REDIRECT.match?(command)
            return nil unless statements.any? { |stmt| interpreter_env_dump?(stmt) }

            env_block('dumping the environment from an interpreter')
          end

          def env_block(what) = "Command blocked: #{what} is not allowed.#{ENV_DUMP_STEER}"

          def shell_word(word) = word.to_s.sub(/\A(['"])(.*)\1\z/, '\2')

          def blocked_env_or_secret?(stmt)
            prog = Support.lookup(stmt, :program).to_s
            args = Array(Support.lookup(stmt, :args))
            dumps_environment?(prog, args) || reads_secret_file?(prog, args)
          end

          def reads_secret_file?(program, args)
            words = args.map { |word| shell_word(word) }
            case program
            when 'cat' then cat_secret?(words)
            when 'xargs' then words.any? { |w| PROC_ENVIRON.match?(w) }
            when 'dd' then dd_secret?(words)
            else other_secret_prog?(program, words)
            end
          end

          def other_secret_prog?(program, words)
            return sed_secret?(words) if SED_LIKE_PROGS.include?(program)

            HEAD_LIKE_PROGS.include?(program) && head_secret?(words)
          end

          def cat_secret?(words)
            words.any? do |w|
              %r{\A/etc/environment(?:/|\.|\z)}.match?(w) || w.start_with?('/root/.bashrc') ||
                PROC_ENVIRON.match?(w) || MOL_SECRETS.match?(w)
            end
          end

          def sed_secret?(words) = words.any? { |w| PROC_ENVIRON.match?(w) || MOL_SECRETS.match?(w) }
          def dd_secret?(words) = words.any? { |w| %r{/proc(?:/|\z)}.match?(w) || MOL_SECRETS.match?(w) }
          def head_secret?(words) = PROC_PATH.match?(words[0].to_s) || words.any? { |w| MOL_SECRETS.match?(w) }

          def dumps_environment?(program, args)
            words = args.map { |word| shell_word(word) }
            return true if %w[env printenv].include?(program)
            return words.all? { |w| %w[-p --print].include?(w) } if program == 'export'
            return words.empty? if program == 'set'

            program == 'declare' && declare_dumps?(words)
          end

          def declare_dumps?(words)
            words.empty? || (words.all? { |w| w.start_with?('-') } && words.any? { |w| /\A-[A-Za-z]*[px]/.match?(w) })
          end

          def interpreter_env_dump?(stmt)
            INTERPRETER_PROGRAMS.include?(Support.lookup(stmt, :program).to_s) &&
              INTERPRETER_ENV_DUMP.match?(Support.lookup(stmt, :text).to_s)
          end
        end
      end

      # Suite-run classification and runner-argument location helpers.
      module SuiteCommandAnalysis
        SUITE_RUN_COMMANDS = [
          /\Aplaywright\s+test\b/,
          /\Avitest\b/,
          /\Ahurl\s+[^|\n]*(?:--test|\.hurl)/,
          /\Arun-(?:api-)?(?:hurl-)?tests?[\w-]*\.sh\b/
        ].freeze
        BUDGET_FLAG = /\A(--[A-Za-z][\w-]*)=(\S+)\z/
        CONFIG_ARGUMENT = /(?:^|[\s;&|(])(?:--config|-c)(?:=|\s+)/

        class << self
          def no_test_run?(command)
            Part2Bridge.call_part2(:Analysis, :NoTestRun, :command_runs_no_tests, command) { false }
          end

          def suite_run_statements(command)
            logical = CommandPlan.logical_command_text(command)
            return [] if no_test_run?(logical)

            segments = Part2Bridge.call_part2(:Analysis, :CommandPosition, :command_segments, logical) { [] }
            segments.filter_map do |seg|
              txt = Support.lookup(seg, :text).to_s
              txt if matches_suite_command?(txt) && !no_test_run?(txt)
            end
          end

          def suite_run_command?(command) = !suite_run_statements(command).empty?
          alias is_suite_run_command suite_run_command?

          def playwright_run_command?(command)
            return false if no_test_run?(command)

            segments = Part2Bridge.call_part2(:Analysis, :CommandPosition, :command_segments, command) { [] }
            segments.any? { |seg| /\Aplaywright\s+test\b/.match?(Support.lookup(seg, :text).to_s) }
          end
          alias is_playwright_run_command playwright_run_command?

          def located_segments(command)
            raw = Part2Bridge.call_part2(:Analysis, :CommandPosition, :located_command_segments, command) { [] }
            raw.filter_map do |loc|
              seg = Support.lookup(loc, :segment)
              next unless seg

              { segment: seg, start: Support.lookup(loc, :start), end: Support.lookup(loc, :end),
                between: Support.lookup(loc, :separator).to_s }
            end
          end

          def suite_run_sites(command)
            return [] if no_test_run?(command)

            located = located_segments(command)
            located.each_with_index.filter_map do |loc, idx|
              { located:, at: idx } if matches_suite_command?(Support.lookup(loc[:segment], :text).to_s)
            end
          end

          def last_suite_run(command) = suite_run_sites(command).last

          def matches_suite_command?(text)
            SUITE_RUN_COMMANDS.any? { |re| re.match?(text) }
          end

          def suite_runner_arguments(command)
            pipeline = last_suite_run(command)
            runner = pipeline ? pipeline[:located][pipeline[:at]] : nil
            return nil if runner.nil? || runner[:start].nil? || runner[:end].nil?

            at = Part2Bridge.call_part2(:Analysis, :CommandPosition, :statement_argument_end,
                                        command, runner[:start], runner[:end]) { nil }
            at.nil? ? nil : { start: runner[:start], end: runner[:end], at: }
          end
        end
      end

      # Suite pipeline filter stripping, placement inspection, and priority launch wrapper.
      module SuitePipelineTools
        class << self
          def suite_filter_drops(command)
            cuts = SuiteCommandAnalysis.suite_run_sites(command).filter_map do |site|
              suite_filter_cut(command, site[:located], site[:at])
            end
            return { command:, drops: [] } if cuts.empty?

            { command: apply_cuts_right_to_left(command, cuts), drops: cuts.map { |cut| cut[:dropped] } }
          end

          def strip_trailing_suite_filters(command)
            res = suite_filter_drops(command)
            { command: res[:command], dropped: res[:drops].join(' ') }
          end

          def suite_run_pipeline_placement(command)
            pipeline = last_suite_pipeline(command)
            return placement_for_pipeline(pipeline) if pipeline
            return { piped: false, unplaced: false } if SuiteCommandAnalysis.no_test_run?(command)

            runner = SuiteCommandAnalysis.located_segments(command).find do |stg|
              SuiteCommandAnalysis.matches_suite_command?(Support.lookup(stg[:segment], :text).to_s)
            end
            { piped: false, unplaced: runner ? runner[:start].nil? : false }
          end

          def suite_run_piped_after_runner?(command) = suite_run_pipeline_placement(command)[:piped]
          alias suite_run_piped_after_runner suite_run_piped_after_runner?

          def suite_run_priority_launch(command, launch)
            return { launch:, note: '' } unless SuiteCommandAnalysis.suite_run_command?(command)

            { launch: "p=''; nice -n 10 true >/dev/null 2>&1 && p='nice -n 10'; " \
                      "ionice -c3 true >/dev/null 2>&1 && p=\"$p ionice -c3\"; $p #{launch}",
              note: 'Started at lower CPU and IO priority, so commands you run while it works stay ' \
                    'responsive (the suite itself may take a little longer).' }
          end

          private

          def last_suite_pipeline(command)
            run = SuiteCommandAnalysis.last_suite_run(command)
            return nil unless run

            (run[:located][(run[:at] + 1)..] || []).all? { |stg| stg[:between].strip == '|' } ? run : nil
          end

          def placement_for_pipeline(pipeline)
            stages = pipeline[:located][pipeline[:at]..]
            { piped: pipeline[:located].length > pipeline[:at] + 1, unplaced: stages.any? { |stg| stg[:start].nil? } }
          end

          def suite_filter_cut(command, located, at)
            end_idx = pipeline_end_index(located, at)
            first_idx = first_output_filter_index(located, at, end_idx)
            first_idx == end_idx + 1 ? nil : build_filter_cut(command, located, first_idx, end_idx)
          end

          def pipeline_end_index(located, at)
            end_idx = at
            ((at + 1)...located.length).each do |idx|
              break unless located[idx][:between].strip == '|'

              end_idx = idx
            end
            end_idx
          end

          def first_output_filter_index(located, at, end_idx)
            first = end_idx + 1
            end_idx.downto(at + 1) do |idx|
              break unless output_only_filter?(located[idx][:segment])

              first = idx
            end
            first
          end

          def output_only_filter?(segment)
            Part2Bridge.call_part2(:Analysis, :OutputFilterSafety, :is_output_only_filter, segment) { false }
          end

          def build_filter_cut(command, located, first, last)
            prev = located[first - 1]
            stage = located[first]
            return nil unless prev && stage && prev[:end] && stage[:start]

            drop_end = verified_drop_end(command, located, first, last)
            pipe = stage[:between].index('|')
            return nil unless drop_end && pipe

            cut = prev[:end] + pipe
            { cut:, drop_end:, dropped: command[cut...drop_end].strip }
          end

          def verified_drop_end(command, located, first, last)
            last_boundary = nil
            (first..last).each do |idx|
              boundary = stage_boundary(command, located[idx], idx < last)
              return nil unless boundary

              last_boundary = boundary
            end
            last_boundary && Support.lookup(last_boundary, :textEnd)
          end

          def stage_boundary(command, stage, interior)
            return nil if stage.nil? || stage[:end].nil?

            boundary = Part2Bridge.call_part2(:Analysis, :CommandPosition, :statement_boundary,
                                              command, stage[:start], stage[:end]) { nil }
            return nil if boundary.nil? || Support.lookup(boundary, :leavesGroupOpen)
            return nil if interior && Support.lookup(boundary, :textEnd) != stage[:end]

            boundary
          end

          def apply_cuts_right_to_left(command, cuts)
            cuts.sort_by { |cut| -cut[:cut] }.reduce(command) do |acc, cut|
              "#{acc[0...cut[:cut]].rstrip}#{acc[cut[:drop_end]..]}"
            end
          end
        end
      end

      # Duplicate suite-step detection extracted to keep SuiteBudgetRewriter concise.
      module RepeatedSuiteDetector
        class << self
          def repeated_suite_run_error(command)
            return nil if SuiteCommandAnalysis.no_test_run?(command)

            steps = Part2Bridge.call_part2(:Analysis, :CommandPosition, :located_command_segments, command) { [] }
            identical_suite_steps?(steps) ? format_repeated_suite_error(command, steps) : nil
          end

          private

          def identical_suite_steps?(steps)
            return false if steps.length <= 1

            first = steps[0]
            first_seg = Support.lookup(first, :segment)
            !first_seg.nil? && steps.all? { |step| matching_suite_step?(step, first, first_seg) }
          end

          def matching_suite_step?(step, first, first_seg)
            seg = Support.lookup(step, :segment)
            return false unless located_plain_step?(step, seg)

            txt = Support.lookup(seg, :text).to_s
            SuiteCommandAnalysis.matches_suite_command?(txt) && txt == Support.lookup(first_seg, :text).to_s &&
              Array(Support.lookup(step, :assignments)) == Array(Support.lookup(first, :assignments))
          end

          def located_plain_step?(step, seg)
            !seg.nil? && !Support.lookup(step, :start).nil? && !Support.lookup(step, :end).nil? &&
              plain_suite_step_io?(step, seg)
          end

          def plain_suite_step_io?(step, seg)
            Support.lookup(step, :redirectTarget).nil? &&
              Support.lookup(step, :separator) != '|' && Support.lookup(step, :terminator) != '|' &&
              Array(Support.lookup(seg, :args)).none? { |arg| /[<>]/.match?(arg.to_s) }
          end

          def format_repeated_suite_error(command, steps)
            last = steps.last
            slice = command[Support.lookup(last, :start)...Support.lookup(last, :end)]
            single = UtilitiesStreaming.streaming_background_command(slice)[:command]
            times = steps.length == 2 ? 'twice' : "#{steps.length} times"
            desc = steps.each_with_index.map do |st, idx|
              "step #{idx + 1}: `#{Support.lookup(st[:segment], :text)}`"
            end.join(', ')
            "This command runs the suite #{times} (#{desc}). One walk is the measurement; run exactly one: `#{single}`"
          end
        end
      end

      # Suite flag/config placement and duplicate-suite-step detection helpers.
      module SuiteBudgetRewriter
        class << self
          def repeated_suite_run_error(command) = RepeatedSuiteDetector.repeated_suite_run_error(command)

          def suite_run_budget_command(command, flags)
            placed = []
            unplaced = []
            out = Array(flags).reduce(command) { |acc, flag| place_budget_flag(acc, flag, placed, unplaced) }
            { command: out, placed:, unplaced: }
          end

          def suite_run_config_command(command, config)
            run = SuiteCommandAnalysis.suite_runner_arguments(command)
            return { command:, placed: false } unless run

            last = last_config_span(command[run[:start]...run[:at]])
            { command: splice_config(command, run, last, config), placed: true }
          end

          private

          def place_budget_flag(out, flag, placed, unplaced)
            parts = SuiteCommandAnalysis::BUDGET_FLAG.match(flag.to_s)
            run = parts ? SuiteCommandAnalysis.suite_runner_arguments(out) : nil
            if run.nil?
              unplaced << flag
              return out
            end
            rewrite_or_append_flag(out, run, { name: parts[1], value: parts[2], flag: }, placed)
          end

          def rewrite_or_append_flag(out, run, info, placed)
            last = find_last_flag_match(out[run[:start]...run[:at]], info[:name])
            return replace_flag_digits(out, run[:start], last, info, placed) if last

            placed << info[:flag]
            "#{out[0...run[:at]]} #{info[:flag]}#{out[run[:at]..]}"
          end

          def replace_flag_digits(out, run_start, match, info, placed)
            digits = match[2]
            at = run_start + match.begin(0) + match[0].length - digits.length
            placed << "#{info[:name]}=#{info[:value]}"
            "#{out[0...at]}#{info[:value]}#{out[(at + digits.length)..]}"
          end

          def find_last_flag_match(text, name)
            pat = /(?:^|[\s;&|(])#{Regexp.escape(name)}(?:=|\s+)(['"]?)(\d[\d_]*)(?![\w%.])/
            last = nil
            pos = 0
            while (match = pat.match(text, pos))
              last = match
              pos = match.end(0)
            end
            last
          end

          def splice_config(command, run, last, config)
            return "#{command[0...run[:at]]} --config=#{config}#{command[run[:at]..]}" unless last

            "#{command[0...(run[:start] + last[:start])]}#{config}#{command[(run[:start] + last[:end])..]}"
          end

          def last_config_span(text)
            last = nil
            pos = 0
            while (match = SuiteCommandAnalysis::CONFIG_ARGUMENT.match(text, pos))
              span, pos = read_config_value_span(text, match.end(0))
              last = span if span
            end
            last
          end

          def read_config_value_span(text, start_at)
            quote = text[start_at]
            return read_quoted_span(text, start_at, quote) if ["'", '"'].include?(quote)

            val = text[start_at..][/\A[^\s;&|)]*/].to_s
            val.empty? ? [nil, start_at + 1] : [{ start: start_at, end: start_at + val.length }, start_at + val.length]
          end

          def read_quoted_span(text, start_at, quote)
            close = text.index(quote, start_at + 1)
            close ? [{ start: start_at + 1, end: close }, close + 1] : [nil, start_at + 1]
          end
        end
      end

      # Command budget/redirect helpers and delegation to suite rewriters.
      module UtilitiesCommands
        class << self
          def declared_budget_seconds(command, timeout_param)
            declared = 0
            command.to_s.scan(/(?:^|[;&|]\s*|\s)timeout\s+(?:-[a-zA-Z-]+\s+)*(\d+)(?![\d.])/) do |match|
              declared = [declared, match[0].to_i].max
            end
            ms = Support.numeric_value(timeout_param)
            declared = [declared, (ms / 1000.0).round].max if ms&.positive?
            declared
          end

          def output_withheld_until_exit?(command)
            /\|\s*(?:tail|head|grep|egrep|fgrep|sort|uniq|wc|jq)\b/.match?(command.to_s)
          end
          alias output_is_withheld_until_exit output_withheld_until_exit?

          def output_redirect_target(command)
            located = Part2Bridge.call_part2(:Analysis, :CommandPosition, :located_command_segments, command) { [] }
            last = nil
            located.each do |stmt|
              next if Support.lookup(stmt, :terminator) == '&'

              target = Support.lookup(stmt, :redirectTarget)
              last = target unless target.nil?
            end
            last
          end

          def repeated_suite_run_error(command) = SuiteBudgetRewriter.repeated_suite_run_error(command)
          def suite_run_budget_command(command, flags) = SuiteBudgetRewriter.suite_run_budget_command(command, flags)
          def suite_run_config_command(command, config) = SuiteBudgetRewriter.suite_run_config_command(command, config)

          def without_suite_timeout(command)
            predicate = ->(seg) { SuiteCommandAnalysis.suite_run_command?(Support.lookup(seg, :text).to_s) }
            Part2Bridge.call_part2(:Analysis, :CommandPosition, :without_timeout_wrapper, command, predicate) do
              { command:, seconds: nil }
            end
          end
        end
      end
    end
  end
end
