# frozen_string_literal: true

require_relative 'constants'

module Molecule
  module Core
    module AiTools
      module Analysis
        module CommandPosition
          # Shell word-boundary scanning and quote/comment helpers.
          module Lexer
            COMMENT_BEFORE_RE = /[ \t\n;&|()<>]/

            module_function

            def escaped_at?(command, offset)
              slashes = 0
              pos = offset
              while pos.positive? && command[pos - 1] == '\\'
                pos -= 1
                slashes += 1
              end
              slashes.odd?
            end

            def comment_starts_at?(command, offset)
              return false unless command[offset] == '#'

              before = skip_escaped_newlines(command, offset - 1)
              before.negative? || (COMMENT_BEFORE_RE.match?(command[before].to_s) && !escaped_at?(command, before))
            end

            def skip_escaped_newlines(command, before)
              pos = before
              pos -= 2 while pos >= 0 && command[pos] == "\n" && escaped_at?(command, pos)
              pos
            end

            def single_quoted_end(text, offset)
              close = text.index("'", offset + 1)
              close.nil? ? text.length : close + 1
            end

            def backtick_end(text, offset)
              idx = offset + 1
              while idx < text.length
                return idx + 1 if text[idx] == '`'

                idx += text[idx] == '\\' ? 2 : 1
              end
              text.length
            end

            def double_quoted_end(text, offset)
              idx = offset + 1
              while idx < text.length
                char = text[idx]
                return idx + 1 if char == '"'

                idx = advance_double_quoted(text, idx, char)
              end
              text.length
            end

            def advance_double_quoted(text, idx, char)
              return idx + 2 if char == '\\'
              return backtick_end(text, idx) if char == '`'
              return skip_dollar_expansion(text, idx) || (idx + 1) if char == '$'

              idx + 1
            end

            def substitution_end(text, offset)
              depth = 1
              idx = offset
              while idx < text.length
                idx, depth = step_substitution(text, idx, depth)
                return idx if depth.zero?
              end
              text.length
            end

            def step_substitution(text, idx, depth)
              char = text[idx]
              return [skip_comment_line(text, idx), depth] if char == '#' && comment_starts_at?(text, idx)

              nested = skip_nested_token(text, idx, char)
              return [nested, depth] if nested
              return [idx + 1, depth + 1] if char == '('
              return [idx + 1, depth - 1] if char == ')'

              [idx + 1, depth]
            end

            def skip_comment_line(text, idx)
              newline = text.index("\n", idx)
              newline.nil? ? text.length : newline
            end

            def skip_nested_token(text, idx, char)
              return idx + 2 if char == '\\'
              return skip_dollar_expansion(text, idx) if char == '$'

              skip_quoted_token(text, idx, char)
            end

            def skip_quoted_token(text, idx, char)
              case char
              when "'" then single_quoted_end(text, idx)
              when '"' then double_quoted_end(text, idx)
              when '`' then backtick_end(text, idx)
              end
            end

            def skip_dollar_expansion(text, idx)
              return substitution_end(text, idx + 2) if text[idx + 1] == '('
              return WordLexer.parameter_end(text, idx + 2) if text[idx + 1] == '{'

              nil
            end
          end

          # Parameter expansion, word-span tokenization, and unquoting helpers.
          module WordLexer
            module_function

            def parameter_end(text, offset)
              depth = 1
              idx = offset
              while idx < text.length
                idx, depth = step_parameter(text, idx, depth)
                return idx if depth.zero?
              end
              text.length
            end

            def step_parameter(text, idx, depth)
              char = text[idx]
              return [idx + 2, depth + 1] if char == '$' && text[idx + 1] == '{'
              return [idx + 1, depth - 1] if char == '}'

              [Lexer.skip_nested_token(text, idx, char) || (idx + 1), depth]
            end

            def shell_word_end(text, offset)
              idx = offset
              while idx < text.length
                next_idx = advance_shell_word(text, idx)
                break if next_idx.nil?

                idx = next_idx
              end
              idx
            end

            def advance_shell_word(text, idx)
              char = text[idx]
              return nil if word_terminator?(text, idx, char)
              return Lexer.substitution_end(text, idx + 2) if ['<', '>'].include?(char) && text[idx + 1] == '('

              Lexer.skip_nested_token(text, idx, char) || (idx + 1)
            end

            def word_terminator?(text, idx, char)
              /\s/.match?(char) || Constants::GROUPING.include?(char) || (char == '\\' && text[idx + 1] == "\n")
            end

            def shell_word_spans(text)
              words = []
              idx = 0
              idx = read_next_word_span(text, idx, words) while idx < text.length
              words
            end

            def read_next_word_span(text, idx, words)
              char = text[idx]
              return idx + 2 if char == '\\' && text[idx + 1] == "\n"
              return idx + 1 if /\s/.match?(char)
              return push_grouping_word(char, idx, words) if Constants::GROUPING.include?(char)

              finish = shell_word_end(text, idx)
              words << { text: text[idx...finish], start: idx }
              finish
            end

            def push_grouping_word(char, idx, words)
              words << { text: char, start: idx }
              idx + 1
            end

            def segment_word_spans(text)
              words = shell_word_spans(text).reject { |word| Constants::GROUPING.include?(word[:text]) }
              trim_leading_group_chars(words)
              words
            end

            def trim_leading_group_chars(words)
              first = words.first
              return unless first

              bare = first[:text].sub(/\A[({]+/, '')
              if bare.empty?
                words.shift
              elsif bare != first[:text]
                words[0] = { text: bare, start: first[:start] + (first[:text].length - bare.length) }
              end
            end

            def segment_words(text)
              segment_word_spans(text).map { |word| word[:text] }
            end

            def word_offset(text, index)
              segment_word_spans(text)[index]&.dig(:start)
            end

            def unquoted(word)
              word.to_s.gsub(/\A['"]|['"]\z/, '')
            end

            def unquoted_word(word)
              word.to_s.sub(/\A(['"])(.*)\1\z/m, '\2')
            end

            def program_name(word)
              bare = unquoted(word)
              return bare if bare.start_with?('@')

              bare.split('/', -1).last.to_s
            end
          end
        end
      end
    end
  end
end
