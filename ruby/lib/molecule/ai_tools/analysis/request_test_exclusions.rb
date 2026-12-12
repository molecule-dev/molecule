# frozen_string_literal: true

require_relative 'command_position'
require_relative 'no_test_run'
require_relative 'support'

module Molecule
  module Core
    module AiTools
      module Analysis
        # Applies request-scoped excluded test titles via --grep-invert before launching Playwright.
        module RequestTestExclusions
          NOTE_TEXT = 'Applied the test titles the request excludes before this walk starts; ' \
                      'existing exclusions remain in effect.'

          # Static POSIX shell-word decoder rejecting expansions and substitutions.
          module LiteralWord
            DOUBLE_QUOTE_ESCAPES = ['$', '`', '"', '\\', "\n"].freeze
            SHELL_META_RE = /[\s;&|<>()]/

            module_function

            def decode(word)
              state = { quote: '', value: +'', index: 0 }
              while state[:index] < word.length
                return nil unless step_char?(word, state)
              end
              state[:quote].empty? ? state[:value] : nil
            end

            def step_char?(word, state)
              char = word[state[:index]]
              return step_single_quote?(char, state) if state[:quote] == "'"
              return step_backslash?(word, state) if char == '\\'

              step_unquoted_or_double?(char, state)
            end

            def step_single_quote?(char, state)
              char == "'" ? state[:quote] = '' : state[:value] << char
              state[:index] += 1
              true
            end

            def step_backslash?(word, state)
              next_char = word[state[:index] + 1]
              return false if next_char.nil?

              state[:value] << '\\' if state[:quote] == '"' && !DOUBLE_QUOTE_ESCAPES.include?(next_char)
              state[:value] << next_char unless next_char == "\n"
              state[:index] += 2
              true
            end

            def step_unquoted_or_double?(char, state)
              return toggle_quote?(char, state) if quote_toggle?(char, state[:quote])
              return false if char == '$' || char == '`' || (state[:quote].empty? && SHELL_META_RE.match?(char))

              state[:value] << char
              state[:index] += 1
              true
            end

            def quote_toggle?(char, quote)
              char == quote || (quote.empty? && ["'", '"'].include?(char))
            end

            def toggle_quote?(char, state)
              state[:quote] = char == state[:quote] ? '' : char
              state[:index] += 1
              true
            end
          end

          module_function

          def request_exclusion_pattern(args, titles)
            excluded = Array(titles).reject { |title| title.to_s.strip.empty? }.uniq
            return nil if excluded.empty? || Array(args).include?('--')

            pattern = existing_exclusion_pattern(args)
            return nil if pattern.nil?
            return nil if !pattern.empty? && already_covered?(pattern, excluded)

            combine_exclusion_patterns(pattern, excluded)
          end

          def request_scoped_command(command, titles, quote = nil, &block)
            quoter = quote || block || ->(val) { Support.shell_quote(val) }
            return { command: command, note: nil } if Array(titles).empty? || NoTestRun.command_runs_no_tests?(command)

            placements = collect_placements(command, titles)
            { command: apply_placements(command, placements, quoter), note: placements.empty? ? nil : NOTE_TEXT }
          end

          def collect_placements(command, titles)
            CommandPosition.located_command_segments(command).filter_map do |located|
              placement_for_segment(command, located, titles)
            end
          end

          def placement_for_segment(command, located, titles)
            return nil unless playwright_test_located?(located)

            pattern = request_exclusion_pattern(located[:segment][:args], titles)
            pos = CommandPosition.statement_argument_end(command, located[:start], located[:end])
            pattern && pos ? { at: pos, pattern: pattern } : nil
          end

          def playwright_test_located?(located)
            segment = located[:segment]
            !segment.nil? && segment[:program] == 'playwright' && segment[:args][0] == 'test' &&
              !located[:start].nil? && !located[:end].nil?
          end

          def apply_placements(command, placements, quoter)
            out = command
            placements.sort_by { |item| -item[:at] }.each do |item|
              pos = item[:at]
              out = "#{out[0...pos]} --grep-invert #{quoter.call(item[:pattern])}#{out[pos..]}"
            end
            out
          end

          def existing_exclusion_pattern(args)
            pattern = ''
            idx = 0
            pattern, idx = consume_grep_invert_arg(args, idx, pattern) while idx < args.length
            pattern
          end

          def consume_grep_invert_arg(args, idx, pattern)
            arg = args[idx].to_s
            return [LiteralWord.decode(args[idx + 1].to_s), idx + 2] if %w[--grep-invert -G].include?(arg)

            inline = inline_grep_invert_value(arg)
            inline.nil? ? [pattern, idx + 1] : [LiteralWord.decode(inline), idx + 1]
          end

          def inline_grep_invert_value(arg)
            return arg.delete_prefix('--grep-invert=') if arg.start_with?('--grep-invert=')
            return arg[2..] if arg.start_with?('-G') && arg.length > 2

            nil
          end

          def already_covered?(pattern, excluded)
            regex = Regexp.new(pattern)
            excluded.all? { |title| regex.match?(title) }
          rescue RegexpError
            true
          end

          def combine_exclusion_patterns(pattern, excluded)
            literal = excluded.map { |title| "(?:#{Support.escape_js_regexp(title)})$" }.join('|')
            pattern.empty? ? literal : "(?:#{pattern})|(?:#{literal})"
          end
        end
      end
    end
  end
end
