# frozen_string_literal: true

module Molecule
  module Ai
    module Pipelines
      module WorkflowEngine
        # Sentinel distinguishing JS undefined from null (nil).
        UNDEFINED = Object.new.freeze

        # JS-compatible truthiness, coercion, equality, and member lookup helpers.
        module JsOps
          BLOCKED_KEYS = %w[__proto__ constructor prototype].freeze
          FALSY_SINGLETONS = [UNDEFINED, nil, false, ''].freeze

          module_function

          def truthy?(val)
            return false if FALSY_SINGLETONS.any? { |item| item == val }
            return !(val.zero? || nan?(val)) if val.is_a?(Numeric)

            true
          end

          def nan?(val) = val.is_a?(Float) && val.nan?

          def to_number(val)
            return Float::NAN if val.equal?(UNDEFINED)
            return 0 if val.nil? || val.equal?(false)
            return 1 if val.equal?(true)
            return val if val.is_a?(Numeric)
            return parse_str_num(val) if val.is_a?(String)

            Float::NAN
          end

          def parse_str_num(str)
            trimmed = str.strip
            return 0 if trimmed.empty?

            Float(trimmed, exception: false) || Float::NAN
          end

          def strict_equal?(left, right)
            return left.equal?(right) if left.equal?(UNDEFINED) || right.equal?(UNDEFINED)
            return numeric_equal?(left, right) if left.is_a?(Numeric) && right.is_a?(Numeric)

            left.instance_of?(right.class) && left == right
          end

          def loose_equal?(left, right)
            return true if nullish?(left) && nullish?(right)
            return false if nullish?(left) || nullish?(right)
            return strict_equal?(left, right) if same_kind?(left, right)

            numeric_equal?(to_number(left), to_number(right))
          end

          def relational?(operator, left, right)
            return left.public_send(operator, right) if left.is_a?(String) && right.is_a?(String)

            num_a = to_number(left)
            num_b = to_number(right)
            return false if nan?(num_a) || nan?(num_b)

            num_a.public_send(operator, num_b)
          end

          def safe_member(obj, key)
            return UNDEFINED if nullish?(obj) || BLOCKED_KEYS.include?(key)
            return lookup_hash(obj, key) if obj.is_a?(Hash)
            return lookup_indexable(obj, key) if obj.is_a?(Array) || obj.is_a?(String)

            UNDEFINED
          end

          def nullish?(val) = val.nil? || val.equal?(UNDEFINED)
          def numeric_equal?(left, right) = !nan?(left) && !nan?(right) && left == right

          def same_kind?(left, right)
            (left.is_a?(Numeric) && right.is_a?(Numeric)) || left.instance_of?(right.class)
          end

          def lookup_hash(hash, key)
            return hash[key] if hash.key?(key)

            sym = key.to_sym
            hash.key?(sym) ? hash[sym] : UNDEFINED
          end

          def lookup_indexable(obj, key)
            return obj.length if key == 'length'
            return UNDEFINED unless /\A\d+\z/.match?(key)

            idx = key.to_i
            idx < obj.length ? obj[idx] : UNDEFINED
          end

          def apply_additive(operator, left, right)
            return "#{left}#{right}" if operator == '+' && (left.is_a?(String) || right.is_a?(String))

            num_a = to_number(left)
            num_b = to_number(right)
            operator == '+' ? num_a + num_b : num_a - num_b
          end

          def apply_mul(operator, left, right)
            num_a = to_number(left)
            num_b = to_number(right)
            case operator
            when '*' then num_a * num_b
            when '/' then num_a.to_f / num_b
            else num_a % num_b
            end
          end

          EXT_METHODS = {
            'toUpperCase' => ->(target, _args) { target.to_s.upcase },
            'toLowerCase' => ->(target, _args) { target.to_s.downcase },
            'trim' => ->(target, _args) { target.to_s.strip },
            'includes' => ->(target, args) { target.include?(args.first) },
            'startsWith' => ->(target, args) { target.to_s.start_with?(args.first.to_s) },
            'endsWith' => ->(target, args) { target.to_s.end_with?(args.first.to_s) }
          }.freeze

          def call_method(target, name, args)
            EXT_METHODS.fetch(name) { raise "Unsupported method: #{name}" }.call(target, args)
          end
        end

        # Lexer for workflow condition expressions (strict safe grammar or extended arithmetic).
        class Tokenizer
          TWO_OPS = %w[== != >= <= && ||].freeze
          SAFE_SINGLE = '<>!().[]$-'
          EXT_SINGLE = '<>!().[]$-+*/%,'

          def initialize(src, extended: false)
            @src = src.to_s
            @pos = 0
            @len = @src.length
            @single = extended ? EXT_SINGLE : SAFE_SINGLE
          end

          def tokenize
            tokens = []
            while @pos < @len
              next if skip_whitespace?

              tokens << next_token
            end
            tokens
          end

          private

          def skip_whitespace?
            return false unless " \t\n\r".include?(@src[@pos])

            @pos += 1
            true
          end

          def next_token
            char = @src[@pos]
            return read_string(char) if %w[" '].include?(char)
            return read_number if digit?(char)
            return read_ident if id_start?(char)

            read_operator(char)
          end

          def read_string(quote)
            @pos += 1
            out = +''
            out << read_string_char while @pos < @len && @src[@pos] != quote
            raise 'Unterminated string literal' if @pos >= @len

            @pos += 1
            [:str, out]
          end

          def read_string_char
            if @src[@pos] == '\\' && @pos + 1 < @len
              esc = @src[@pos + 1]
              @pos += 2
              return { 'n' => "\n", 't' => "\t", 'r' => "\r" }.fetch(esc, esc)
            end
            char = @src[@pos]
            @pos += 1
            char
          end

          def read_number
            start = @pos
            @pos += 1 while @pos < @len && (digit?(@src[@pos]) || @src[@pos] == '.')
            raw = @src[start...@pos]
            num = raw.include?('.') ? Float(raw, exception: false) : Integer(raw, 10, exception: false)
            [:num, num.nil? ? Float::NAN : num]
          end

          def read_ident
            start = @pos
            @pos += 1 while @pos < @len && (id_start?(@src[@pos]) || digit?(@src[@pos]))
            [:id, @src[start...@pos]]
          end

          def read_operator(char)
            three = @src[@pos, 3]
            return advance_op(three, 3) if %w[=== !==].include?(three)

            two = @src[@pos, 2]
            return advance_op(two, 2) if TWO_OPS.include?(two)
            return advance_op(char, 1) if @single.include?(char)

            raise "Unexpected character in expression: #{char}"
          end

          def advance_op(val, size)
            @pos += size
            [:op, val]
          end

          def digit?(char) = char.between?('0', '9')
          def id_start?(char) = char.between?('a', 'z') || char.between?('A', 'Z') || char == '_'
        end

        # Primary, path, and extended-arithmetic parsing mixin for Interpreter.
        module PrimaryParser
          KEYWORDS = { 'true' => true, 'false' => false, 'null' => nil, 'undefined' => UNDEFINED }.freeze

          private

          def parse_additive
            left = parse_multiplicative
            while op?('+') || op?('-')
              operator = consume[1]
              left = JsOps.apply_additive(operator, left, parse_multiplicative)
            end
            left
          end

          def parse_multiplicative
            left = parse_unary
            while op?('*') || op?('/') || op?('%')
              operator = consume[1]
              left = JsOps.apply_mul(operator, left, parse_unary)
            end
            left
          end

          def parse_unary
            return !JsOps.truthy?(advance_and_unary) if op?('!')
            return -JsOps.to_number(advance_and_unary) if op?('-')

            parse_primary
          end

          def advance_and_unary
            @pos += 1
            parse_unary
          end

          def parse_primary
            tok = peek
            raise 'Unexpected end of expression' unless tok
            return parse_group if op?('(')
            return parse_path if op?('$')

            parse_literal(tok)
          end

          def parse_literal(tok)
            return consume[1] if %i[num str].include?(tok[0])
            return parse_keyword(consume[1]) if tok[0] == :id

            raise "Unexpected token: #{tok[1]}"
          end

          def parse_group
            @pos += 1
            inner = parse_or
            expect_op(')')
            inner
          end

          def parse_keyword(ident)
            KEYWORDS.fetch(ident) { raise "Unknown identifier: #{ident}" }
          end

          def parse_path
            expect_op('$')
            cur = @context
            cur = (op?('.') ? step_dot(cur) : step_bracket(cur)) while op?('.') || op?('[')
            cur
          end

          def step_dot(cur)
            @pos += 1
            prop = peek
            raise 'Expected property name after "."' unless prop && prop[0] == :id

            @pos += 1
            return JsOps.call_method(cur, prop[1], parse_call_args) if @extended && op?('(')

            JsOps.safe_member(cur, prop[1])
          end

          def step_bracket(cur)
            @pos += 1
            key = parse_or
            expect_op(']')
            JsOps.safe_member(cur, key.equal?(UNDEFINED) ? 'undefined' : key.to_s)
          end

          def parse_call_args
            expect_op('(')
            args = op?(')') ? [] : read_arg_list
            expect_op(')')
            args
          end

          def read_arg_list
            args = [parse_or]
            while op?(',')
              @pos += 1
              args << parse_or
            end
            args
          end
        end

        # Recursive-descent interpreter over tokenized workflow condition expressions.
        class Interpreter
          include PrimaryParser

          def initialize(tokens, context, extended: false)
            @tokens = tokens
            @context = context
            @extended = extended
            @pos = 0
          end

          def evaluate
            result = parse_or
            raise 'Unexpected trailing tokens in expression' unless @pos == @tokens.length

            result
          end

          private

          def peek = @tokens[@pos]
          def op?(val) = peek && peek[0] == :op && peek[1] == val

          def consume
            tok = @tokens[@pos]
            @pos += 1
            tok
          end

          def expect_op(val)
            raise "Expected '#{val}'" unless op?(val)

            @pos += 1
          end

          def parse_or
            left = parse_and
            while op?('||')
              @pos += 1
              right = parse_and
              left = right unless JsOps.truthy?(left)
            end
            left
          end

          def parse_and
            left = parse_equality
            while op?('&&')
              @pos += 1
              right = parse_equality
              left = right if JsOps.truthy?(left)
            end
            left
          end

          def parse_equality
            left = parse_relational
            while %w[=== !== == !=].include?(op_val)
              operator = consume[1]
              left = apply_equality?(operator, left, parse_relational)
            end
            left
          end

          def op_val = peek && peek[0] == :op ? peek[1] : nil

          def apply_equality?(operator, left, right)
            case operator
            when '===' then JsOps.strict_equal?(left, right)
            when '!==' then !JsOps.strict_equal?(left, right)
            when '==' then JsOps.loose_equal?(left, right)
            else !JsOps.loose_equal?(left, right)
            end
          end

          def parse_relational
            left = @extended ? parse_additive : parse_unary
            while %w[>= <= > <].include?(op_val)
              operator = consume[1]
              right = @extended ? parse_additive : parse_unary
              left = JsOps.relational?(operator, left, right)
            end
            left
          end
        end

        # Safe and opt-in unsafe condition evaluators for workflow condition steps.
        module SafeEvaluator
          module_function

          def safe_evaluate_condition?(expression, context)
            tokens = Tokenizer.new(expression, extended: false).tokenize
            JsOps.truthy?(Interpreter.new(tokens, context, extended: false).evaluate)
          rescue StandardError
            false
          end

          def unsafe_evaluate_condition?(expression, context)
            tokens = Tokenizer.new(expression, extended: true).tokenize
            JsOps.truthy?(Interpreter.new(tokens, context, extended: true).evaluate)
          rescue StandardError
            false
          end
        end
      end
    end
  end
end
