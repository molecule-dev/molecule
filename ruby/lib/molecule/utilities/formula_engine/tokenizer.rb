# frozen_string_literal: true

module Molecule
  module Utilities
    module FormulaEngine
      # Lexical helpers for scanning numbers, strings, and words.
      module TokenScanners
        private

        def read_string
          start = @pos
          @pos += 1
          value = read_string_body
          raise ArgumentError, "Unterminated string literal at position #{start}" unless @input[@pos] == '"'

          @pos += 1
          { kind: 'string', value:, position: start }
        end

        def read_string_body
          buf = +''
          while @pos < @input.length
            char = @input[@pos]
            break if char == '"' && @input[@pos + 1] != '"'

            @pos += char == '"' ? 2 : 1
            buf << char
          end
          buf
        end

        def read_number
          start = @pos
          @pos += 1 while digit?(@input[@pos])
          consume_fraction
          consume_exponent
          { kind: 'number', value: @input[start...@pos], position: start }
        end

        def consume_fraction
          return unless @input[@pos] == '.'

          @pos += 1
          @pos += 1 while digit?(@input[@pos])
        end

        def consume_exponent
          return unless %w[e E].include?(@input[@pos])

          @pos += 1
          @pos += 1 if %w[+ -].include?(@input[@pos])
          @pos += 1 while digit?(@input[@pos])
        end

        def read_word
          start = @pos
          @pos += 1 while @pos < @input.length && word_char?(@input[@pos])
          classify_word(@input[start...@pos], start)
        end

        def classify_word(text, start)
          return { kind: 'boolean', value: text.upcase, position: start } if /\A(?:TRUE|FALSE)\z/i.match?(text)
          return { kind: 'range', value: text, position: start } if References::RANGE_RE.match?(text)
          return { kind: 'reference', value: text, position: start } if References::REF_RE.match?(text)

          { kind: 'identifier', value: text, position: start }
        end
      end

      # Lexes a formula expression body into a flat stream of tokens.
      class Tokenizer
        include TokenScanners

        ERROR_CODES = %w[#DIV/0! #VALUE! #REF! #NAME? #NUM! #N/A #CIRC!].freeze
        TWO_CHAR_OPS = %w[<= >= <>].freeze
        SINGLE_OPS = %w[+ - * / ^ & = < > %].freeze
        DELIMITERS = { '(' => 'lparen', ')' => 'rparen', ',' => 'comma' }.freeze

        def self.tokenize(input) = new(input).tokenize

        def initialize(input)
          @input = input
          @pos = 0
          @tokens = []
        end

        def tokenize
          while @pos < @input.length
            @pos += 1 while @pos < @input.length && /\s/.match?(@input[@pos])
            break if @pos >= @input.length

            @tokens << read_next_token
          end
          @tokens
        end

        private

        def read_next_token
          char = @input[@pos]
          return read_string if char == '"'
          return read_error if char == '#'
          return read_number if number_start?(char)
          return read_word if word_start?(char)

          read_operator_or_delimiter(char)
        end

        def number_start?(char) = digit?(char) || (char == '.' && digit?(@input[@pos + 1]))
        def word_start?(char) = letter?(char) || '$_'.include?(char)

        def digit?(char) = !char.nil? && char >= '0' && char <= '9'
        def letter?(char) = !char.nil? && (char.between?('A', 'Z') || char.between?('a', 'z'))
        def word_char?(char) = letter?(char) || digit?(char) || '$_.:'.include?(char)

        def read_error
          start = @pos
          code = ERROR_CODES.find { |item| @input[@pos, item.length] == item }
          raise ArgumentError, "Unrecognized error code at position #{start}" unless code

          @pos += code.length
          { kind: 'error', value: code, position: start, errorCode: code }
        end

        def read_operator_or_delimiter(char)
          pair = @input[@pos, 2]
          return advance_token('op', pair, 2) if TWO_CHAR_OPS.include?(pair)
          return advance_token('op', char, 1) if SINGLE_OPS.include?(char)
          return advance_token(DELIMITERS[char], char, 1) if DELIMITERS.key?(char)

          raise ArgumentError, "Unexpected character '#{char}' at position #{@pos}"
        end

        def advance_token(kind, value, step)
          token = { kind:, value:, position: @pos }
          @pos += step
          token
        end
      end
    end
  end
end
