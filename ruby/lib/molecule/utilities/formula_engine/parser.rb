# frozen_string_literal: true

require_relative 'references'
require_relative 'tokenizer'

module Molecule
  module Utilities
    module FormulaEngine
      # Parses atomic AST nodes: literals, references, ranges, calls, and groups.
      module PrimaryParser
        private

        def parse_primary
          tok = consume
          parse_literal(tok) || parse_compound(tok) || unexpected_token(tok)
        end

        def parse_literal(tok)
          case tok[:kind]
          when 'number' then { kind: 'number', value: tok[:value].to_f }
          when 'string' then { kind: 'string', value: tok[:value] }
          when 'boolean' then { kind: 'boolean', value: tok[:value] == 'TRUE' }
          when 'error' then { kind: 'errorLiteral', code: tok[:errorCode] }
          end
        end

        def parse_compound(tok)
          case tok[:kind]
          when 'reference' then build_reference(tok)
          when 'range' then build_range(tok)
          when 'identifier' then parse_call(tok)
          when 'lparen' then parse_grouped
          end
        end

        def build_reference(tok)
          coord = References.parse_cell_reference(tok[:value])
          raise ArgumentError, "Invalid reference '#{tok[:value]}' at position #{tok[:position]}" unless coord

          { kind: 'reference', coord:, text: tok[:value] }
        end

        def build_range(tok)
          range = References.parse_cell_range(tok[:value])
          raise ArgumentError, "Invalid range '#{tok[:value]}' at position #{tok[:position]}" unless range

          { kind: 'range', range:, text: tok[:value] }
        end

        def parse_call(tok)
          name = tok[:value].upcase
          return { kind: 'call', name:, args: [] } unless peek&.dig(:kind) == 'lparen'

          consume
          args = parse_call_args
          expect_rparen
          { kind: 'call', name:, args: }
        end

        def parse_call_args
          return [] if peek&.dig(:kind) == 'rparen'

          args = [parse_expression]
          while peek&.dig(:kind) == 'comma'
            consume
            args << parse_expression
          end
          args
        end

        def parse_grouped
          inner = parse_expression
          expect_rparen
          inner
        end

        def expect_rparen
          close = consume
          raise ArgumentError, "Expected ')' at position #{close[:position]}" unless close[:kind] == 'rparen'
        end

        def unexpected_token(tok)
          raise ArgumentError, "Unexpected token '#{tok[:value]}' at position #{tok[:position]}"
        end
      end

      # Recursive-descent parser turning formula tokens into an AST.
      class Parser
        include PrimaryParser

        COMP_OPS = %w[= <> < <= > >=].freeze
        ADD_OPS = %w[+ -].freeze
        MUL_OPS = %w[* /].freeze

        def self.parse_formula(input)
          trimmed = input.lstrip
          body = trimmed.start_with?('=') ? trimmed[1..] : input
          tokens = Tokenizer.tokenize(body)
          raise ArgumentError, 'Empty formula' if tokens.empty?

          parse_tokens(tokens)
        end

        def self.parse_tokens(tokens)
          parser = new(tokens)
          node = parser.parse_expression
          return node if parser.at_end?

          tok = parser.peek
          raise ArgumentError, "Unexpected token '#{tok[:value]}' at position #{tok[:position]}"
        end

        def initialize(tokens)
          @tokens = tokens
          @pos = 0
        end

        def at_end? = @pos >= @tokens.length
        def peek = @tokens[@pos]
        def parse_expression = parse_comparison

        private

        def consume
          tok = @tokens[@pos]
          raise ArgumentError, 'Unexpected end of formula' unless tok

          @pos += 1
          tok
        end

        def parse_left_binary(ops, next_level)
          left = send(next_level)
          while op_match?(ops)
            oper = consume[:value]
            left = { kind: 'binary', op: oper, left:, right: send(next_level) }
          end
          left
        end

        def op_match?(ops)
          tok = peek
          !tok.nil? && tok[:kind] == 'op' && ops.include?(tok[:value])
        end

        def parse_comparison = parse_left_binary(COMP_OPS, :parse_concat)
        def parse_concat = parse_left_binary(['&'], :parse_add_sub)
        def parse_add_sub = parse_left_binary(ADD_OPS, :parse_mul_div)
        def parse_mul_div = parse_left_binary(MUL_OPS, :parse_power)

        def parse_power
          left = parse_percent
          return left unless op_match?(['^'])

          consume
          { kind: 'binary', op: '^', left:, right: parse_power }
        end

        def parse_percent
          operand = parse_unary
          return operand unless op_match?(['%'])

          consume
          { kind: 'unary', op: '%', operand: }
        end

        def parse_unary
          return parse_primary unless op_match?(ADD_OPS)

          oper = consume[:value]
          { kind: 'unary', op: oper, operand: parse_unary }
        end
      end
    end
  end
end
