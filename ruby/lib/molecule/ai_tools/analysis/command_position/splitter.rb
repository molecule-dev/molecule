# frozen_string_literal: true

require_relative 'constants'
require_relative 'heredoc'
require_relative 'lexer'

module Molecule
  module Core
    module AiTools
      module Analysis
        module CommandPosition
          # Stateful shell command splitter respecting quotes, heredocs, substitutions, case, and arithmetic.
          module Splitter
            CASE_BOUNDARY_RE = /[\s;&|)]/
            CASE_HEADER_RE = /(?:\A|\s)case\s/

            module_function

            def split_command(command)
              source = Heredoc.blank_heredoc_bodies(command)
              state = initial_state
              step_source(source, state) while state[:idx] < source.length
              finish_part(state, '')
              build_result(source, state)
            end

            def split_segments(command)
              split_command(command)[:parts]
            end

            def initial_state
              {
                idx: 0, parts: [], arithmetic_end: -1, arithmetic: false,
                substitutions: [], subshells: [], subshell_opens: [], sub_opens: [], tick_opens: [],
                buffer: +'', buffer_start: 0, group_depth: 0, depths: [], stack: [], cases: []
              }
            end

            def put(state, text, depth = state[:group_depth])
              text.length.times { state[:depths] << depth }
              state[:buffer] << text
            end

            def finish_part(state, after)
              state[:parts] << {
                text: state[:buffer], start: state[:buffer_start],
                after: after, depths: state[:depths], arithmetic: state[:arithmetic]
              }
              state[:buffer] = +''
              state[:depths] = []
              state[:arithmetic] = false
            end

            def statement_words(state)
              words = WordLexer.segment_words(state[:buffer].strip)
              words.shift while words[0] == '!' || Constants::COMPOUND_OPENERS.include?(words[0].to_s)
              words
            end

            def step_source(source, state)
              top = state[:stack].last
              return if SplitterNesting.handle_nesting?(source, state, top)
              return if SplitterControl.handle_control?(source, state)

              SplitterOperators.handle_operators(source, state)
            end

            def build_result(source, state)
              out = compact_parts(state[:parts])
              state[:subshell_opens].each { |start_pos| state[:subshells] << { start: start_pos, end: source.length } }
              { parts: out, substitutions: state[:substitutions], subshells: state[:subshells] }
            end

            def compact_parts(parts)
              out = []
              last_after = nil
              parts.each do |part|
                trimmed = part[:text].strip
                out << format_part(part, trimmed, last_after) unless trimmed.empty?
                last_after = part[:after]
              end
              out
            end

            def format_part(part, trimmed, last_after)
              trim_start = part[:text].length - part[:text].lstrip.length
              entry = { text: trimmed, start: part[:start] + trim_start,
                        after: part[:after], before: last_after || '',
                        depths: part[:depths][trim_start..] || [] }
              entry[:arithmetic] = true if part[:arithmetic]
              entry
            end
          end

          # Quote, backtick, comment, substitution, and parameter-expansion handling for Splitter.
          module SplitterNesting
            module_function

            def handle_nesting?(source, state, top)
              idx = state[:idx]
              char = source[idx]
              next_char = source[idx + 1]
              return step_single?(char, state) if top == :single
              return open_tick?(char, idx, state) if top != :tick && char == '`'
              return step_tick?(char, next_char, idx, state) if top == :tick
              return skip_comment?(source, idx, state) if comment_here?(source, idx, top)

              SplitterExpansions.handle_expansions_and_quotes?(char, next_char, idx, state, top)
            end

            def step_single?(char, state)
              Splitter.put(state, char, -1)
              state[:stack].pop if char == "'"
              state[:idx] += 1
              true
            end

            def open_tick?(char, idx, state)
              state[:stack] << :tick
              state[:tick_opens] << (idx + 1)
              Splitter.put(state, char, -1)
              state[:idx] += 1
              true
            end

            def step_tick?(char, next_char, idx, state)
              return SplitterExpansions.consume_escape?(char, next_char, state) if char == '\\' && !next_char.nil?

              close_tick(idx, state) if char == '`'
              Splitter.put(state, char, -1)
              state[:idx] += 1
              true
            end

            def close_tick(idx, state)
              state[:stack].pop
              opened = state[:tick_opens].pop
              state[:substitutions] << { start: opened, end: idx } unless opened.nil?
            end

            def comment_here?(source, idx, top)
              (top.nil? || top == :sub) && Lexer.comment_starts_at?(source, idx)
            end

            def skip_comment?(source, idx, state)
              newline = source.index("\n", idx)
              finish = newline.nil? ? source.length : newline
              Splitter.put(state, ' ' * (finish - idx), -1)
              state[:idx] = finish
              true
            end
          end

          # Double-quote, escape, command-substitution, and parameter-expansion handling for Splitter.
          module SplitterExpansions
            module_function

            def handle_expansions_and_quotes?(char, next_char, idx, state, top)
              return open_dollar?(next_char, idx, state) if char == '$' && ['(', '{'].include?(next_char)
              return step_double?(char, next_char, state) if top == :double
              return open_quote?(char, state) if ['"', "'"].include?(char)

              handle_escape_or_nested?(char, next_char, idx, state, top)
            end

            def handle_escape_or_nested?(char, next_char, idx, state, top)
              return consume_escape?(char, next_char, state) if char == '\\' && !next_char.nil?
              return step_param?(char, state) if top == :parameter
              return step_sub?(char, idx, state) if top == :sub

              false
            end

            def open_dollar?(next_char, idx, state)
              if next_char == '('
                state[:stack] << :sub
                state[:sub_opens] << (idx + 2)
              else
                state[:stack] << :parameter
              end
              Splitter.put(state, "$#{next_char}", -1)
              state[:idx] += 2
              true
            end

            def step_double?(char, next_char, state)
              return consume_escape?(char, next_char, state) if char == '\\' && !next_char.nil?

              state[:stack].pop if char == '"'
              Splitter.put(state, char, -1)
              state[:idx] += 1
              true
            end

            def open_quote?(char, state)
              state[:stack] << (char == '"' ? :double : :single)
              Splitter.put(state, char, -1)
              state[:idx] += 1
              true
            end

            def consume_escape?(char, next_char, state)
              Splitter.put(state, "#{char}#{next_char}", -1)
              state[:idx] += 2
              true
            end

            def step_param?(char, state)
              state[:stack].pop if char == '}'
              Splitter.put(state, char, -1)
              state[:idx] += 1
              true
            end

            def step_sub?(char, idx, state)
              update_sub_stack(char, idx, state)
              Splitter.put(state, char, -1)
              state[:idx] += 1
              true
            end

            def update_sub_stack(char, idx, state)
              if char == '('
                state[:stack] << :sub
                state[:sub_opens] << -1
              elsif char == ')'
                state[:stack].pop
                opened = state[:sub_opens].pop
                state[:substitutions] << { start: opened, end: idx } if !opened.nil? && opened >= 0
              end
            end
          end

          # Arithmetic and case-statement control handling for Splitter.
          module SplitterControl
            module_function

            def handle_control?(source, state)
              idx = state[:idx]
              char = source[idx]
              return consume_arithmetic_char?(char, state) if idx <= state[:arithmetic_end]
              return true if open_arithmetic?(source, idx, state)
              return true if handle_case_state?(source, idx, state)

              handle_case_header?(char, idx, state)
            end

            def consume_arithmetic_char?(char, state)
              Splitter.put(state, char, -1)
              state[:idx] += 1
              true
            end

            def open_arithmetic?(source, idx, state)
              return false unless source[idx] == '(' && source[idx + 1] == '(' && Splitter.statement_words(state).empty?

              close = Arithmetic.arithmetic_command_end(source, idx)
              return false if close.nil?

              state[:arithmetic_end] = close
              state[:arithmetic] = true
              consume_arithmetic_char?('(', state)
            end

            def handle_case_state?(source, idx, state)
              open = state[:cases].last
              return false unless open && open[:depth] == state[:group_depth]

              char = source[idx]
              if Splitter::CASE_BOUNDARY_RE.match?(char) && state[:buffer].strip == 'esac'
                state[:cases].pop
                return false
              end
              return step_case_pattern?(char, idx, open, state) if open[:mode] == :pattern

              step_case_terminator?(source, idx, open, state)
            end

            def step_case_pattern?(char, idx, open, state)
              return reset_case_body?(idx, open, state) if char == ')'
              return false unless ['(', '|'].include?(char)

              Splitter.put(state, char, -1)
              state[:idx] += 1
              true
            end

            def reset_case_body?(idx, open, state)
              state[:buffer] = +''
              state[:depths] = []
              state[:buffer_start] = idx + 1
              open[:mode] = :body
              state[:idx] += 1
              true
            end

            def step_case_terminator?(source, idx, open, state)
              next_char = source[idx + 1]
              return false unless source[idx] == ';' && [';', '&'].include?(next_char)

              operator, next_idx = read_case_op(source, idx, next_char)
              Splitter.finish_part(state, operator)
              state[:buffer_start] = next_idx
              open[:mode] = :pattern
              state[:idx] = next_idx
              true
            end

            def read_case_op(source, idx, next_char)
              return [';;&', idx + 3] if next_char == ';' && source[idx + 2] == '&'

              [";#{next_char}", idx + 2]
            end

            def handle_case_header?(char, idx, state)
              return false unless /\s/.match?(char) && Splitter::CASE_HEADER_RE.match?("#{state[:buffer]} ")

              words = Splitter.statement_words(state)
              return open_case_block?(idx, state) if case_in_header?(words)
              return continue_case_header?(state) if char == "\n" && words.length == 2 && words[0] == 'case'

              false
            end

            def case_in_header?(words)
              words.length == 3 && words[0] == 'case' && words[2] == 'in'
            end

            def open_case_block?(idx, state)
              Splitter.finish_part(state, ';')
              state[:buffer_start] = idx + 1
              state[:cases] << { mode: :pattern, depth: state[:group_depth] }
              state[:idx] += 1
              true
            end

            def continue_case_header?(state)
              Splitter.put(state, ' ')
              state[:idx] += 1
              true
            end
          end

          # Grouping and statement-separator handling for Splitter.
          module SplitterOperators
            module_function

            def handle_operators(source, state)
              idx = state[:idx]
              char = source[idx]
              return handle_group_char(char, idx, state) if Constants::GROUPING.include?(char)
              return handle_double_op(char, source[idx + 1], idx, state) if double_op?(char, source[idx + 1])
              return handle_single_sep(char, idx, state) if single_sep?(source, idx, char)

              Splitter.put(state, char)
              state[:idx] += 1
            end

            def handle_group_char(char, idx, state)
              if ['(', '{'].include?(char)
                state[:subshell_opens] << (idx + 1) if char == '('
                Splitter.put(state, char)
                state[:group_depth] += 1
              else
                close_group_char(char, idx, state)
              end
              state[:idx] += 1
            end

            def close_group_char(char, idx, state)
              if char == ')'
                opened = state[:subshell_opens].pop
                state[:subshells] << { start: opened, end: idx } unless opened.nil?
              end
              state[:group_depth] = [0, state[:group_depth] - 1].max
              Splitter.put(state, char)
            end

            def double_op?(char, next_char)
              (char == '&' && next_char == '&') || (char == '|' && next_char == '|')
            end

            def handle_double_op(char, next_char, idx, state)
              Splitter.finish_part(state, "#{char}#{next_char}")
              state[:idx] = idx + 2
              state[:buffer_start] = idx + 2
            end

            def single_sep?(source, idx, char)
              return true if [';', '|', "\n"].include?(char)

              char == '&' && (idx.zero? || source[idx - 1] != '>') && source[idx + 1] != '>'
            end

            def handle_single_sep(char, idx, state)
              Splitter.finish_part(state, char)
              state[:idx] = idx + 1
              state[:buffer_start] = idx + 1
            end
          end
        end
      end
    end
  end
end
