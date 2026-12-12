# frozen_string_literal: true

require_relative 'lexer'

module Molecule
  module Core
    module AiTools
      module Analysis
        module CommandPosition
          # Heredoc body blanking preserving character offsets.
          module Heredoc
            module_function

            def blank_heredoc_bodies(command)
              return command unless command.include?('<<')

              chars = command.chars
              line_start = 0
              line_start = process_heredoc_line(command, chars, line_start) while line_start < command.length
              chars.join
            end

            def process_heredoc_line(command, chars, line_start)
              line_end_raw = command.index("\n", line_start)
              line_end = line_end_raw.nil? ? command.length : line_end_raw
              openers = scan_heredoc_openers(command, line_start, line_end)
              cursor = line_end_raw.nil? ? command.length : line_end + 1
              return cursor if openers.empty?

              openers.each { |heredoc| cursor = blank_single_heredoc(command, chars, cursor, heredoc) }
              cursor
            end

            def scan_heredoc_openers(command, line_start, line_end)
              state = { idx: line_start, quote: nil, openers: [] }
              while state[:idx] < line_end
                break unless step_heredoc_line?(command, line_end, state)
              end
              state[:openers]
            end

            def step_heredoc_line?(command, line_end, state)
              idx = state[:idx]
              char = command[idx]
              return advance_quoted_heredoc?(char, state) if state[:quote] || char == '\\'
              return open_quote_heredoc?(char, state) if ['"', "'"].include?(char)
              return false if Lexer.comment_starts_at?(command, idx)

              check_heredoc_operator(command, line_end, state)
              true
            end

            def advance_quoted_heredoc?(char, state)
              if char == '\\' && state[:quote] != "'"
                state[:idx] += 2
              else
                state[:quote] = nil if char == state[:quote]
                state[:idx] += 1
              end
              true
            end

            def open_quote_heredoc?(char, state)
              state[:quote] = char
              state[:idx] += 1
              true
            end

            def check_heredoc_operator(command, line_end, state)
              idx = state[:idx]
              unless command[idx] == '<' && command[idx + 1] == '<'
                state[:idx] += 1
                return
              end
              return state[:idx] += 3 if command[idx + 2] == '<'

              read_heredoc_delimiter(command, line_end, state, idx + 2)
            end

            def read_heredoc_delimiter(command, line_end, state, pos)
              strip_tabs = command[pos] == '-'
              pos += 1 if strip_tabs
              pos += 1 while [' ', "\t"].include?(command[pos])
              delimiter, next_pos = parse_delimiter_word(command, line_end, pos)
              state[:openers] << { delimiter: delimiter, strip_tabs: strip_tabs } unless delimiter.empty?
              state[:idx] = next_pos
            end

            def parse_delimiter_word(command, line_end, pos)
              opener = command[pos]
              return parse_quoted_delimiter(command, line_end, pos, opener) if ['"', "'"].include?(opener)

              word_end = pos
              word_end += 1 while word_end < line_end && !/\s/.match?(command[word_end].to_s)
              [command[pos...word_end].to_s, word_end]
            end

            def parse_quoted_delimiter(command, line_end, pos, opener)
              close = command.index(opener, pos + 1)
              word_end = close.nil? || close > line_end ? line_end : close
              [command[(pos + 1)...word_end].to_s, word_end + 1]
            end

            def blank_single_heredoc(command, chars, cursor, heredoc)
              _body_end, after = find_heredoc_end(command, cursor, heredoc)
              blank_range(chars, cursor, after)
              after
            end

            def find_heredoc_end(command, cursor, heredoc)
              from = cursor
              while from < command.length
                newline = command.index("\n", from)
                if delimiter_line?(command, from, newline, heredoc)
                  return [from, newline.nil? ? command.length : newline + 1]
                end
                break if newline.nil?

                from = newline + 1
              end
              [command.length, command.length]
            end

            def delimiter_line?(command, from, newline, heredoc)
              line = command[from...(newline || command.length)]
              (heredoc[:strip_tabs] ? line.sub(/\A\t+/, '') : line) == heredoc[:delimiter]
            end

            def blank_range(chars, from_idx, to_idx)
              (from_idx...to_idx).each { |idx| chars[idx] = ' ' unless chars[idx] == "\n" }
            end
          end

          # Arithmetic command `(( ... ))` boundary detection.
          module Arithmetic
            module_function

            def arithmetic_command_end(source, offset)
              state = { idx: offset + 2, depth: 2, nested: 0 }
              while state[:idx] < source.length
                result = step_arithmetic(source, state)
                return result unless result == :continue
              end
              nil
            end

            def step_arithmetic(source, state)
              idx = state[:idx]
              char = source[idx]
              return advance_idx(state, 2) if char == '\\'
              return skip_arithmetic_quote(source, state, char) if ["'", '"'].include?(char)
              return enter_arithmetic_nested(state) if char == '$' && ['(', '{'].include?(source[idx + 1])
              return step_arithmetic_nested(state, char) if state[:nested].positive?

              step_arithmetic_paren(source, state, char)
            end

            def advance_idx(state, delta)
              state[:idx] += delta
              :continue
            end

            def skip_arithmetic_quote(source, state, char)
              close = char == "'" ? source.index("'", state[:idx] + 1) : double_quote_end(source, state[:idx])
              return nil if close.nil? || close.negative?

              state[:idx] = close + 1
              :continue
            end

            def enter_arithmetic_nested(state)
              state[:nested] += 1
              state[:idx] += 2
              :continue
            end

            def step_arithmetic_nested(state, char)
              state[:nested] += 1 if ['(', '{'].include?(char)
              state[:nested] -= 1 if [')', '}'].include?(char)
              state[:idx] += 1
              :continue
            end

            def step_arithmetic_paren(source, state, char)
              return nil if char == "\n"

              if char == '('
                state[:depth] += 1
              elsif char == ')'
                state[:depth] -= 1
                return source[state[:idx] + 1] == ')' ? state[:idx] + 1 : nil if state[:depth] == 1
              end
              state[:idx] += 1
              :continue
            end

            def double_quote_end(source, offset)
              idx = offset + 1
              while idx < source.length
                return idx if source[idx] == '"'

                idx += source[idx] == '\\' ? 2 : 1
              end
              -1
            end
          end
        end
      end
    end
  end
end
