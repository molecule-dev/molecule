# frozen_string_literal: true

require_relative 'constants'
require_relative 'lexer'
require_relative 'locator'
require_relative 'splitter'
require_relative 'wrappers'

module Molecule
  module Core
    module AiTools
      module Analysis
        module CommandPosition
          # Tracks open `$(...)` and `${...}` substitution depth for boundary checks.
          module SubstitutionDepth
            module_function

            def count(text)
              state = { parens: 0, braces: 0, quote: nil, idx: 0 }
              step(text, state) while state[:idx] < text.length
              { parens: state[:parens], braces: state[:braces] }
            end

            def step(text, state)
              idx = state[:idx]
              char = text[idx]
              return step_single(char, state) if state[:quote] == "'"
              return state[:idx] += 2 if char == '\\'
              return toggle_quote(char, state) if quote_boundary?(char, state[:quote])

              step_delim(text, idx, char, state)
            end

            def step_single(char, state)
              state[:quote] = nil if char == "'"
              state[:idx] += 1
            end

            def quote_boundary?(char, quote)
              (char == "'" && quote.nil?) || char == '"'
            end

            def toggle_quote(char, state)
              state[:quote] = char == state[:quote] ? nil : char
              state[:idx] += 1
            end

            def step_delim(text, idx, char, state)
              if char == '$' && text[idx + 1] == '('
                state[:parens] += 1
                state[:idx] += 2
              elsif char == '$' && text[idx + 1] == '{'
                state[:braces] += 1
                state[:idx] += 2
              else
                adjust_close(char, state)
              end
            end

            def adjust_close(char, state)
              state[:parens] -= 1 if char == ')' && state[:parens].positive?
              state[:braces] -= 1 if char == '}' && state[:braces].positive?
              state[:idx] += 1
            end
          end

          # Statement argument-end calculation and enclosing group-boundary analysis.
          module Boundaries
            DIGITS_RE = /\A\d+\z/

            module_function

            def valid_span?(command, start_pos, end_pos)
              command.is_a?(String) && start_pos.is_a?(Integer) && end_pos.is_a?(Integer) &&
                start_pos >= 0 && end_pos <= command.length && end_pos >= start_pos
            end

            def statement_argument_end(command, start_pos, end_pos)
              return nil unless valid_span?(command, start_pos, end_pos)

              pos = strip_trailing_group_closers(command, start_pos, end_pos)
              pos = strip_trailing_redirects(command, start_pos, pos)
              pos -= 1 while pos > start_pos && /\s/.match?(command[pos - 1].to_s)
              pos
            end

            def strip_trailing_group_closers(command, start_pos, end_pos)
              pos = end_pos
              loop do
                cursor = rewind_whitespace(command, start_pos, pos)
                closer = cursor > start_pos ? command[cursor - 1] : nil
                return cursor unless enclosing_closer?(command, start_pos, cursor, closer)

                pos = cursor - 1
              end
            end

            def rewind_whitespace(command, start_pos, pos)
              cursor = pos
              cursor -= 1 while cursor > start_pos && /\s/.match?(command[cursor - 1].to_s)
              cursor
            end

            def enclosing_closer?(command, start_pos, cursor, closer)
              return false unless [')', '}'].include?(closer)

              open = SubstitutionDepth.count(command[start_pos...(cursor - 1)].to_s)
              !(closer == ')' && open[:parens].positive?) && !(closer == '}' && open[:braces].positive?)
            end

            def strip_trailing_redirects(command, start_pos, pos)
              words = WordLexer.shell_word_spans(command[start_pos...pos].to_s).map do |word|
                { text: word[:text], index: start_pos + word[:start] }
              end
              pop_redirect_suffix(words, pos)
            end

            def pop_redirect_suffix(words, pos)
              until words.empty?
                next_pos = pop_one_redirect(words)
                break if next_pos.nil?

                pos = next_pos
              end
              pos
            end

            def pop_one_redirect(words)
              last = words.last
              if Constants::GROUPING.include?(last[:text]) || Constants::REDIRECT_WORD.match?(last[:text])
                words.pop[:index]
              elsif words.length >= 2 && Constants::REDIRECT_OPERATOR.match?(words[-2][:text])
                pop_two_word_redirect(words)
              end
            end

            def pop_two_word_redirect(words)
              words.pop
              pos = words.pop[:index]
              pos = words.pop[:index] if !words.empty? && DIGITS_RE.match?(words.last[:text])
              pos
            end

            def statement_boundary(command, start_pos, end_pos)
              return nil unless valid_span?(command, start_pos, end_pos)

              part = Splitter.split_segments(command).find do |cand|
                cand[:start] == start_pos && cand[:start] + cand[:text].length == end_pos
              end
              enclosing = part&.dig(:depths, 0)
              return nil if part.nil? || enclosing.nil?

              compute_boundary(part, start_pos, enclosing)
            end

            def compute_boundary(part, start_pos, enclosing)
              pos = trim_enclosing_closers(part, enclosing)
              trailing, deepest = scan_group_depths(part[:depths], pos, enclosing)
              { textEnd: start_pos + pos, leavesGroupOpen: deepest > enclosing && trailing > enclosing }
            end

            def trim_enclosing_closers(part, enclosing)
              pos = part[:text].length
              while pos.positive?
                depth = part[:depths][pos - 1]
                break if depth.nil? || depth.negative? || depth >= enclosing

                pos -= 1
              end
              pos -= 1 while pos.positive? && /\s/.match?(part[:text][pos - 1].to_s)
              pos
            end

            def scan_group_depths(depths, limit, enclosing)
              trailing = enclosing
              deepest = enclosing
              limit.times do |idx|
                depth = depths[idx]
                next if depth.nil? || depth.negative?

                trailing = depth
                deepest = depth if depth > deepest
              end
              [trailing, deepest]
            end
          end

          # Removes `timeout <N>` wrappers from matching statements.
          module TimeoutStripper
            module_function

            def without_timeout_wrapper(command, which)
              return { command: command, seconds: nil } unless command.is_a?(String) && !command.strip.empty?

              removals = []
              seconds = collect_timeout_removals(command, which, removals)
              return { command: command, seconds: nil } if removals.empty?

              { command: apply_removals(command, removals), seconds: seconds }
            end

            def collect_timeout_removals(command, which, removals)
              seconds = nil
              Locator.located_segments_of(command, 0).each do |located|
                seg = located[:segment]
                next unless eligible_timeout_segment?(located, seg, which)

                found = scan_segment_timeouts(command, located[:start], located[:programOffset], removals)
                seconds = max_optional(seconds, found)
              end
              seconds
            end

            def eligible_timeout_segment?(located, seg, which)
              seg && !seg[:timeoutSeconds].nil? && !located[:start].nil? &&
                !located[:programOffset].nil? && which.call(seg)
            end

            def scan_segment_timeouts(command, start_pos, program_offset, removals)
              words = prefix_word_spans(command, start_pos, program_offset)
              seconds = nil
              idx = 0
              while idx < words.length
                bound, idx = inspect_timeout_word(command, words, idx, removals)
                seconds = max_optional(seconds, bound)
              end
              seconds
            end

            def prefix_word_spans(command, start_pos, program_offset)
              WordLexer.shell_word_spans(command[start_pos...program_offset].to_s).map do |word|
                span_start = start_pos + word[:start]
                { text: word[:text], start: span_start, end: span_start + word[:text].length }
              end
            end

            def inspect_timeout_word(command, words, idx, removals)
              word = words[idx]
              return [nil, idx + 1] unless WordLexer.program_name(word[:text]) == 'timeout'

              next_idx = skip_timeout_flags(words, idx + 1)
              bound, duration = read_timeout_bound(words[next_idx])
              return [nil, idx + 1] if bound.nil?

              removals << { start: word[:start], end: skip_trailing_ws(command, duration[:end]) }
              [bound, next_idx + 1]
            end

            def read_timeout_bound(duration)
              return [nil, nil] if duration.nil?

              [Wrappers.duration_seconds(WordLexer.unquoted(duration[:text])), duration]
            end

            def skip_timeout_flags(words, next_idx)
              with_value = Constants::WRAPPER_VALUE_FLAGS.fetch('timeout', [])
              while next_idx < words.length && words[next_idx][:text].start_with?('-')
                flag = WordLexer.unquoted(words[next_idx][:text])
                next_idx += !flag.include?('=') && with_value.include?(flag) ? 2 : 1
              end
              next_idx
            end

            def skip_trailing_ws(command, pos)
              pos += 1 while pos < command.length && /\s/.match?(command[pos].to_s)
              pos
            end

            def max_optional(current, candidate)
              return current if candidate.nil?

              current.nil? ? candidate : [current, candidate].max
            end

            def apply_removals(command, removals)
              out = command
              removals.sort_by { |item| -item[:start] }.each do |item|
                out = "#{out[0...item[:start]]}#{out[item[:end]..]}"
              end
              out
            end
          end
        end
      end
    end
  end
end
