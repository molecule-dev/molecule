# frozen_string_literal: true

module Molecule
  module Core
    module AiTools
      module Analysis
        module Support
          # Shared lexical masking for JS/TS source inspection without executing a module.
          module SourceCode
            REGEX_AFTER = [
              '', '(', '[', '{', ',', ';', ':', '=', '!', '&', '|',
              '?', '+', '-', '*', '%', '^', '~', '<', '>', '}'
            ].to_set.freeze

            module_function

            def code_with_module_specifiers(source)
              state = { out: source.chars, stack: [{ mode: :code, braces: 0 }],
                        last_code: '', last_word: '', word: '', index: 0 }
              advance_scanner(source, state) while state[:index] < source.length
              state[:out].join
            end

            def blank(out, from_idx, to_idx)
              idx = from_idx
              while idx < to_idx && idx < out.length
                out[idx] = ' ' unless out[idx] == "\n"
                idx += 1
              end
            end

            def specifier_ahead?(state)
              word = state[:last_word]
              code = state[:last_code]
              (word == 'from' && code == 'm') ||
                (word == 'import' && code == 't') ||
                (%w[require import].include?(word) && code == '(')
            end

            def advance_scanner(source, state)
              case state[:stack].last[:mode]
              when :code then CodeMode.scan_code(source, state)
              when :line then LiteralModes.scan_line_comment(source, state)
              when :block then LiteralModes.scan_block_comment(source, state)
              when :string then LiteralModes.scan_string(source, state)
              when :template then LiteralModes.scan_template(source, state)
              else LiteralModes.scan_regex(source, state)
              end
            end
          end

          # Code-mode transition scanner for SourceCode.
          module CodeMode
            module_function

            def scan_code(source, state)
              idx = state[:index]
              char = source[idx]
              return if enter_comment_or_literal?(char, source[idx + 1], state)
              return if handle_template_brace?(char, state)

              track_code_token(char, state)
              state[:index] += 1
            end

            def enter_comment_or_literal?(char, next_char, state)
              return open_comment?(state, :line) if char == '/' && next_char == '/'
              return open_comment?(state, :block) if char == '/' && next_char == '*'
              return open_string?(char, state) if ["'", '"'].include?(char)

              enter_template_or_regex?(char, state)
            end

            def enter_template_or_regex?(char, state)
              return open_simple_frame?(:template, state) if char == '`'
              return open_regex?(state) if char == '/' && SourceCode::REGEX_AFTER.include?(state[:last_code])

              false
            end

            def open_comment?(state, mode)
              state[:stack] << { mode: mode }
              SourceCode.blank(state[:out], state[:index], state[:index] + 2)
              state[:index] += 2
              true
            end

            def open_string?(char, state)
              keep = SourceCode.specifier_ahead?(state)
              state[:stack] << { mode: :string, quote: char, keep: keep }
              state[:out][state[:index]] = ' ' unless keep
              state[:index] += 1
              true
            end

            def open_simple_frame?(mode, state)
              state[:stack] << { mode: mode }
              state[:out][state[:index]] = ' '
              state[:index] += 1
              true
            end

            def open_regex?(state)
              state[:stack] << { mode: :regex, in_class: false }
              state[:out][state[:index]] = ' '
              state[:index] += 1
              true
            end

            def handle_template_brace?(char, state)
              frame = state[:stack].last
              return false unless frame[:braces].positive?

              if char == '{'
                frame[:braces] += 1
                false
              elsif char == '}'
                close_template_brace?(frame, state)
              else
                false
              end
            end

            def close_template_brace?(frame, state)
              frame[:braces] -= 1
              return false unless frame[:braces].zero?

              state[:stack].pop
              state[:out][state[:index]] = ' '
              state[:index] += 1
              true
            end

            def track_code_token(char, state)
              if /[\w$]/.match?(char)
                state[:word] += char
              elsif !state[:word].empty?
                state[:last_word] = state[:word]
                state[:word] = ''
              end
              state[:last_code] = char unless /\s/.match?(char)
            end
          end

          # Comment, string, template, and regex scanning modes for SourceCode.
          module LiteralModes
            module_function

            def scan_line_comment(source, state)
              if source[state[:index]] == "\n"
                state[:stack].pop
              else
                state[:out][state[:index]] = ' '
              end
              state[:index] += 1
            end

            def scan_block_comment(source, state)
              idx = state[:index]
              if source[idx] == '*' && source[idx + 1] == '/'
                SourceCode.blank(state[:out], idx, idx + 2)
                state[:stack].pop
                state[:index] += 2
              else
                state[:out][idx] = ' ' unless source[idx] == "\n"
                state[:index] += 1
              end
            end

            def scan_string(source, state)
              frame = state[:stack].last
              char = source[state[:index]]
              return advance_string_escape(frame, state) if char == '\\'
              return close_string(frame, state) if char == frame[:quote]

              state[:out][state[:index]] = ' ' if !frame[:keep] && char != "\n"
              state[:index] += 1
            end

            def advance_string_escape(frame, state)
              SourceCode.blank(state[:out], state[:index], state[:index] + 2) unless frame[:keep]
              state[:index] += 2
            end

            def close_string(frame, state)
              state[:out][state[:index]] = ' ' unless frame[:keep]
              state[:stack].pop
              state[:last_code] = 'x'
              state[:index] += 1
            end

            def scan_template(source, state)
              idx = state[:index]
              char = source[idx]
              return advance_escape(state) if char == '\\'
              return close_template(state) if char == '`'
              return open_template_expr(state) if char == '$' && source[idx + 1] == '{'

              state[:out][idx] = ' ' unless char == "\n"
              state[:index] += 1
            end

            def advance_escape(state)
              SourceCode.blank(state[:out], state[:index], state[:index] + 2)
              state[:index] += 2
            end

            def close_template(state)
              state[:out][state[:index]] = ' '
              state[:stack].pop
              state[:last_code] = 'x'
              state[:index] += 1
            end

            def open_template_expr(state)
              SourceCode.blank(state[:out], state[:index], state[:index] + 2)
              state[:stack] << { mode: :code, braces: 1 }
              state[:last_code] = '{'
              state[:index] += 2
            end

            def scan_regex(source, state)
              frame = state[:stack].last
              char = source[state[:index]]
              return advance_escape(state) if char == '\\'
              return finish_regex(source, state) if char == '/' && !frame[:in_class]

              update_regex_class(frame, char)
              consume_char(state, char)
            end

            def update_regex_class(frame, char)
              frame[:in_class] = true if char == '['
              frame[:in_class] = false if char == ']'
            end

            def consume_char(state, char)
              state[:out][state[:index]] = ' ' unless char == "\n"
              state[:index] += 1
            end

            def finish_regex(source, state)
              state[:out][state[:index]] = ' '
              state[:stack].pop
              state[:last_code] = 'x'
              state[:index] = skip_regex_flags(source, state[:out], state[:index] + 1)
            end

            def skip_regex_flags(source, out, idx)
              while idx < source.length && /[a-z]/i.match?(source[idx])
                out[idx] = ' '
                idx += 1
              end
              idx
            end
          end
        end
      end
    end
  end
end
