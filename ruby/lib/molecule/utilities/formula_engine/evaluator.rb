# frozen_string_literal: true

require_relative 'functions'
require_relative 'references'
require_relative 'values'

module Molecule
  module Utilities
    module FormulaEngine
      # Walks a parsed formula AST and computes its cell value.
      module Evaluator
        COMP_OPS = %w[= <> < <= > >=].freeze

        module_function

        def evaluate(node, resolve_cell, now: nil)
          ctx = { now: now || -> { Time.now.utc } }
          eval_node_value(node, resolve_cell, ctx)
        end

        def eval_node(node, resolve_cell, ctx)
          eval_atom(node, resolve_cell) || eval_compound(node, resolve_cell, ctx)
        end

        def eval_atom(node, resolve_cell)
          case node[:kind]
          when 'number', 'string', 'boolean' then { value: node[:value] }
          when 'errorLiteral' then { value: Values.make_error(node[:code]) }
          when 'reference' then { value: resolve_cell.call(node[:coord]) }
          when 'range' then { value: resolve_cell.call(node[:range][:start]) }
          end
        end

        def eval_compound(node, resolve_cell, ctx)
          case node[:kind]
          when 'unary' then eval_unary(node[:op], unwrap(eval_node(node[:operand], resolve_cell, ctx)))
          when 'binary' then eval_binary_node(node, resolve_cell, ctx)
          when 'call' then eval_call(node[:name], node[:args], resolve_cell, ctx)
          end
        end

        def eval_node_value(node, resolve_cell, ctx)
          unwrap(eval_node(node, resolve_cell, ctx))
        end

        def unwrap(res)
          res.is_a?(Hash) && res.key?(:value) && res.length == 1 ? res[:value] : res
        end

        def eval_binary_node(node, resolve_cell, ctx)
          left = eval_node_value(node[:left], resolve_cell, ctx)
          right = eval_node_value(node[:right], resolve_cell, ctx)
          eval_binary(node[:op], left, right)
        end

        def eval_unary(oper, operand)
          num = Values.to_number(operand)
          return num if Values.error?(num)

          case oper
          when '+' then num
          when '-' then -num
          when '%' then num.fdiv(100)
          end
        end

        def eval_binary(oper, left, right)
          return left if Values.error?(left)
          return right if Values.error?(right)
          return eval_concat(left, right) if oper == '&'
          return eval_comparison(oper, left, right) if COMP_OPS.include?(oper)

          eval_arithmetic(oper, left, right)
        end

        def eval_concat(left, right)
          lstr = Values.to_string_value(left)
          rstr = Values.to_string_value(right)
          Values.first_error([lstr, rstr]) || "#{lstr}#{rstr}"
        end

        def eval_comparison(oper, left, right)
          cmp = Values.compare_values(left, right)
          return cmp if Values.error?(cmp)

          Criteria.apply_comparison?(oper, cmp)
        end

        def eval_arithmetic(oper, left, right)
          lnum = Values.to_number(left)
          rnum = Values.to_number(right)
          err = Values.first_error([lnum, rnum])
          return err if err

          compute_arithmetic(oper, lnum, rnum)
        end

        def compute_arithmetic(oper, lnum, rnum)
          case oper
          when '+' then lnum + rnum
          when '-' then lnum - rnum
          when '*' then lnum * rnum
          when '/' then rnum.zero? ? Values.make_error('#DIV/0!') : lnum.fdiv(rnum)
          when '^' then MathFunctions.compute_power(lnum, rnum)
          else Values.make_error('#VALUE!', "Unknown operator: #{oper}")
          end
        end

        def eval_call(name, arg_nodes, resolve_cell, ctx)
          func = Functions::BUILTIN_FUNCTIONS[name]
          return Values.make_error('#NAME?', "Unknown function: #{name}") unless func

          args = arg_nodes.map { |arg| eval_call_arg(arg, resolve_cell, ctx) }
          func.call(args, ctx)
        end

        def eval_call_arg(arg, resolve_cell, ctx)
          return References.iterate_range(arg[:range]).map { |coord| resolve_cell.call(coord) } if arg[:kind] == 'range'

          eval_node_value(arg, resolve_cell, ctx)
        end
      end
    end
  end
end
